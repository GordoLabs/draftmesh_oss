// #1642: the anchored-block parse runs on a worker thread the host starts as
// `new URL("./block-table-worker.mjs", import.meta.url)`. In source that file
// sits beside block-table-pool.ts; in the image it must sit beside the host
// BUNDLE, the same trap as the PDF fonts (#626). build-cloud.mjs therefore
// bundles BLOCK_TABLE_WORKER as its own entry into the artifact.
//
// These tests bundle the read path with the build's OWN esbuild options and
// the worker with the build's OWN entry spec, place them side by side the way
// dist/cloud has them, and run a probe under plain node: the cold read of a
// stamped document parses on the worker (zero main-thread parses), answers
// what the synchronous path answers, and the process then exits on its own —
// the idle worker is unref'd and never holds a host open. The control without
// the worker file proves the fallback: the read still answers, by the
// synchronous parse, and the failed start is counted.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as esbuild from "esbuild";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BLOCK_TABLE_WORKER_FILE } from "@draftmesh/engine/docs/block-table-pool";
import { BLOCK_TABLE_WORKER, PACKAGE_EXTERNALS, NODE_BUNDLE_OPTIONS, findInlinedExternals, findUnsafePackageLoad } from "../bundle-options.mjs";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(packageRoot, "..", "..");
const BUNDLE = "read-bundle.mjs";
const ENTRY = [
  'export { buildReadResult } from "@draftmesh/engine/docs/read-result";',
  'export { anchoredBlockHash, anchoredBlockParses, resetAnchoredBlockCache, warmAnchoredBlocks } from "@draftmesh/engine/docs/anchored-block";',
  'export { blockTableWorkerStats, setBlockTableWorkerEnabled } from "@draftmesh/engine/docs/block-table-pool";',
  'export { getCount } from "@draftmesh/platform/obs/metrics";',
  "",
].join("\n");

const PROBE = [
  `import * as m from "./${BUNDLE}";`,
  `const parts = ["# Probe 🎉", ""];`,
  `for (let i = 0; i < 400; i += 1) parts.push("## " + i, "", "Clause " + i + " applies here.", "", "| a | b |", "| - | - |", "| " + i + " | x |", "");`,
  `const base = parts.join("\\n");`,
  `const quote = "Clause 7 applies here.";`,
  `const older = base.replace(quote, quote + " (old)");`,
  `const blockHash = m.anchoredBlockHash(older, { anchor: quote, spliceByteOffset: older.indexOf(quote) + quote.length });`,
  `const envelope = "<!-" + "- @draftmesh" + JSON.stringify({ type: "comment", id: "c-1", author: "E", anchor: quote, status: "open", payload: { text: "n", blockHash } }) + " -" + "->";`,
  `const at = base.indexOf("\\n", base.indexOf(quote)) + 1;`,
  `const doc = base.slice(0, at) + envelope + "\\n" + base.slice(at);`,
  `m.setBlockTableWorkerEnabled(true);`,
  `m.resetAnchoredBlockCache();`,
  `const before = m.anchoredBlockParses();`,
  `await m.warmAnchoredBlocks("probe.md", doc);`,
  `const read = m.buildReadResult("probe.md", doc, "v1");`,
  `const stats = m.blockTableWorkerStats();`,
  `process.stdout.write(JSON.stringify({`,
  `  mainThreadParses: m.anchoredBlockParses() - before,`,
  `  workerParsed: stats.parsed,`,
  `  startFailed: m.getCount("docs.anchored_block.worker_start_failed"),`,
  `  contextChanged: read.markers[0]?.contextChanged === true,`,
  `}));`,
  // No stop, no exit: the process must end by itself, the idle worker unref'd.
  ``,
].join("\n");

let scratch: string;
let bundle: string;
let worker: string;

beforeAll(async () => {
  scratch = await fs.mkdtemp(join(os.tmpdir(), "draftmesh-bundled-block-worker-"));
  bundle = join(scratch, BUNDLE);
  worker = join(scratch, BLOCK_TABLE_WORKER.name);
  const host = await esbuild.build({
    ...NODE_BUNDLE_OPTIONS,
    stdin: { contents: ENTRY, resolveDir: packageRoot, loader: "ts", sourcefile: "entry.ts" },
    outfile: bundle,
    external: PACKAGE_EXTERNALS,
    metafile: true,
  });
  expect(host.warnings).toEqual([]);
  expect(findInlinedExternals(host.metafile, PACKAGE_EXTERNALS)).toEqual([]);
  // Exactly build-cloud.mjs's worker entry, with its options.
  const built = await esbuild.build({
    ...NODE_BUNDLE_OPTIONS,
    entryPoints: [join(repoRoot, BLOCK_TABLE_WORKER.entry)],
    outfile: worker,
    external: [...PACKAGE_EXTERNALS, "pg"],
    metafile: true,
  });
  expect(built.warnings).toEqual([]);
}, 120_000);

afterAll(async () => {
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function runProbe(dir: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const probe = join(dir, "probe.mjs");
  await fs.writeFile(probe, PROBE);
  return new Promise((resolve) => {
    // The timeout is the unref proof: a worker that held the process open
    // would hang the probe until it is killed here.
    execFile(process.execPath, [probe], { cwd: dir, timeout: 30_000 }, (err, stdout, stderr) => {
      resolve({ code: err === null ? 0 : 1, stdout, stderr });
    });
  });
}

describe("the bundled block-table worker (#1642)", () => {
  it("is a self-contained bundle with no package-relative load, named as the host resolves it", async () => {
    expect(BLOCK_TABLE_WORKER.name).toBe(BLOCK_TABLE_WORKER_FILE);
    const text = await fs.readFile(worker, "utf8");
    expect(findUnsafePackageLoad(text)).toBeNull();
    // The parser is inside the worker bundle, not left to a node_modules the image lacks.
    expect(text).not.toMatch(/from\s+["']mdast-util-from-markdown["']/u);
    expect(await fs.readFile(bundle, "utf8")).toContain(BLOCK_TABLE_WORKER.name);
  });

  it("parses a cold read off the main thread beside the bundle, and the process exits by itself", async () => {
    const run = await runProbe(scratch);
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ mainThreadParses: 0, workerParsed: 1, startFailed: 0, contextChanged: true });
  }, 60_000);

  it("falls back to the synchronous parse, counted, when the worker file is missing", async () => {
    const bare = join(scratch, "no-worker");
    await fs.mkdir(bare, { recursive: true });
    await fs.copyFile(bundle, join(bare, BUNDLE));
    const run = await runProbe(bare);
    expect(run.code, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ mainThreadParses: 1, workerParsed: 0, startFailed: 1, contextChanged: true });
  }, 60_000);
});
