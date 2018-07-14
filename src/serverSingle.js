'use strict';

const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { assertBoundedInt } = require('./threadpoolBench');

function toElapsedMs(startHr) {
  const diff = process.hrtime(startHr);
  return Number((diff[0] * 1e3 + diff[1] / 1e6).toFixed(2));
}

function blockEventLoop(durationMs) {
  const targetMs = assertBoundedInt(durationMs, 'durationMs', 0, 10000);
  const startHr = process.hrtime();
  while (toElapsedMs(startHr) < targetMs) {}
  return toElapsedMs(startHr);
}

function parseQueryInt(rawValue, fallback, min, max) {
  if (rawValue === undefined) {
    return { ok: true, value: fallback };
  }
  if (typeof rawValue !== 'string' || !/^-?\d+$/.test(rawValue)) {
    return { ok: false, error: 'must be an integer' };
  }
  const num = Number(rawValue);
  if (!Number.isInteger(num) || num < min || num > max) {
    return { ok: false, error: 'must be between ' + min + ' and ' + max };
  }
  return { ok: true, value: num };
}

function createSingleApp(options) {
  const opts = options || {};
  const defaultBlockMs = opts.defaultBlockMs !== undefined
    ? assertBoundedInt(opts.defaultBlockMs, 'defaultBlockMs', 0, 10000)
    : 250;
  const defaultIterations = opts.defaultIterations !== undefined
    ? assertBoundedInt(opts.defaultIterations, 'defaultIterations', 1, 500000)
    : 100000;
  const mode = opts.mode || 'single';
  const workerId = opts.workerId !== undefined ? opts.workerId : null;

  const app = express();
  app.disable('x-powered-by');

  function sendFast(req, res) {
    res.status(200).json({
      status: 'ok',
      route: 'fast',
      mode: mode,
      workerId: workerId,
      pid: process.pid
    });
  }

  app.get('/fast', sendFast);
  app.get('/health', sendFast);

  app.get('/block', function (req, res) {
    const parsed = parseQueryInt(req.query.ms, defaultBlockMs, 0, 10000);
    if (!parsed.ok) {
      res.status(400).json({ error: 'Invalid ms query parameter: ' + parsed.error });
      return;
    }
    const blockedMs = blockEventLoop(parsed.value);
    res.status(200).json({
      status: 'ok',
      route: 'block',
      mode: mode,
      workerId: workerId,
      pid: process.pid,
      requestedMs: parsed.value,
      blockedMs: blockedMs
    });
  });

  function handleHash(req, res, next) {
    const parsed = parseQueryInt(req.query.iterations, defaultIterations, 1, 500000);
    if (!parsed.ok) {
      res.status(400).json({ error: 'Invalid iterations query parameter: ' + parsed.error });
      return;
    }
    const startHr = process.hrtime();
    crypto.pbkdf2(
      'http-workload',
      'http-salt',
      parsed.value,
      512,
      'sha512',
      function (err) {
        if (err) {
          next(err);
          return;
        }
        res.status(200).json({
          status: 'ok',
          route: 'hash',
          mode: mode,
          workerId: workerId,
          pid: process.pid,
          iterations: parsed.value,
          elapsedMs: toElapsedMs(startHr)
        });
      }
    );
  }

  app.get('/hash', handleHash);
  app.get('/', handleHash);

  app.use(function (req, res) {
    res.status(404).json({ error: 'Not found' });
  });

  app.use(function (err, req, res, next) {
    if (res.headersSent) {
      next(err);
      return;
    }
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}

async function startSingleServer(options) {
  const opts = options || {};
  const host = opts.host !== undefined ? opts.host : '127.0.0.1';
  if (typeof host !== 'string' || host.trim() === '') {
    throw new TypeError('host must be a non-empty string');
  }
  const port = opts.port !== undefined
    ? assertBoundedInt(opts.port, 'port', 0, 65535)
    : 3000;
  const drainTimeoutMs = opts.drainTimeoutMs !== undefined
    ? assertBoundedInt(opts.drainTimeoutMs, 'drainTimeoutMs', 50, 30000)
    : 3000;
  const handleSignals = Boolean(opts.handleSignals);

  const app = createSingleApp(opts);
  const server = http.createServer(app);
  const sockets = new Set();
  const inFlight = new Map();
  let isClosing = false;
  let closingPromise = null;

  server.on('connection', function (socket) {
    sockets.add(socket);
    inFlight.set(socket, 0);
    socket.on('close', function () {
      sockets.delete(socket);
      inFlight.delete(socket);
    });
  });

  server.on('request', function (req, res) {
    const sock = req.socket;
    if (sock && inFlight.has(sock)) {
      inFlight.set(sock, inFlight.get(sock) + 1);
    }

    const origWriteHead = res.writeHead;
    res.writeHead = function () {
      if (isClosing && !res.headersSent) {
        res.setHeader('Connection', 'close');
      }
      return origWriteHead.apply(this, arguments);
    };

    let decremented = false;
    function onComplete() {
      if (decremented) {
        return;
      }
      decremented = true;
      if (sock && inFlight.has(sock)) {
        const remaining = Math.max(0, inFlight.get(sock) - 1);
        inFlight.set(sock, remaining);
        if (isClosing && remaining === 0 && !sock.destroyed) {
          sock.end();
        }
      }
    }

    res.once('finish', onComplete);
    res.once('close', onComplete);
  });

  function onSignal() {
    close().then(function () {
      process.exit(0);
    });
  }

  function detachSignals() {
    if (handleSignals) {
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
    }
  }

  function close() {
    if (closingPromise) {
      return closingPromise;
    }
    isClosing = true;
    detachSignals();

    closingPromise = new Promise(function (resolve) {
      const forceTimer = setTimeout(function () {
        sockets.forEach(function (sock) {
          sock.destroy();
        });
        resolve();
      }, drainTimeoutMs);
      if (typeof forceTimer.unref === 'function') {
        forceTimer.unref();
      }

      sockets.forEach(function (sock) {
        if ((inFlight.get(sock) || 0) === 0) {
          sock.destroy();
        }
      });

      server.close(function () {
        clearTimeout(forceTimer);
        resolve();
      });
    });

    return closingPromise;
  }

  return new Promise(function (resolve, reject) {
    server.once('error', reject);
    server.listen(port, host, function () {
      if (handleSignals) {
        process.on('SIGTERM', onSignal);
        process.on('SIGINT', onSignal);
      }
      const addr = server.address();
      resolve({
        app: app,
        server: server,
        host: addr.address,
        port: addr.port,
        pid: process.pid,
        close: close
      });
    });
  });
}

function parseServerCliArgs(argv) {
  const parsed = { jsonReady: false, options: { handleSignals: true } };
  if (process.env.PORT !== undefined && process.env.PORT !== '') {
    if (!/^-?\d+$/.test(process.env.PORT)) {
      throw new TypeError('PORT environment variable must be an integer');
    }
    parsed.options.port = Number(process.env.PORT);
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json-ready') {
      parsed.jsonReady = true;
    } else if (arg === '--port' || arg === '--block-ms' || arg === '--iterations') {
      const next = argv[i + 1];
      if (next === undefined || !/^-?\d+$/.test(next)) {
        throw new TypeError('Expected integer value after ' + arg);
      }
      i += 1;
      const val = Number(next);
      if (arg === '--port') parsed.options.port = val;
      if (arg === '--block-ms') parsed.options.defaultBlockMs = val;
      if (arg === '--iterations') parsed.options.defaultIterations = val;
    } else if (arg === '--host') {
      const next = argv[i + 1];
      if (!next) {
        throw new TypeError('Expected hostname after --host');
      }
      i += 1;
      parsed.options.host = next;
    } else {
      throw new TypeError('Unknown argument: ' + arg);
    }
  }
  return parsed;
}

async function runCli(argv) {
  const cli = parseServerCliArgs(argv);
  const handle = await startSingleServer(cli.options);
  if (cli.jsonReady) {
    process.stdout.write(
      JSON.stringify({
        status: 'listening',
        mode: 'single',
        pid: handle.pid,
        host: handle.host,
        port: handle.port
      }) + '\n'
    );
  } else {
    process.stdout.write(
      'Single-worker server (pid=' + handle.pid + ') listening on http://' +
        handle.host + ':' + handle.port + '\n'
    );
  }
  return handle;
}

if (require.main === module) {
  runCli(process.argv.slice(2)).catch(function (err) {
    process.stderr.write(err.message + '\n');
    process.exit(1);
  });
}

module.exports = {
  blockEventLoop: blockEventLoop,
  createSingleApp: createSingleApp,
  startSingleServer: startSingleServer,
  parseServerCliArgs: parseServerCliArgs,
  runCli: runCli
};
