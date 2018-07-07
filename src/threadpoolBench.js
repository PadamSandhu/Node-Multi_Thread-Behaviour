'use strict';

const crypto = require('crypto');
const childProcess = require('child_process');

const DEFAULT_POOL_SIZE = 4;
const SUPPORTED_HASHES = new Set(crypto.getHashes());

function toElapsedMs(startHr) {
  const diff = process.hrtime(startHr);
  return Number((diff[0] * 1e3 + diff[1] / 1e6).toFixed(2));
}

function assertBoundedInt(value, name, min, max) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new TypeError(name + ' must be an integer');
  }
  if (value < min || value > max) {
    throw new RangeError(name + ' must be between ' + min + ' and ' + max);
  }
  return value;
}

function readConfiguredPoolSize() {
  const raw = process.env.UV_THREADPOOL_SIZE;
  if (raw === undefined || raw === '') {
    return DEFAULT_POOL_SIZE;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return DEFAULT_POOL_SIZE;
  }
  return Math.min(parsed, 128);
}

function normalizeOptions(options) {
  const opts = options || {};
  const tasks = opts.tasks !== undefined ? assertBoundedInt(opts.tasks, 'tasks', 1, 128) : 5;
  const iterations = opts.iterations !== undefined
    ? assertBoundedInt(opts.iterations, 'iterations', 1, 1000000)
    : 100000;
  const keylen = opts.keylen !== undefined ? assertBoundedInt(opts.keylen, 'keylen', 1, 1024) : 512;
  const digest = opts.digest !== undefined ? opts.digest : 'sha512';

  if (typeof digest !== 'string' || !SUPPORTED_HASHES.has(digest)) {
    throw new TypeError('Unsupported digest algorithm: ' + String(digest));
  }

  return { tasks: tasks, iterations: iterations, keylen: keylen, digest: digest };
}

async function runThreadpoolBench(options) {
  const cfg = normalizeOptions(options);
  const configuredPoolSize = readConfiguredPoolSize();

  return new Promise(function (resolve, reject) {
    const startHr = process.hrtime();
    const events = [];
    let settled = false;

    for (let i = 1; i <= cfg.tasks; i += 1) {
      const taskId = i;
      crypto.pbkdf2(
        'workload-' + taskId,
        'static-salt',
        cfg.iterations,
        cfg.keylen,
        cfg.digest,
        function (err, derivedKey) {
          if (settled) {
            return;
          }
          if (err) {
            settled = true;
            reject(err);
            return;
          }

          const completionOrder = events.length + 1;
          events.push({
            taskId: taskId,
            completionOrder: completionOrder,
            wave: Math.ceil(completionOrder / configuredPoolSize),
            elapsedMs: toElapsedMs(startHr),
            keyBytes: derivedKey.length
          });

          if (events.length === cfg.tasks) {
            settled = true;
            resolve({
              configuredPoolSize: configuredPoolSize,
              tasks: cfg.tasks,
              iterations: cfg.iterations,
              keylen: cfg.keylen,
              digest: cfg.digest,
              totalElapsedMs: toElapsedMs(startHr),
              events: events
            });
          }
        }
      );
    }
  });
}

async function runThreadpoolInSubprocess(options) {
  const opts = options || {};
  const poolSize = opts.poolSize !== undefined
    ? assertBoundedInt(opts.poolSize, 'poolSize', 1, 128)
    : DEFAULT_POOL_SIZE;
  const cfg = normalizeOptions(opts);

  // libuv locks UV_THREADPOOL_SIZE via uv_once on the process's first uv_queue_work call.
  const args = [
    __filename,
    '--json',
    '--child',
    '--tasks', String(cfg.tasks),
    '--iterations', String(cfg.iterations),
    '--keylen', String(cfg.keylen),
    '--digest', cfg.digest
  ];

  const env = Object.assign({}, process.env, {
    UV_THREADPOOL_SIZE: String(poolSize)
  });

  return new Promise(function (resolve, reject) {
    childProcess.execFile(
      process.execPath,
      args,
      { env: env, timeout: 30000, maxBuffer: 1024 * 1024 },
      function (err, stdout, stderr) {
        if (err) {
          const detail = stderr ? stderr.trim() : err.message;
          reject(new Error('Threadpool subprocess failed: ' + detail));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(new Error('Invalid JSON from threadpool subprocess: ' + parseErr.message));
        }
      }
    );
  });
}

function parseCliArgs(argv) {
  const parsed = { json: false, child: false, options: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--child') {
      parsed.child = true;
    } else if (arg === '--tasks' || arg === '--iterations' || arg === '--keylen' || arg === '--pool-size') {
      const next = argv[i + 1];
      if (next === undefined || !/^-?\d+$/.test(next)) {
        throw new TypeError('Expected integer value after ' + arg);
      }
      i += 1;
      const val = Number(next);
      if (arg === '--tasks') parsed.options.tasks = val;
      if (arg === '--iterations') parsed.options.iterations = val;
      if (arg === '--keylen') parsed.options.keylen = val;
      if (arg === '--pool-size') parsed.poolSize = val;
    } else if (arg === '--digest') {
      const next = argv[i + 1];
      if (!next) {
        throw new TypeError('Expected algorithm name after --digest');
      }
      i += 1;
      parsed.options.digest = next;
    } else {
      throw new TypeError('Unknown argument: ' + arg);
    }
  }
  return parsed;
}

function formatReport(report) {
  const lines = [
    'Threadpool PBKDF2 Benchmark (UV_THREADPOOL_SIZE=' + report.configuredPoolSize +
      ', tasks=' + report.tasks + ', iterations=' + report.iterations + ')',
    'order  wave  task   elapsed_ms'
  ];
  for (let i = 0; i < report.events.length; i += 1) {
    const ev = report.events[i];
    lines.push(
      String(ev.completionOrder).padEnd(7) +
      String(ev.wave).padEnd(6) +
      ('#' + ev.taskId).padEnd(7) +
      ev.elapsedMs.toFixed(2)
    );
  }
  lines.push('total_elapsed_ms: ' + report.totalElapsedMs.toFixed(2));
  return lines.join('\n');
}

async function runCli(argv) {
  const cli = parseCliArgs(argv);
  let report;
  if (cli.poolSize !== undefined && !cli.child) {
    report = await runThreadpoolInSubprocess(
      Object.assign({}, cli.options, { poolSize: cli.poolSize })
    );
  } else {
    report = await runThreadpoolBench(cli.options);
  }

  if (cli.json) {
    process.stdout.write(JSON.stringify(report) + '\n');
  } else {
    process.stdout.write(formatReport(report) + '\n');
  }
  return report;
}

if (require.main === module) {
  runCli(process.argv.slice(2)).catch(function (err) {
    process.stderr.write(err.message + '\n');
    process.exit(1);
  });
}

module.exports = {
  assertBoundedInt: assertBoundedInt,
  readConfiguredPoolSize: readConfiguredPoolSize,
  runThreadpoolBench: runThreadpoolBench,
  runThreadpoolInSubprocess: runThreadpoolInSubprocess,
  formatReport: formatReport,
  runCli: runCli
};
