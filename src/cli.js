'use strict';

const threadpoolBench = require('./threadpoolBench');
const networkIoBench = require('./networkIoBench');
const multitaskScheduler = require('./multitaskScheduler');
const serverSingle = require('./serverSingle');
const serverCluster = require('./serverCluster');

function usageText() {
  return [
    'Usage: node src/cli.js <command> [options]',
    '',
    'Commands:',
    '  threadpool      Run crypto.pbkdf2 threadpool wave benchmark',
    '                    [--pool-size N] [--tasks N] [--iterations N] [--json]',
    '  network         Run OS socket multiplexing benchmark',
    '                    [--concurrency N] [--latency-ms N] [--pool-size N] [--url URL] [--json]',
    '  multitask       Run HTTP + fs.readFile + PBKDF2 contention experiment',
    '                    [--pool-size N] [--hashes N] [--iterations N] [--http-latency-ms N] [--json]',
    '  single          Start single-process Express server',
    '                    [--port N] [--host HOST] [--block-ms N] [--iterations N]',
    '  cluster         Start multi-worker cluster Express server',
    '                    [--port N] [--host HOST] [--workers N] [--worker-pool-size N]',
    '  all             Execute threadpool, network, and multitask benchmarks sequentially'
  ].join('\n');
}

async function runAllSuite(rest) {
  const json = rest.indexOf('--json') !== -1;
  if (rest.length > 0 && !(rest.length === 1 && json)) {
    throw new TypeError('Unknown argument for "all": ' + rest.join(' '));
  }

  const threadpool = await threadpoolBench.runThreadpoolInSubprocess({
    poolSize: 4,
    tasks: 5,
    iterations: 60000
  });
  const network = await networkIoBench.runNetworkIoInSubprocess({
    poolSize: 1,
    concurrency: 6,
    latencyMs: 25
  });
  const multitask = await multitaskScheduler.runMultitaskInSubprocess({
    poolSize: 4,
    hashCount: 4,
    iterations: 60000,
    httpLatencyMs: 15
  });

  if (json) {
    const bundle = { threadpool: threadpool, network: network, multitask: multitask };
    process.stdout.write(JSON.stringify(bundle) + '\n');
    return bundle;
  }

  process.stdout.write(
    [
      threadpoolBench.formatReport(threadpool),
      '',
      networkIoBench.formatReport(network),
      '',
      multitaskScheduler.formatReport(multitask)
    ].join('\n') + '\n'
  );
  return { threadpool: threadpool, network: network, multitask: multitask };
}

async function runCli(argv) {
  const command = argv[0];
  const rest = argv.slice(1);

  if (!command || command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(usageText() + '\n');
    return null;
  }
  if (command === 'threadpool') {
    return threadpoolBench.runCli(rest);
  }
  if (command === 'network') {
    return networkIoBench.runCli(rest);
  }
  if (command === 'multitask') {
    return multitaskScheduler.runCli(rest);
  }
  if (command === 'single' || command === 'server:single') {
    return serverSingle.runCli(rest);
  }
  if (command === 'cluster' || command === 'server:cluster') {
    return serverCluster.runCli(rest);
  }
  if (command === 'all') {
    return runAllSuite(rest);
  }

  throw new TypeError('Unknown command: ' + command + '\n\n' + usageText());
}

if (require.main === module) {
  runCli(process.argv.slice(2)).catch(function (err) {
    process.stderr.write(err.message + '\n');
    process.exit(1);
  });
}

module.exports = {
  runThreadpoolBench: threadpoolBench.runThreadpoolBench,
  runThreadpoolInSubprocess: threadpoolBench.runThreadpoolInSubprocess,
  runNetworkIoBench: networkIoBench.runNetworkIoBench,
  runNetworkIoInSubprocess: networkIoBench.runNetworkIoInSubprocess,
  runMultitaskExperiment: multitaskScheduler.runMultitaskExperiment,
  runMultitaskInSubprocess: multitaskScheduler.runMultitaskInSubprocess,
  createSingleApp: serverSingle.createSingleApp,
  startSingleServer: serverSingle.startSingleServer,
  startClusterMaster: serverCluster.startClusterMaster,
  runCli: runCli
};
