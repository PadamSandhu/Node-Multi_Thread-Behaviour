'use strict';

const os = require('os');
const cluster = require('cluster');
const { assertBoundedInt } = require('./threadpoolBench');
const { startSingleServer } = require('./serverSingle');

function defaultWorkerCount() {
  const cpuCount = os.cpus().length || 1;
  return Math.min(Math.max(1, cpuCount), 4);
}

function normalizeClusterOptions(options) {
  const opts = options || {};
  const workers = opts.workers !== undefined
    ? assertBoundedInt(opts.workers, 'workers', 1, 32)
    : defaultWorkerCount();
  const workerPoolSize = opts.workerPoolSize !== undefined
    ? assertBoundedInt(opts.workerPoolSize, 'workerPoolSize', 1, 128)
    : 1;
  const host = opts.host !== undefined ? opts.host : '127.0.0.1';
  if (typeof host !== 'string' || host.trim() === '') {
    throw new TypeError('host must be a non-empty string');
  }
  const port = opts.port !== undefined
    ? assertBoundedInt(opts.port, 'port', 0, 65535)
    : 4000;
  const defaultBlockMs = opts.defaultBlockMs !== undefined
    ? assertBoundedInt(opts.defaultBlockMs, 'defaultBlockMs', 0, 10000)
    : 250;
  const defaultIterations = opts.defaultIterations !== undefined
    ? assertBoundedInt(opts.defaultIterations, 'defaultIterations', 1, 500000)
    : 100000;
  const drainTimeoutMs = opts.drainTimeoutMs !== undefined
    ? assertBoundedInt(opts.drainTimeoutMs, 'drainTimeoutMs', 50, 30000)
    : 3000;
  const respawnOnCrash = opts.respawnOnCrash !== undefined ? Boolean(opts.respawnOnCrash) : true;
  const handleSignals = Boolean(opts.handleSignals);

  return {
    workers: workers,
    workerPoolSize: workerPoolSize,
    host: host,
    port: port,
    defaultBlockMs: defaultBlockMs,
    defaultIterations: defaultIterations,
    drainTimeoutMs: drainTimeoutMs,
    respawnOnCrash: respawnOnCrash,
    handleSignals: handleSignals
  };
}

async function startClusterMaster(options) {
  if (!cluster.isMaster) {
    throw new Error('startClusterMaster can only be called from cluster master');
  }

  const cfg = normalizeClusterOptions(options);
  cluster.schedulingPolicy = cluster.SCHED_RR;
  cluster.setupMaster({ exec: __filename, args: [] });

  // Passing UV_THREADPOOL_SIZE to cluster.fork isolates each worker's libuv pool prior to initialization.
  const workerEnv = {
    UV_THREADPOOL_SIZE: String(cfg.workerPoolSize),
    CLUSTER_MANAGED_WORKER: '1',
    CLUSTER_HOST: cfg.host,
    CLUSTER_PORT: String(cfg.port),
    CLUSTER_BLOCK_MS: String(cfg.defaultBlockMs),
    CLUSTER_ITERATIONS: String(cfg.defaultIterations),
    CLUSTER_DRAIN_MS: String(cfg.drainTimeoutMs)
  };

  const activeWorkers = new Map();
  const listeningWorkers = new Map();
  let boundHost = cfg.host;
  let boundPort = cfg.port;
  let startupDone = false;
  let shuttingDown = false;
  let shutdownPromise = null;

  function forkManagedWorker() {
    const worker = cluster.fork(workerEnv);
    activeWorkers.set(worker.id, worker);
    return worker;
  }

  return new Promise(function (resolve, reject) {
    let resolveShutdown = null;

    function cleanupMasterListeners() {
      cluster.removeListener('listening', onWorkerListening);
      cluster.removeListener('exit', onWorkerExit);
    }

    function onSignal() {
      shutdown().then(function () {
        process.exit(0);
      });
    }

    function detachSignals() {
      if (cfg.handleSignals) {
        process.removeListener('SIGTERM', onSignal);
        process.removeListener('SIGINT', onSignal);
      }
    }

    function shutdown() {
      if (shutdownPromise) {
        return shutdownPromise;
      }
      shuttingDown = true;
      detachSignals();

      if (activeWorkers.size === 0) {
        cleanupMasterListeners();
        shutdownPromise = Promise.resolve();
        return shutdownPromise;
      }

      shutdownPromise = new Promise(function (res) {
        resolveShutdown = res;
        const forceKillTimer = setTimeout(function () {
          activeWorkers.forEach(function (w) {
            if (!w.isDead()) {
              w.process.kill('SIGKILL');
            }
          });
        }, cfg.drainTimeoutMs + 500);
        if (typeof forceKillTimer.unref === 'function') {
          forceKillTimer.unref();
        }

        activeWorkers.forEach(function (w) {
          if (!w.isDead()) {
            w.process.kill('SIGTERM');
          }
        });
      }).then(function () {
        cleanupMasterListeners();
      });

      return shutdownPromise;
    }

    function onWorkerListening(worker, address) {
      if (!activeWorkers.has(worker.id)) {
        return;
      }
      boundHost = address.address || cfg.host;
      boundPort = address.port;
      workerEnv.CLUSTER_PORT = String(boundPort);
      listeningWorkers.set(worker.id, {
        id: worker.id,
        pid: worker.process.pid,
        port: boundPort
      });

      if (!startupDone && listeningWorkers.size === cfg.workers) {
        startupDone = true;
        if (cfg.handleSignals) {
          process.on('SIGTERM', onSignal);
          process.on('SIGINT', onSignal);
        }
        resolve({
          masterPid: process.pid,
          host: boundHost,
          port: boundPort,
          workerPoolSize: cfg.workerPoolSize,
          workers: Array.from(listeningWorkers.values()),
          getWorkerPids: function () {
            const pids = [];
            activeWorkers.forEach(function (w) {
              pids.push(w.process.pid);
            });
            return pids;
          },
          shutdown: shutdown
        });
      }
    }

    function onWorkerExit(worker, code, signal) {
      if (!activeWorkers.has(worker.id)) {
        return;
      }
      activeWorkers.delete(worker.id);
      listeningWorkers.delete(worker.id);

      if (!startupDone && !shuttingDown) {
        shuttingDown = true;
        activeWorkers.forEach(function (w) {
          if (!w.isDead()) {
            w.process.kill('SIGTERM');
          }
        });
        cleanupMasterListeners();
        reject(
          new Error(
            'Cluster worker ' + worker.id + ' exited during startup (code=' +
              code + ', signal=' + signal + ')'
          )
        );
        return;
      }

      if (!shuttingDown && cfg.respawnOnCrash) {
        forkManagedWorker();
        return;
      }

      if (shuttingDown && activeWorkers.size === 0 && resolveShutdown) {
        resolveShutdown();
      }
    }

    cluster.on('listening', onWorkerListening);
    cluster.on('exit', onWorkerExit);

    for (let i = 0; i < cfg.workers; i += 1) {
      forkManagedWorker();
    }
  });
}

async function runManagedWorker() {
  const host = process.env.CLUSTER_HOST || '127.0.0.1';
  const port = Number(process.env.CLUSTER_PORT || '4000');
  const defaultBlockMs = Number(process.env.CLUSTER_BLOCK_MS || '250');
  const defaultIterations = Number(process.env.CLUSTER_ITERATIONS || '100000');
  const drainTimeoutMs = Number(process.env.CLUSTER_DRAIN_MS || '3000');

  const handle = await startSingleServer({
    host: host,
    port: port,
    defaultBlockMs: defaultBlockMs,
    defaultIterations: defaultIterations,
    drainTimeoutMs: drainTimeoutMs,
    mode: 'cluster',
    workerId: cluster.worker ? cluster.worker.id : null,
    handleSignals: false
  });

  let exiting = false;
  function shutdownWorker() {
    if (exiting) {
      return;
    }
    exiting = true;
    handle.close().then(function () {
      process.exit(0);
    });
  }

  process.on('SIGTERM', shutdownWorker);
  process.on('SIGINT', shutdownWorker);
  if (cluster.worker) {
    cluster.worker.on('disconnect', shutdownWorker);
  }
  return handle;
}

function parseClusterCliArgs(argv) {
  const parsed = { jsonReady: false, options: { handleSignals: true } };
  if (process.env.PORT !== undefined && process.env.PORT !== '') {
    if (!/^-?\d+$/.test(process.env.PORT)) {
      throw new TypeError('PORT environment variable must be an integer');
    }
    parsed.options.port = Number(process.env.PORT);
  }
  if (process.env.WORKERS !== undefined && process.env.WORKERS !== '') {
    if (!/^-?\d+$/.test(process.env.WORKERS)) {
      throw new TypeError('WORKERS environment variable must be an integer');
    }
    parsed.options.workers = Number(process.env.WORKERS);
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json-ready') {
      parsed.jsonReady = true;
    } else if (
      arg === '--port' ||
      arg === '--workers' ||
      arg === '--worker-pool-size' ||
      arg === '--block-ms' ||
      arg === '--iterations'
    ) {
      const next = argv[i + 1];
      if (next === undefined || !/^-?\d+$/.test(next)) {
        throw new TypeError('Expected integer value after ' + arg);
      }
      i += 1;
      const val = Number(next);
      if (arg === '--port') parsed.options.port = val;
      if (arg === '--workers') parsed.options.workers = val;
      if (arg === '--worker-pool-size') parsed.options.workerPoolSize = val;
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
  const cli = parseClusterCliArgs(argv);
  const handle = await startClusterMaster(cli.options);
  if (cli.jsonReady) {
    process.stdout.write(
      JSON.stringify({
        status: 'listening',
        mode: 'cluster',
        masterPid: handle.masterPid,
        host: handle.host,
        port: handle.port,
        workerPoolSize: handle.workerPoolSize,
        workers: handle.workers
      }) + '\n'
    );
  } else {
    process.stdout.write(
      'Cluster master (pid=' + handle.masterPid + ', workers=' + handle.workers.length +
        ', worker_pool=' + handle.workerPoolSize + ') listening on http://' +
        handle.host + ':' + handle.port + '\n'
    );
  }
  return handle;
}

if (!cluster.isMaster && process.env.CLUSTER_MANAGED_WORKER === '1') {
  runManagedWorker().catch(function (err) {
    process.stderr.write(err.message + '\n');
    process.exit(1);
  });
} else if (require.main === module) {
  runCli(process.argv.slice(2)).catch(function (err) {
    process.stderr.write(err.message + '\n');
    process.exit(1);
  });
}

module.exports = {
  normalizeClusterOptions: normalizeClusterOptions,
  startClusterMaster: startClusterMaster,
  parseClusterCliArgs: parseClusterCliArgs,
  runCli: runCli
};
