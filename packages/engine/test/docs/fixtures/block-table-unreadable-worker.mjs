// #1642 test fixture: a block-table worker whose answer the main thread
// cannot deserialize — structured clone runs out of stack on a nesting the
// worker's own (larger) stack could still serialize, which is what a nested
// outline of a deeply nested document did. The deepest nesting this worker
// can send is sent.
import { parentPort } from "node:worker_threads";
parentPort.on("message", ({ id }) => {
  for (const depth of [12000, 9000, 7000, 5000, 4000, 3000]) {
    let deep = {};
    for (let i = 0; i < depth; i += 1) deep = { children: [deep] };
    try {
      parentPort.postMessage({ id, outline: deep });
      return;
    } catch {
      // too deep for this side too: try shallower
    }
  }
});
parentPort.postMessage({ ready: true });
