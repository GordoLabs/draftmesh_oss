// #1642 test fixture: a block-table worker that loads, starts the first parse
// it is handed (marking it started where the pool looks) and never finishes
// it — the thread blocks, as a parse that overruns does.
import { parentPort, workerData } from "node:worker_threads";
const shared = workerData?.shared;
parentPort.on("message", ({ id }) => {
  if (shared instanceof Int32Array) Atomics.store(shared, 0, id);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
});
parentPort.postMessage({ ready: true });
