# Node-Multi_Thread-Behaviour

These demonstrate various tasks which will all be run on the one V8 event loop; others that will contend to use one or more threads from the fixed-size (`UV_THREADPOOL_SIZE`, default 4) pool of threads available to libuv; and others again that avoid using any of these, being handled by `epoll` or equivalent.

```text
                         ╔═══════════════════════════════╗
                         ║   Node.js V8 Event Loop       ║
                         ║   (Single JS Main Thread)     ║
                         ╚═══════════════╤═══════════════╝
                                         │
            ┌────────────────────────────┼────────────────────────────┐
            ▼                            ▼                            ▼
┌───────────────────────┐   ┌─────────────────────────┐   ┌───────────────────────┐
│ libuv Thread Pool     │   │ OS Kernel Async I/O     │   │ cluster.fork()        │
│ UV_THREADPOOL_SIZE=4  │   │ epoll (Linux) / kqueue  │   │ serverCluster.js      │
└───────────┬───────────┘   └────────────┬────────────┘   └───────────┬───────────┘
            │                            │                            │
            ▼                            ▼                            ▼
  crypto.pbkdf2 &             http/https socket             Master -> N Workers
  fs.readFile compete         multiplexing bypasses         (isolated Event Loop
  for 4 worker slots          libuv pool (6+ parallel)      + separate pool each)
```

## Observed timings across the four scenarios

With 5 calls to `crypto.pbkdf2`, 4 complete at about the same time, and the 5th takes roughly twice as long. With 6 loopback `http` requests, all complete at about the same time regardless of `UV_THREADPOOL_SIZE` (even 1). If some `fs.readFile` calls are added to the PBKDF2 calls, some of the reads complete before any PBKDF2s, during the interval between the `stat` and `read` callbacks. `serverSingle.js` and `serverCluster.js` illustrate the separate event loops and thread pools for each process in a cluster.

All the command-line tests can be run, or just individual tests of expected concurrency:

```bash
npm install
npm test
node src/cli.js all
```

Individual benchmarks also run via `npm run bench:threadpool`, `npm run bench:network`, `npm run bench:multitask`, `npm run server:single`, and `npm run server:cluster`.
