'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert');
const childProcess = require('child_process');

const {
  runThreadpoolBench,
  runThreadpoolInSubprocess,
  runNetworkIoInSubprocess,
  runMultitaskInSubprocess,
  startSingleServer,
  startClusterMaster
} = require('../src/cli');

function toElapsedMs(startHr) {
  const diff = process.hrtime(startHr);
  return Number((diff[0] * 1e3 + diff[1] / 1e6).toFixed(2));
}

function sleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

async function expectRejects(promiseFn, matcher) {
  let caught = null;
  try {
    await promiseFn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'Expected promise to reject');
  if (typeof matcher === 'function') {
    assert.ok(caught instanceof matcher, 'Expected error instance of ' + matcher.name + ', got ' + caught);
  } else if (matcher instanceof RegExp) {
    assert.ok(matcher.test(caught.message), 'Expected "' + caught.message + '" to match ' + matcher);
  }
}

function httpGetJson(port, reqPath) {
  return new Promise(function (resolve, reject) {
    const startHr = process.hrtime();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: port,
        path: reqPath,
        method: 'GET',
        agent: false
      },
      function (res) {
        const chunks = [];
        res.on('data', function (chunk) {
          chunks.push(chunk);
        });
        res.on('end', function () {
          const raw = Buffer.concat(chunks).toString('utf8');
          let body = null;
          try {
            body = JSON.parse(raw);
          } catch (err) {
            reject(new Error('Expected JSON body from ' + reqPath + ', got: ' + raw));
            return;
          }
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: body,
            elapsedMs: toElapsedMs(startHr)
          });
        });
      }
    );
    req.setTimeout(5000, function () {
      req.destroy(new Error('Test HTTP request timed out: ' + reqPath));
    });
    req.on('error', reject);
    req.end();
  });
}

function spawnJsonReadyServer(scriptName, extraArgs) {
  const scriptPath = path.join(__dirname, '..', 'src', scriptName);
  const child = childProcess.spawn(
    process.execPath,
    [scriptPath, '--port', '0', '--json-ready'].concat(extraArgs || []),
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const exitPromise = new Promise(function (resolve, reject) {
    child.once('error', reject);
    child.once('exit', function (code, signal) {
      resolve({ code: code, signal: signal });
    });
  });

  const readyPromise = new Promise(function (resolve, reject) {
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(function () {
      child.kill('SIGKILL');
      reject(new Error('Timed out waiting for ' + scriptName + ' ready JSON. stderr: ' + stderrBuf));
    }, 8000);

    child.stderr.on('data', function (chunk) {
      stderrBuf += chunk.toString('utf8');
    });

    child.stdout.on('data', function (chunk) {
      stdoutBuf += chunk.toString('utf8');
      const nl = stdoutBuf.indexOf('\n');
      if (nl !== -1) {
        clearTimeout(timer);
        const line = stdoutBuf.slice(0, nl).trim();
        try {
          resolve(JSON.parse(line));
        } catch (err) {
          child.kill('SIGKILL');
          reject(err);
        }
      }
    });
  });

  return readyPromise.then(function (info) {
    return {
      child: child,
      info: info,
      exitPromise: exitPromise
    };
  });
}
function execCli(args) {
  const cliPath = path.join(__dirname, '..', 'src', 'cli.js');
  return new Promise(function (resolve) {
    childProcess.execFile(
      process.execPath,
      [cliPath].concat(args),
      { timeout: 15000 },
      function (err, stdout, stderr) {
        resolve({
          code: err && typeof err.code === 'number' ? err.code : 0,
          stdout: stdout,
          stderr: stderr
        });
      }
    );
  });
}

const suites = [];

function test(name, fn) {
  suites.push({ name: name, fn: fn });
}

test('validates benchmark and server input bounds defensively', async function () {
  await expectRejects(function () {
    return runThreadpoolBench({ tasks: 0 });
  }, RangeError);

  await expectRejects(function () {
    return runThreadpoolBench({ tasks: 1.5 });
  }, TypeError);

  await expectRejects(function () {
    return runThreadpoolBench({ digest: 'not-a-real-digest' });
  }, TypeError);

  await expectRejects(function () {
    return runNetworkIoInSubprocess({ url: 'ftp://127.0.0.1/resource' });
  }, TypeError);

  await expectRejects(function () {
    return runMultitaskInSubprocess({
      poolSize: 2,
      hashCount: 1,
      iterations: 1000,
      filePath: path.join(__dirname, 'nonexistent-fixture.txt')
    });
  }, /ENOENT/);
});

test('schedules PBKDF2 work in discrete waves matching UV_THREADPOOL_SIZE', async function () {
  const report = await runThreadpoolInSubprocess({
    poolSize: 4,
    tasks: 6,
    iterations: 90000
  });

  assert.strictEqual(report.configuredPoolSize, 4);
  assert.strictEqual(report.events.length, 6);

  for (let i = 0; i < report.events.length; i += 1) {
    assert.strictEqual(report.events[i].completionOrder, i + 1);
    assert.strictEqual(report.events[i].keyBytes, 512);
  }

  const wave1 = report.events.slice(0, 4);
  const wave2 = report.events.slice(4);
  assert.ok(wave1.every(function (e) { return e.wave === 1; }));
  assert.ok(wave2.every(function (e) { return e.wave === 2; }));
  assert.ok(
    wave2[0].elapsedMs >= wave1[0].elapsedMs * 1.35,
    'Expected wave 2 (' + wave2[0].elapsedMs + 'ms) to queue behind wave 1 (' + wave1[0].elapsedMs + 'ms)'
  );
});

test('scales PBKDF2 throughput when increasing UV_THREADPOOL_SIZE from 1 to 4', async function () {
  const serial = await runThreadpoolInSubprocess({
    poolSize: 1,
    tasks: 4,
    iterations: 80000
  });
  const parallel = await runThreadpoolInSubprocess({
    poolSize: 4,
    tasks: 4,
    iterations: 80000
  });

  assert.deepStrictEqual(
    serial.events.map(function (e) { return e.wave; }),
    [1, 2, 3, 4]
  );
  assert.deepStrictEqual(
    parallel.events.map(function (e) { return e.wave; }),
    [1, 1, 1, 1]
  );
  assert.ok(
    serial.totalElapsedMs >= parallel.totalElapsedMs * 1.8,
    'Expected pool=1 (' + serial.totalElapsedMs + 'ms) to take >=1.8x pool=4 (' + parallel.totalElapsedMs + 'ms)'
  );
});

test('multiplexes concurrent HTTP sockets via OS kernel even when UV_THREADPOOL_SIZE=1', async function () {
  const report = await runNetworkIoInSubprocess({
    poolSize: 1,
    concurrency: 8,
    latencyMs: 45
  });

  assert.strictEqual(report.configuredPoolSize, 1);
  assert.strictEqual(report.events.length, 8);
  assert.ok(report.events.every(function (e) { return e.statusCode === 200; }));
  assert.ok(
    report.totalElapsedMs < 240,
    'Expected 8 concurrent 45ms socket requests to overlap via OS kernel, got ' + report.totalElapsedMs + 'ms'
  );
});

test('reproduces multitask fs.readFile queueing behind saturated PBKDF2 pool vs spare thread', async function () {
  const targetFile = path.join(__dirname, '..', 'src', 'multitaskScheduler.js');
  const expectedBytes = fs.statSync(targetFile).size;

  const saturated = await runMultitaskInSubprocess({
    poolSize: 4,
    hashCount: 4,
    iterations: 95000,
    httpLatencyMs: 15,
    filePath: targetFile
  });

  assert.strictEqual(saturated.events.length, 6);
  assert.strictEqual(saturated.events[0].kind, 'http');

  const satFsIdx = saturated.events.findIndex(function (e) { return e.kind === 'fs'; });
  const satFirstHashIdx = saturated.events.findIndex(function (e) { return e.kind === 'hash'; });
  assert.strictEqual(saturated.events[satFsIdx].bytes, expectedBytes);
  assert.ok(
    satFsIdx > satFirstHashIdx,
    'Expected fs.readFile to finish after first PBKDF2 hash when pool=4 is saturated: ' +
      JSON.stringify(saturated.events.map(function (e) { return e.label; }))
  );

  const spare = await runMultitaskInSubprocess({
    poolSize: 5,
    hashCount: 4,
    iterations: 95000,
    httpLatencyMs: 30,
    filePath: targetFile
  });

  const spareFsIdx = spare.events.findIndex(function (e) { return e.kind === 'fs'; });
  const spareFirstHashIdx = spare.events.findIndex(function (e) { return e.kind === 'hash'; });
  assert.strictEqual(spare.events[spareFsIdx].bytes, expectedBytes);
  assert.ok(
    spareFsIdx < spareFirstHashIdx,
    'Expected fs.readFile to finish before PBKDF2 hashes when pool=5 has a spare worker'
  );
});

test('single-process server validates inputs and stalls /fast behind main-thread /block', async function () {
  const srv = await startSingleServer({
    host: '127.0.0.1',
    port: 0,
    defaultBlockMs: 180,
    defaultIterations: 10000
  });

  try {
    const fast = await httpGetJson(srv.port, '/fast');
    assert.strictEqual(fast.statusCode, 200);
    assert.strictEqual(fast.headers['x-powered-by'], undefined);
    assert.strictEqual(fast.body.route, 'fast');
    assert.strictEqual(fast.body.mode, 'single');

    const badBlock = await httpGetJson(srv.port, '/block?ms=-10');
    assert.strictEqual(badBlock.statusCode, 400);

    const badHash = await httpGetJson(srv.port, '/hash?iterations=abc');
    assert.strictEqual(badHash.statusCode, 400);

    const missing = await httpGetJson(srv.port, '/does-not-exist');
    assert.strictEqual(missing.statusCode, 404);

    const hashRes = await httpGetJson(srv.port, '/hash?iterations=10000');
    assert.strictEqual(hashRes.statusCode, 200);
    assert.strictEqual(hashRes.body.route, 'hash');
  } finally {
    await srv.close();
  }

  const singleProc = await spawnJsonReadyServer('serverSingle.js');
  try {
    const blockPromise = httpGetJson(singleProc.info.port, '/block?ms=200');
    await sleep(25);
    const stalledFast = await httpGetJson(singleProc.info.port, '/fast');
    const blockDone = await blockPromise;

    assert.strictEqual(blockDone.statusCode, 200);
    assert.strictEqual(stalledFast.statusCode, 200);
    assert.ok(
      stalledFast.elapsedMs >= 120,
      'Expected /fast on single-worker server to stall behind /block, got ' + stalledFast.elapsedMs + 'ms'
    );
  } finally {
    singleProc.child.kill('SIGTERM');
    const singleExit = await singleProc.exitPromise;
    assert.strictEqual(singleExit.code, 0);
  }
});

test('cluster isolates blocked worker so sibling worker serves /fast immediately', async function () {
  const clusterHandle = await startClusterMaster({
    host: '127.0.0.1',
    port: 0,
    workers: 2,
    workerPoolSize: 1,
    respawnOnCrash: false
  });

  try {
    assert.strictEqual(clusterHandle.workers.length, 2);

    const seenPids = new Set();
    for (let i = 0; i < 6; i += 1) {
      const res = await httpGetJson(clusterHandle.port, '/fast');
      assert.strictEqual(res.statusCode, 200);
      assert.notStrictEqual(res.body.pid, clusterHandle.masterPid);
      seenPids.add(res.body.pid);
    }
    assert.strictEqual(seenPids.size, 2, 'Expected round-robin distribution across both workers');

    const blockPromise = httpGetJson(clusterHandle.port, '/block?ms=240');
    await sleep(25);
    const isolatedFast = await httpGetJson(clusterHandle.port, '/fast');
    const blockDone = await blockPromise;

    assert.strictEqual(blockDone.statusCode, 200);
    assert.strictEqual(isolatedFast.statusCode, 200);
    assert.notStrictEqual(isolatedFast.body.pid, blockDone.body.pid);
    assert.ok(
      isolatedFast.elapsedMs < 120,
      'Expected sibling cluster worker to answer /fast in <120ms while peer blocked 240ms, got ' +
        isolatedFast.elapsedMs + 'ms'
    );
  } finally {
    await clusterHandle.shutdown();
  }
});

test('drains in-flight worker requests cleanly upon OS SIGTERM before exiting 0', async function () {
  const clusterProc = await spawnJsonReadyServer('serverCluster.js', ['--workers', '2']);
  const readyInfo = clusterProc.info;

  assert.strictEqual(readyInfo.status, 'listening');
  assert.strictEqual(readyInfo.workers.length, 2);

  const inFlightPromise = httpGetJson(readyInfo.port, '/hash?iterations=75000');
  await sleep(25);
  clusterProc.child.kill('SIGTERM');

  const inFlightResponse = await inFlightPromise;
  const exitResult = await clusterProc.exitPromise;

  assert.strictEqual(inFlightResponse.statusCode, 200);
  assert.strictEqual(inFlightResponse.body.route, 'hash');
  assert.strictEqual(exitResult.code, 0);
});

test('exposes CLI usage and non-zero exit code on invalid subcommands', async function () {
  const helpRes = await execCli(['--help']);
  assert.strictEqual(helpRes.code, 0);
  assert.ok(helpRes.stdout.indexOf('Usage: node src/cli.js') !== -1);

  const badRes = await execCli(['nonexistent-subcommand']);
  assert.notStrictEqual(badRes.code, 0);
  assert.ok(badRes.stderr.indexOf('Unknown command') !== -1);
});

async function runAllTests() {
  const suiteStart = process.hrtime();
  let passed = 0;

  for (let i = 0; i < suites.length; i += 1) {
    const item = suites[i];
    const t0 = process.hrtime();
    try {
      await item.fn();
      passed += 1;
      process.stdout.write(
        'PASS ' + item.name + ' (' + toElapsedMs(t0).toFixed(1) + 'ms)\n'
      );
    } catch (err) {
      process.stderr.write('FAIL ' + item.name + '\n' + (err.stack || err.message) + '\n');
      process.exit(1);
    }
  }

  process.stdout.write(
    '\n' + passed + '/' + suites.length + ' tests passed in ' +
      toElapsedMs(suiteStart).toFixed(1) + 'ms\n'
  );
}

runAllTests();
