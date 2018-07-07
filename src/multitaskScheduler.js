'use strict';

const fs = require('fs');
const crypto = require('crypto');
const childProcess = require('child_process');
const { assertBoundedInt, readConfiguredPoolSize } = require('./threadpoolBench');
const { validateHttpUrl, withLocalHttpServer, requestOnce } = require('./networkIoBench');

function toElapsedMs(startHr) {
  const diff = process.hrtime(startHr);
  return Number((diff[0] * 1e3 + diff[1] / 1e6).toFixed(2));
}

function normalizeMultitaskOptions(options) {
  const opts = options || {};
  const hashCount = opts.hashCount !== undefined
    ? assertBoundedInt(opts.hashCount, 'hashCount', 0, 64)
    : 4;
  const iterations = opts.iterations !== undefined
    ? assertBoundedInt(opts.iterations, 'iterations', 1, 1000000)
    : 100000;
  const httpLatencyMs = opts.httpLatencyMs !== undefined
    ? assertBoundedInt(opts.httpLatencyMs, 'httpLatencyMs', 0, 5000)
    : 20;
  const timeoutMs = opts.timeoutMs !== undefined
    ? assertBoundedInt(opts.timeoutMs, 'timeoutMs', 50, 30000)
    : 5000;
  const filePath = opts.filePath !== undefined ? opts.filePath : __filename;
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new TypeError('filePath must be a non-empty string');
  }
  const url = opts.url !== undefined ? validateHttpUrl(opts.url).toString() : null;

  return {
    hashCount: hashCount,
    iterations: iterations,
    httpLatencyMs: httpLatencyMs,
    timeoutMs: timeoutMs,
    filePath: filePath,
    url: url
  };
}

function executeMultitaskTick(targetUrl, cfg) {
  const configuredPoolSize = readConfiguredPoolSize();
  const totalExpected = 2 + cfg.hashCount;

  return new Promise(function (resolve, reject) {
    const startHr = process.hrtime();
    const events = [];
    let settled = false;

    function fail(err) {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    }

    function recordEvent(entry) {
      if (settled) {
        return;
      }
      const completionOrder = events.length + 1;
      events.push(
        Object.assign(
          { completionOrder: completionOrder },
          entry,
          { elapsedMs: toElapsedMs(startHr) }
        )
      );
      if (events.length === totalExpected) {
        settled = true;
        resolve({
          configuredPoolSize: configuredPoolSize,
          hashCount: cfg.hashCount,
          iterations: cfg.iterations,
          httpLatencyMs: cfg.url ? null : cfg.httpLatencyMs,
          totalElapsedMs: toElapsedMs(startHr),
          events: events
        });
      }
    }

    requestOnce(targetUrl, cfg.timeoutMs).then(
      function (res) {
        recordEvent({
          kind: 'http',
          label: 'http',
          taskId: null,
          bytes: res.bytes
        });
      },
      fail
    );

    // fs.readFile spans multiple uv_queue_work hops, yielding its worker slot to queued pbkdf2 jobs after open.
    fs.readFile(cfg.filePath, function (err, buf) {
      if (err) {
        fail(err);
        return;
      }
      recordEvent({
        kind: 'fs',
        label: 'fs',
        taskId: null,
        bytes: buf.length
      });
    });

    for (let i = 1; i <= cfg.hashCount; i += 1) {
      const taskId = i;
      crypto.pbkdf2(
        'multitask-' + taskId,
        'multitask-salt',
        cfg.iterations,
        512,
        'sha512',
        function (err, derivedKey) {
          if (err) {
            fail(err);
            return;
          }
          recordEvent({
            kind: 'hash',
            label: 'hash-' + taskId,
            taskId: taskId,
            bytes: derivedKey.length
          });
        }
      );
    }
  });
}

async function runMultitaskExperiment(options) {
  const cfg = normalizeMultitaskOptions(options);
  if (cfg.url) {
    return executeMultitaskTick(cfg.url, cfg);
  }
  return withLocalHttpServer(cfg.httpLatencyMs, function (baseUrl) {
    return executeMultitaskTick(baseUrl, cfg);
  });
}

async function runMultitaskInSubprocess(options) {
  const opts = options || {};
  const poolSize = opts.poolSize !== undefined
    ? assertBoundedInt(opts.poolSize, 'poolSize', 1, 128)
    : 4;
  const cfg = normalizeMultitaskOptions(opts);

  const args = [
    __filename,
    '--json',
    '--child',
    '--hashes', String(cfg.hashCount),
    '--iterations', String(cfg.iterations),
    '--http-latency-ms', String(cfg.httpLatencyMs),
    '--timeout-ms', String(cfg.timeoutMs),
    '--file', cfg.filePath
  ];
  if (cfg.url) {
    args.push('--url', cfg.url);
  }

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
          reject(new Error('Multitask subprocess failed: ' + detail));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(new Error('Invalid JSON from multitask subprocess: ' + parseErr.message));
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
    } else if (
      arg === '--hashes' ||
      arg === '--iterations' ||
      arg === '--http-latency-ms' ||
      arg === '--timeout-ms' ||
      arg === '--pool-size'
    ) {
      const next = argv[i + 1];
      if (next === undefined || !/^-?\d+$/.test(next)) {
        throw new TypeError('Expected integer value after ' + arg);
      }
      i += 1;
      const val = Number(next);
      if (arg === '--hashes') parsed.options.hashCount = val;
      if (arg === '--iterations') parsed.options.iterations = val;
      if (arg === '--http-latency-ms') parsed.options.httpLatencyMs = val;
      if (arg === '--timeout-ms') parsed.options.timeoutMs = val;
      if (arg === '--pool-size') parsed.poolSize = val;
    } else if (arg === '--file') {
      const next = argv[i + 1];
      if (!next) {
        throw new TypeError('Expected file path after --file');
      }
      i += 1;
      parsed.options.filePath = next;
    } else if (arg === '--url') {
      const next = argv[i + 1];
      if (!next) {
        throw new TypeError('Expected URL after --url');
      }
      i += 1;
      parsed.options.url = next;
    } else {
      throw new TypeError('Unknown argument: ' + arg);
    }
  }
  return parsed;
}

function formatReport(report) {
  const lines = [
    'Multitask Contention Experiment (UV_THREADPOOL_SIZE=' + report.configuredPoolSize +
      ', hashes=' + report.hashCount + ', iterations=' + report.iterations + ')',
    'order  kind   label     bytes   elapsed_ms'
  ];
  for (let i = 0; i < report.events.length; i += 1) {
    const ev = report.events[i];
    lines.push(
      String(ev.completionOrder).padEnd(7) +
      ev.kind.padEnd(7) +
      ev.label.padEnd(10) +
      String(ev.bytes).padEnd(8) +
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
    report = await runMultitaskInSubprocess(
      Object.assign({}, cli.options, { poolSize: cli.poolSize })
    );
  } else {
    report = await runMultitaskExperiment(cli.options);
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
  runMultitaskExperiment: runMultitaskExperiment,
  runMultitaskInSubprocess: runMultitaskInSubprocess,
  formatReport: formatReport,
  runCli: runCli
};
