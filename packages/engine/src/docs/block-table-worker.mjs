// ---------------------------------------------------------------------------
// The anchored-block parse, off the event loop (#1642, #952).
//
// One worker per process (block-table-pool.ts starts it lazily). A request is
// `{ id, kind, text, shift }`. `kind: "blocks"` answers `{ id, table }`, the
// anchored-block table with its buffer TRANSFERRED; `kind: "outline"` answers
// `{ id, outline: { nodes, types } }`, the flat, text-free outline marker
// placement reads, its buffer transferred too (nothing to walk on receipt); a failure
// answers `{ id, error }`. The text is a local of the handler and is dropped
// when it returns: the worker keeps no document text between parses, and
// neither answer carries any. Each answer also carries `heapMb`, this
// isolate's committed heap after the parse, and `parseMs`, its own time on it.
//
// Loaded as this .mjs from source, or as a copy bundled beside the host,
// which is why it is plain JavaScript and imports nothing but
// block-table-parse.mjs.
// ---------------------------------------------------------------------------

import { parentPort, workerData } from "node:worker_threads";
import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { parseBlockTable, parseRenderedOutline } from "./block-table-parse.mjs";

/** This isolate's committed heap, MB: the pool recycles a worker left holding much. */
const heapMb = () => Math.round(getHeapStatistics().total_heap_size / 1048576);

/**
 * A full collection, run between jobs once the heap passes `gcAboveMb`. When
 * NODE_OPTIONS carries --max-old-space-size it overrides this worker's
 * resourceLimits, and V8 then lets a run of parses pile garbage past the
 * pool's heap backstop (block-table-pool.ts `maxWorkerHeapMb`), which would
 * terminate a worker holding nothing live. Collecting after each heavy job
 * keeps the heap the backstop sees to the job in hand; it runs after the
 * answer is posted, so it costs the next job's wait, never this one's. The flag is set only
 * long enough to take `gc` from a fresh context, then cleared again.
 */
setFlagsFromString("--expose-gc");
const collect = /** @type {() => void} */ (runInNewContext("gc"));
setFlagsFromString("--no-expose-gc");
const gcAboveMb = typeof workerData?.gcAboveMb === "number" ? workerData.gcAboveMb : 64;
const collectIfHeavy = () => {
  if (getHeapStatistics().used_heap_size / 1048576 > gcAboveMb) collect();
};

if (parentPort === null) throw new Error("block-table-worker.mjs runs only as a worker_thread");
const port = parentPort;
/**
 * Shared with the pool (block-table-pool.ts): `[0]` is the id being parsed
 * now (0 when none); a slot holding a job's own id means the pool has given
 * up on it, and it is skipped rather than parsed.
 */
const shared = workerData?.shared instanceof Int32Array ? workerData.shared : new Int32Array(1);

port.on("message", (/** @type {{ id: number, slot: number, kind: "blocks" | "outline", text: string, shift: number }} */ request) => {
  const { id, slot } = request;
  // Mark it started BEFORE looking for a cancel: the pool cancels, then
  // looks for a start, so one of the two always sees the other.
  Atomics.store(shared, 0, id);
  if (slot < shared.length && Atomics.load(shared, slot) === id) {
    Atomics.store(shared, 0, 0);
    port.postMessage({ id, skipped: true });
    return;
  }
  const started = performance.now();
  const parseMs = () => Math.round(performance.now() - started);
  try {
    if (request.kind === "outline") {
      const outline = parseRenderedOutline(request.text, request.shift);
      Atomics.store(shared, 0, 0);
      port.postMessage({ id, outline, heapMb: heapMb(), parseMs: parseMs() }, [outline.nodes.buffer]);
      collectIfHeavy();
      return;
    }
    const table = parseBlockTable(request.text, request.shift);
    Atomics.store(shared, 0, 0);
    port.postMessage({ id, table, heapMb: heapMb(), parseMs: parseMs() }, [table.buffer]);
    collectIfHeavy();
  } catch (err) {
    Atomics.store(shared, 0, 0);
    collectIfHeavy();
    port.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
});

// Loaded, parser and all: a worker that dies before this line never started
// (a missing or broken file), which the pool backs off from rather than
// respawning per request.
port.postMessage({ ready: true });
