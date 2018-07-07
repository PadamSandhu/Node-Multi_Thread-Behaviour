'use strict';

const http = require('http');
const https = require('https');
const childProcess = require('child_process');
const { URL } = require('url');
const { assertBoundedInt, readConfiguredPoolSize } = require('./threadpoolBench');

function toElapsedMs(startHr) {
  const diff = process.hrtime(startHr);
  return Number((diff[0] * 1e3 + diff[1] / 1e6).toFixed(2));
}

function validateHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new TypeError('url must be a non-empty string');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (err) {
    throw new TypeError('Invalid URL: ' + rawUrl);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError('Unsupported protocol: ' + parsed.protocol);
  }
  return parsed;
}

function withLocalHttpServer(latencyMs, workFn) {
  const delay = assertBoundedInt(latencyMs, 'latencyMs', 0, 5000);
  const sockets = new Set();
  const timers = new Set();

  const server = http.createServer(function (req, res) {
    req.resume();
    const timer = setTimeout(function () {
      timers.delete(timer);
      if (res.finished) {
        return;
      }
      const body = JSON.stringify({ ok: true, latencyMs: delay });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'Connection': 'close'
      });
      res.end(body);
    }, delay);
    timers.add(timer);
  });

  server.on('connection', function (socket) {
    sockets.add(socket);
    socket.on('close', function () {
      sockets.delete(socket);
    });
  });

  function closeServer() {
    return new Promise(function (resolve) {
      timers.forEach(function (t) {
        clearTimeout(t);
      });
      timers.clear();
      sockets.forEach(function (s) {
        s.destroy();
      });
      sockets.clear();
      server.close(function () {
        resolve();
      });
    });
  }

  return new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', function () {
      const addr = server.address();
      const baseUrl = 'http://127.0.0.1:' + addr.port + '/ping';
      Promise.resolve()
        .then(function () {
          return workFn(baseUrl);
        })
        .then(
          function (result) {
            return closeServer().then(function () {
              resolve(result);
            });
          },
          function (err) {
            return closeServer().then(function () {
              reject(err);
            });
          }
        );
    });
  });
}

function requestOnce(rawUrl, timeoutMs) {
  const parsed = validateHttpUrl(rawUrl);
  const timeout = timeoutMs !== undefined
    ? assertBoundedInt(timeoutMs, 'timeoutMs', 50, 30000)
    : 5000;
  const transport = parsed.protocol === 'https:' ? https : http;
  const defaultPort = parsed.protocol === 'https:' ? 443 : 80;

  return new Promise(function (resolve, reject) {
    const startHr = process.hrtime();
    let settled = false;

    const req = transport.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : defaultPort,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        agent: false
      },
      function (res) {
        let bytes = 0;
        res.on('data', function (chunk) {
          bytes += chunk.length;
        });
        res.on('end', function () {
          if (settled) {
            return;
          }
          settled = true;
          if (res.statusCode < 200 || res.statusCode >= 400) {
            reject(new Error('HTTP request failed with status ' + res.statusCode));
            return;
          }
          resolve({
            statusCode: res.statusCode,
            bytes: bytes,
            elapsedMs: toElapsedMs(startHr)
          });
        });
      }
    );

    req.setTimeout(timeout, function () {
      req.destroy(new Error('HTTP request timed out after ' + timeout + 'ms'));
    });

    req.on('error', function (err) {
      if (settled) {
        return;
      }
      settled = true;
      reject(err);
    });

    req.end();
  });
}

function normalizeNetworkOptions(options) {
  const opts = options || {};
  const concurrency = opts.concurrency !== undefined
    ? assertBoundedInt(opts.concurrency, 'concurrency', 1, 128)
    : 8;
  const latencyMs = opts.latencyMs !== undefined
    ? assertBoundedInt(opts.latencyMs, 'latencyMs', 0, 5000)
    : 35;
  const timeoutMs = opts.timeoutMs !== undefined
    ? assertBoundedInt(opts.timeoutMs, 'timeoutMs', 50, 30000)
    : 5000;
  const url = opts.url !== undefined ? validateHttpUrl(opts.url).toString() : null;

  return {
    concurrency: concurrency,
    latencyMs: latencyMs,
    timeoutMs: timeoutMs,
    url: url
  };
}

function executeBatch(targetUrl, cfg) {
  const startHr = process.hrtime();
  const events = [];
  const tasks = [];

  for (let i = 1; i <= cfg.concurrency; i += 1) {
    const requestId = i;
    tasks.push(
      requestOnce(targetUrl, cfg.timeoutMs).then(function (res) {
        const completionOrder = events.length + 1;
        events.push({
          requestId: requestId,
          completionOrder: completionOrder,
          statusCode: res.statusCode,
          bytes: res.bytes,
          elapsedMs: toElapsedMs(startHr)
        });
      })
    );
  }

  return Promise.all(tasks).then(function () {
    const totalElapsedMs = toElapsedMs(startHr);
    const timings = events.map(function (ev) {
      return ev.elapsedMs;
    });
    const minElapsedMs = Math.min.apply(null, timings);
    const maxElapsedMs = Math.max.apply(null, timings);

    return {
      configuredPoolSize: readConfiguredPoolSize(),
      concurrency: cfg.concurrency,
      targetUrl: targetUrl,
      simulatedLatencyMs: cfg.url ? null : cfg.latencyMs,
      totalElapsedMs: totalElapsedMs,
      minElapsedMs: minElapsedMs,
      maxElapsedMs: maxElapsedMs,
      spreadMs: Number((maxElapsedMs - minElapsedMs).toFixed(2)),
      events: events
    };
  });
}

async function runNetworkIoBench(options) {
  const cfg = normalizeNetworkOptions(options);
  if (cfg.url) {
    return executeBatch(cfg.url, cfg);
  }
  return withLocalHttpServer(cfg.latencyMs, function (baseUrl) {
    return executeBatch(baseUrl, cfg);
  });
}

async function runNetworkIoInSubprocess(options) {
  const opts = options || {};
  const poolSize = opts.poolSize !== undefined
    ? assertBoundedInt(opts.poolSize, 'poolSize', 1, 128)
    : 1;
  const cfg = normalizeNetworkOptions(opts);

  const args = [
    __filename,
    '--json',
    '--child',
    '--concurrency', String(cfg.concurrency),
    '--latency-ms', String(cfg.latencyMs),
    '--timeout-ms', String(cfg.timeoutMs)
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
          reject(new Error('Network I/O subprocess failed: ' + detail));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseErr) {
          reject(new Error('Invalid JSON from network I/O subprocess: ' + parseErr.message));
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
      arg === '--concurrency' ||
      arg === '--latency-ms' ||
      arg === '--timeout-ms' ||
      arg === '--pool-size'
    ) {
      const next = argv[i + 1];
      if (next === undefined || !/^-?\d+$/.test(next)) {
        throw new TypeError('Expected integer value after ' + arg);
      }
      i += 1;
      const val = Number(next);
      if (arg === '--concurrency') parsed.options.concurrency = val;
      if (arg === '--latency-ms') parsed.options.latencyMs = val;
      if (arg === '--timeout-ms') parsed.options.timeoutMs = val;
      if (arg === '--pool-size') parsed.poolSize = val;
    } else if (arg === '--url') {
      const next = argv[i + 1];
      if (!next) {
        throw new TypeError('Expected URL value after --url');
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
    'OS Socket Network I/O Benchmark (UV_THREADPOOL_SIZE=' + report.configuredPoolSize +
      ', concurrency=' + report.concurrency + ')',
    'order  req    status  elapsed_ms'
  ];
  for (let i = 0; i < report.events.length; i += 1) {
    const ev = report.events[i];
    lines.push(
      String(ev.completionOrder).padEnd(7) +
      ('#' + ev.requestId).padEnd(7) +
      String(ev.statusCode).padEnd(8) +
      ev.elapsedMs.toFixed(2)
    );
  }
  lines.push(
    'min_ms: ' + report.minElapsedMs.toFixed(2) +
    '  max_ms: ' + report.maxElapsedMs.toFixed(2) +
    '  spread_ms: ' + report.spreadMs.toFixed(2)
  );
  return lines.join('\n');
}

async function runCli(argv) {
  const cli = parseCliArgs(argv);
  let report;
  if (cli.poolSize !== undefined && !cli.child) {
    report = await runNetworkIoInSubprocess(
      Object.assign({}, cli.options, { poolSize: cli.poolSize })
    );
  } else {
    report = await runNetworkIoBench(cli.options);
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
  validateHttpUrl: validateHttpUrl,
  withLocalHttpServer: withLocalHttpServer,
  requestOnce: requestOnce,
  runNetworkIoBench: runNetworkIoBench,
  runNetworkIoInSubprocess: runNetworkIoInSubprocess,
  formatReport: formatReport,
  runCli: runCli
};
