# Node-Multi_Thread-Behaviour

Various scripts to investigate the behaviour of various multi-threaded aspects of Node.js. Some run as standalone CLI programs, others as Express servers, either standalone or clustered. Examples include: effect of PBKDF2 on the size of the libuv worker thread pool; number of concurrent HTTP requests that can be made over loopback, given a single entry in the pool; competition for slots in the pool by other functions, such as fs.readFile; isolation of clusters.

## Quick Start

```bash
npm install
npm test
node src/cli.js all
```

## Scripts

| Script | Command |
| --- | --- |
| `npm start` | `node src/cli.js` |
| `npm run bench:threadpool` | `node src/cli.js threadpool` |
| `npm run bench:network` | `node src/cli.js network` |
| `npm run bench:multitask` | `node src/cli.js multitask` |
| `npm run server:single` | `node src/serverSingle.js` |
| `npm run server:cluster` | `node src/serverCluster.js` |
| `npm test` | `node test/concurrency.test.js` |

## License

MIT
