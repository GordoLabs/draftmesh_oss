// Issue #1501: GET /v1/workspaces/{ws}/export?format=zip is bounded. Asked for
// a 526-document workspace with images it once read the whole tree, built the
// whole zip, checked the ceiling on the finished bytes, and could be stopped
// by neither its deadline nor its caller hanging up — and the dev host went
// down for 23 minutes. A stub store stands in for the version store so each
// bound is about the route: what it reads, when, and when it stops.

import * as http from "node:http";
import * as net from "node:net";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { unzipSync, zipSync } from "fflate";
import { createDaemonRequestListener } from "../../apps/daemon/src/http.js";
import type { Authorize } from "../../apps/daemon/src/auth/authorize.js";
import type { DaemonDeps } from "../../apps/daemon/src/types.js";
import type { DocResult, DocStore, ImportFilesInput, ImportFilesResult, WorkspaceSnapshotFile } from "@draftmesh/engine/docs/doc-store";
import { installRequestTimeoutExemption } from "../../apps/daemon/src/host/request-timeout-exemption.js";
import { createNoopDiagnosticLog } from "@draftmesh/platform/obs/diagnostic-log";
import { createInMemoryWorkspaceFactsStore } from "../../apps/daemon/src/workspaces/facts-store.js";
import { ZIP_EXPORT_STREAM_LIMITS, createExportLimiter, type ExportLimiter } from "../../apps/daemon/src/docs/export-limiter.js";
import { IMPORT_UPLOAD_LIMITS, sweepStaleImportSpools } from "../../apps/daemon/src/docs/import-spool.js";

const WS = "01WSEXPORTBOUNDSAAAAAAAAAA";
const MANIFEST_PATH = ".draftmesh/export.json";

const alwaysAuthorize: Authorize = async (_input, handler) => ({ status: "ok", result: await handler() });

interface StubTree {
  files: WorkspaceSnapshotFile[];
  /** The content `read` serves for a path. */
  content: (path: string) => string | Uint8Array;
  readDelayMs?: number;
  listDelayMs?: number;
}

/** A store with the export seam only, counting what the route asks of it. */
function stubStore(tree: StubTree) {
  const calls = { list: 0, read: 0 };
  const store = {
    exportSnapshot: async () => {
      calls.list += 1;
      if (tree.listDelayMs !== undefined) await new Promise((r) => setTimeout(r, tree.listDelayMs));
      return {
        ok: true as const,
        value: {
          versionId: "v-export-1",
          files: tree.files,
          read: async (path: string) => {
            calls.read += 1;
            if (tree.readDelayMs !== undefined) await new Promise((r) => setTimeout(r, tree.readDelayMs));
            return tree.content(path);
          },
        },
      };
    },
  } as unknown as DocStore;
  return { store, calls };
}

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function listen(
  store: DocStore,
  opts: {
    maxImportBytes?: number;
    exportLimiter?: ExportLimiter;
    zipExportLimiter?: ExportLimiter;
    zipExportStreamLimits?: DaemonDeps["zipExportStreamLimits"];
    exportRenderer?: DaemonDeps["exportRenderer"];
    importSpoolDir?: string;
    importUploadLimits?: DaemonDeps["importUploadLimits"];
    importSpoolFreeBytes?: DaemonDeps["importSpoolFreeBytes"];
    importRefusalDrain?: DaemonDeps["importRefusalDrain"];
    authorize?: Authorize;
    resolve?: DaemonDeps["docStores"]["resolve"];
    /** The host's whole-request timeout, checked every 50 ms (#1049, #1506). */
    requestTimeoutMs?: number;
  } = {}
): Promise<{ url: string; port: number }> {
  const deps: DaemonDeps = {
    authorize: opts.authorize ?? alwaysAuthorize,
    docStores: {
      resolve:
        opts.resolve ??
        (async (workspaceId) =>
          workspaceId === WS ? { ok: true, value: store } : { ok: false, error: { code: "not_found" } }),
    },
    workspaceDirectory: async () => ({ ok: true, value: [] }),
    createWorkspace: async () => ({ ok: false, error: { code: "feature_unavailable" } }),
    maxDocumentBytes: 1024 * 1024,
    sessionAudit: { record: async () => {}, recordConflictResolved: async () => {}, recordSuggestionDecision: async () => {} },
    workspaceFacts: createInMemoryWorkspaceFactsStore(),
    diagnostics: createNoopDiagnosticLog(),
    requestPrincipal: () => ({ principalId: "stub", displayName: "Stub User", email: null, principalKind: "user" as const }),
    ...(opts.maxImportBytes !== undefined ? { maxImportBytes: opts.maxImportBytes } : {}),
    ...(opts.exportLimiter !== undefined ? { exportLimiter: opts.exportLimiter } : {}),
    ...(opts.zipExportLimiter !== undefined ? { zipExportLimiter: opts.zipExportLimiter } : {}),
    ...(opts.zipExportStreamLimits !== undefined ? { zipExportStreamLimits: opts.zipExportStreamLimits } : {}),
    ...(opts.exportRenderer !== undefined ? { exportRenderer: opts.exportRenderer } : {}),
    ...(opts.importSpoolDir !== undefined ? { importSpoolDir: opts.importSpoolDir } : {}),
    ...(opts.importUploadLimits !== undefined ? { importUploadLimits: opts.importUploadLimits } : {}),
    ...(opts.importSpoolFreeBytes !== undefined ? { importSpoolFreeBytes: opts.importSpoolFreeBytes } : {}),
    ...(opts.importRefusalDrain !== undefined ? { importRefusalDrain: opts.importRefusalDrain } : {}),
  };
  const server =
    opts.requestTimeoutMs === undefined
      ? http.createServer(createDaemonRequestListener(deps))
      : http.createServer(
          { requestTimeout: opts.requestTimeoutMs, connectionsCheckingInterval: 50 },
          createDaemonRequestListener(deps)
        );
  // What host.ts installs on the real server.
  installRequestTimeoutExemption(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1/workspaces/${WS}/export?format=zip`, port };
}

const pathOf = (i: number) => `docs/${String(i).padStart(5, "0")}.md`;
function listing(n: number, bytes: number | null): WorkspaceSnapshotFile[] {
  return Array.from({ length: n }, (_, i) => ({ path: pathOf(i), bytes }));
}
/** Bytes that do not deflate, so the response is as large as the tree. */
function noise(bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i++) out[i] = (Math.random() * 256) | 0;
  return out;
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe("export?format=zip refuses before it reads (#1501)", () => {
  it("413s a tree whose recorded sizes pass the ceiling, with zero content reads", async () => {
    // 100 x 1 KiB against a 64 KiB ceiling.
    const { store, calls } = stubStore({ files: listing(100, 1024), content: () => "x".repeat(1024) });
    const { url } = await listen(store, { maxImportBytes: 64 * 1024 });
    const res = await fetch(url);
    expect(res.status).toBe(413);
    expect(res.headers.get("content-type")).toContain("application/json");
    const body = (await res.json()) as { code: string; detail?: string };
    expect(body.code).toBe("payload_too_large");
    // D17 (#1506): the refusal names the workspace's size and what one zip holds.
    expect(body.detail).toMatch(/^This workspace is about \d+(\.\d)? KiB as a zip; one export zip holds at most 64 KiB\.$/u);
    expect(calls.list).toBe(1);
    expect(calls.read).toBe(0);
  });

  it("counts the zip's own overhead: a tree that only just fits its files does not fit its archive", async () => {
    const files = listing(60, 1024); // 61,440 bytes of files under a 64 KiB ceiling
    const { store, calls } = stubStore({ files, content: () => noise(1024) });
    const { url } = await listen(store, { maxImportBytes: 64 * 1024 });
    const res = await fetch(url);
    // 60 entries cost ~20 KiB of headers and manifest rows on top.
    expect(res.status).toBe(413);
    await res.arrayBuffer();
    expect(calls.read).toBe(0);
  });

  it("413s a tree of more entries than an import admits, with zero content reads", async () => {
    const { store, calls } = stubStore({ files: listing(50_000, 1), content: () => "x" });
    const { url } = await listen(store);
    const res = await fetch(url);
    expect(res.status).toBe(413);
    const body = (await res.json()) as { code: string; detail?: string };
    expect(body.detail).toBe("This workspace has 50,000 files; one export zip holds at most 49,999.");
    expect(calls.read).toBe(0);
  });

  it("streams a tree that fits: counts in the headers, no Content-Length, every file read once", async () => {
    const files = [...listing(40, 600), { path: "../escape.md", bytes: 5 }];
    const { store, calls } = stubStore({ files, content: (path) => `# ${path}\n`.padEnd(600, ".") });
    const { url } = await listen(store, { maxImportBytes: 64 * 1024 });
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-length")).toBeNull();
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-dm-export-version")).toBe("v-export-1");
    expect(res.headers.get("x-dm-export-files")).toBe("40");
    expect(res.headers.get("x-dm-export-omitted")).toBe("1");
    expect(res.headers.get("x-request-id")).toMatch(/^[0-9A-Z]{26}$/u);
    const entries = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Object.keys(entries)).toEqual([...files.slice(0, 40).map((f) => f.path), MANIFEST_PATH]);
    expect(Buffer.from(entries[pathOf(7)]!).toString("utf8")).toBe(`# ${pathOf(7)}\n`.padEnd(600, "."));
    const manifest = JSON.parse(Buffer.from(entries[MANIFEST_PATH]!).toString("utf8")) as { files: unknown[]; versionId: string };
    expect(manifest.files).toHaveLength(40);
    expect(manifest.versionId).toBe("v-export-1");
    expect(calls.read).toBe(40);
  });

  it("a store that cannot size its files is stopped at the ceiling mid-stream, never ended cleanly", async () => {
    const { store, calls } = stubStore({ files: listing(200, null), content: () => noise(1024) });
    const { url } = await listen(store, { maxImportBytes: 16 * 1024 });
    const res = await fetch(url);
    expect(res.status).toBe(200);
    await expect(res.arrayBuffer()).rejects.toThrow();
    // Sixteen files fit; the seventeenth crosses the ceiling; nothing is read past it.
    expect(calls.read).toBe(17);
  });
});

describe("export?format=zip stops when nobody is waiting (#1501)", () => {
  /** GET `url`, hang up on the first body bytes, resolve once the socket is closed. */
  function hangUpAfterFirstBytes(url: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const req = http.get(url, (res) => {
        res.once("data", () => req.destroy());
        res.on("error", () => {});
      });
      req.on("error", () => {});
      req.on("close", () => resolve());
      req.setTimeout(10_000, () => reject(new Error("no response")));
    });
  }

  it("a client that disconnects mid-download stops the reads and frees the slot", async () => {
    // 1,000 files at 2 ms a read: half a second of work if nobody stops it.
    const { store, calls } = stubStore({ files: listing(1000, 4096), content: () => noise(4096), readDelayMs: 2 });
    const limiter = createExportLimiter({ timeoutMs: 30_000 });
    const { url } = await listen(store, { zipExportLimiter: limiter });
    await hangUpAfterFirstBytes(url);
    await vi.waitFor(() => expect(limiter.stats().active).toBe(0), { timeout: 2000 });
    const atStop = calls.read;
    expect(atStop).toBeGreaterThan(0);
    expect(atStop).toBeLessThan(500);
    await sleep(100);
    expect(calls.read).toBe(atStop);
  });

  it("a request abandoned while it waits for the slot reads nothing when its turn comes", async () => {
    const { store, calls } = stubStore({ files: listing(120, 512), content: () => "y".repeat(512), readDelayMs: 10 });
    const limiter = createExportLimiter({ timeoutMs: 30_000 });
    const { url } = await listen(store, { zipExportLimiter: limiter });
    const first = fetch(url);
    await vi.waitFor(() => expect(limiter.stats().active).toBe(1), { interval: 5 });
    // The second waits behind the first, and its caller gives up.
    await new Promise<void>((resolve) => {
      const req = http.get(url);
      req.on("error", () => {});
      req.on("close", () => resolve());
      void vi.waitFor(() => expect(limiter.stats().queued).toBe(1), { interval: 5 }).then(() => req.destroy());
    });
    const res = await first;
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    await vi.waitFor(() => expect(limiter.stats()).toMatchObject({ active: 0, queued: 0 }), { timeout: 2000 });
    expect(calls.list).toBe(1);
    expect(calls.read).toBe(120);
  });

  it("the deadline passing before the stream starts is a 429 with zero content reads", async () => {
    const { store, calls } = stubStore({ files: listing(10, 100), content: () => "z".repeat(100), listDelayMs: 200 });
    const limiter = createExportLimiter({ timeoutMs: 40 });
    const { url } = await listen(store, { zipExportLimiter: limiter });
    const res = await fetch(url);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    await res.arrayBuffer();
    await vi.waitFor(() => expect(limiter.stats().active).toBe(0), { timeout: 2000 });
    expect(calls.read).toBe(0);
  });
});

describe("export?format=zip: the deadline ends at the first byte; the stream is bounded by progress (#1501)", () => {
  it("a slow store that keeps moving streams past the admission deadline and the stall window", async () => {
    // 200 files at 10 ms a read, four at a time: ~500 ms, against a 100 ms
    // deadline and a 100 ms stall window. No single gap comes near either.
    const { store, calls } = stubStore({ files: listing(200, 256), content: () => "s".repeat(256), readDelayMs: 10 });
    const limiter = createExportLimiter({ timeoutMs: 100 });
    const { url } = await listen(store, { zipExportLimiter: limiter, zipExportStreamLimits: { stallMs: 100 } });
    const t0 = Date.now();
    const res = await fetch(url);
    expect(res.status).toBe(200);
    const entries = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(Date.now() - t0).toBeGreaterThan(300);
    expect(Object.keys(entries)).toHaveLength(201);
    expect(calls.read).toBe(200);
    await vi.waitFor(() => expect(limiter.stats().active).toBe(0), { timeout: 2000 });
  });

  it("a slow client that keeps reading is not cut off", async () => {
    // The server sees progress only when the kernel takes a slice, and on
    // loopback the kernel holds about 2 MiB for a client that has not read it
    // yet (autotuned; measured here). At the client's pace that backlog is
    // time the server cannot see: the old 3 MiB read at ~1.3 MB/s against a
    // 300 ms window hid ~1.5 s and was cut 3 times in 4 on this machine (the
    // base commit's test file did the same against this source; the export
    // stream code is unchanged since). So the client reads at a fixed byte rate fast
    // enough that even 4 MiB of backlog drains in a third of the window, and
    // the transfer is long enough to outlast the window twice over.
    const STALL_MS = 750;
    const READ_BYTES_PER_MS = 16 * 1024; // 16 MiB/s: 4 MiB of backlog is 250 ms
    const blob = noise(1024 * 1024);
    const { store } = stubStore({ files: listing(32, blob.byteLength), content: () => blob });
    const limiter = createExportLimiter({ timeoutMs: 100 });
    const { url } = await listen(store, { zipExportLimiter: limiter, zipExportStreamLimits: { stallMs: STALL_MS } });
    const t0 = Date.now();
    const body = await new Promise<Buffer>((resolve, reject) => {
      http
        .get(url, (res) => {
          const parts: Buffer[] = [];
          res.on("data", (part: Buffer) => {
            parts.push(part);
            res.pause();
            setTimeout(() => res.resume(), Math.ceil(part.byteLength / READ_BYTES_PER_MS));
          });
          res.on("end", () => resolve(Buffer.concat(parts)));
          res.on("error", reject);
          res.on("aborted", () => reject(new Error("cut off")));
        })
        .on("error", reject);
    });
    // 32 MiB at no more than 16 MiB/s: at least 2 s, over twice the window.
    expect(Date.now() - t0).toBeGreaterThan(2 * STALL_MS);
    expect(Object.keys(unzipSync(new Uint8Array(body)))).toHaveLength(33);
  }, 20_000);

  it("the absolute cap on a zip stream is the import's hour (#1506)", () => {
    expect(ZIP_EXPORT_STREAM_LIMITS.maxMs).toBe(IMPORT_UPLOAD_LIMITS.maxMs);
    expect(ZIP_EXPORT_STREAM_LIMITS.maxMs).toBe(60 * 60_000);
  });

  it("a client that stops reading is torn down after the stall window and the slot is released", async () => {
    // 48 MiB on the way to a socket nobody reads: the kernel's buffers fill,
    // the socket stops draining, and nothing moves from then on.
    const blob = noise(1024 * 1024);
    const { store, calls } = stubStore({ files: listing(48, blob.byteLength), content: () => blob });
    const limiter = createExportLimiter({ timeoutMs: 30_000 });
    const { url, port } = await listen(store, { zipExportLimiter: limiter, zipExportStreamLimits: { stallMs: 150 } });
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    socket.pause();
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(`GET ${new URL(url).pathname}?format=zip HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
    try {
      await vi.waitFor(() => expect(limiter.stats().active).toBe(1), { interval: 5 });
      await vi.waitFor(() => expect(limiter.stats().active).toBe(0), { timeout: 8000, interval: 20 });
      const atStop = calls.read;
      expect(atStop).toBeGreaterThan(0);
      expect(atStop).toBeLessThan(48);
      await sleep(100);
      expect(calls.read).toBe(atStop);
      expect(limiter.stats()).toMatchObject({ active: 0, queued: 0 });
    } finally {
      socket.destroy();
    }
  }, 15_000);

  it("the absolute cap tears down a stream that is still moving", async () => {
    const { store, calls } = stubStore({ files: listing(1000, 4096), content: () => noise(4096), readDelayMs: 2 });
    const limiter = createExportLimiter({ timeoutMs: 30_000 });
    const { url } = await listen(store, {
      zipExportLimiter: limiter,
      zipExportStreamLimits: { stallMs: 30_000, maxMs: 120 },
    });
    const res = await fetch(url);
    expect(res.status).toBe(200);
    // A broken transfer, never a zip that ends cleanly short.
    await expect(res.arrayBuffer()).rejects.toThrow();
    await vi.waitFor(() => expect(limiter.stats().active).toBe(0), { timeout: 2000 });
    const atStop = calls.read;
    expect(atStop).toBeGreaterThan(0);
    expect(atStop).toBeLessThan(500);
    await sleep(100);
    expect(calls.read).toBe(atStop);
  });

  it("a zip stream in flight does not make a document export answer 429", async () => {
    const { store } = stubStore({ files: listing(400, 256), content: () => "s".repeat(256), readDelayMs: 10 });
    (store as unknown as { read: unknown }).read = async () => ({
      ok: true,
      value: { encoding: "text", content: "# A\n", versionId: "v-doc-1" },
    });
    const zipLimiter = createExportLimiter({ timeoutMs: 30_000 });
    // No queue at all: on a shared limiter the zip in flight would refuse this at once.
    const docLimiter = createExportLimiter({ concurrency: 1, maxQueue: 0 });
    const { url, port } = await listen(store, {
      zipExportLimiter: zipLimiter,
      exportLimiter: docLimiter,
      exportRenderer: async () => ({ bytes: new Uint8Array([1, 2, 3]), contentType: "application/pdf", extension: "pdf" }),
    });
    const zip = fetch(url);
    await vi.waitFor(() => expect(zipLimiter.stats().active).toBe(1), { interval: 5 });
    const doc = await fetch(`http://127.0.0.1:${port}/v1/workspaces/${WS}/docs/a.md?export=pdf`);
    expect(doc.status).toBe(200);
    expect(new Uint8Array(await doc.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    // The zip was still streaming when the document export was answered.
    expect(zipLimiter.stats().active).toBe(1);
    expect(docLimiter.stats().active).toBe(0);
    const res = await zip;
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });
});

// ---------------------------------------------------------------------------
// Issue #1506 (design D13/D15): POST /v1/workspaces/{ws}/import never holds the
// archive. The body is spooled to a private directory under the spool root,
// the archive is read back from it one entry at a time, and the directory is
// gone however the request ends. A stub store stands in for the version store
// and does what the real one does with the listing: reads each file once,
// leaves out a file whose read is null, and writes nothing when a read throws.
// ---------------------------------------------------------------------------

const IMPORT_PATH = `/v1/workspaces/${WS}/import`;
const encoder = new TextEncoder();

const spoolRoots: string[] = [];
afterEach(async () => {
  for (const dir of spoolRoots.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function spoolRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dm-import-spool-test-"));
  spoolRoots.push(dir);
  return dir;
}

/** Every file under the spool root, as `<request dir>/<file>` with its size. */
async function spooled(root: string): Promise<{ name: string; bytes: number }[]> {
  const out: { name: string; bytes: number }[] = [];
  for (const dir of await readdir(root)) {
    for (const file of await readdir(join(root, dir)).catch(() => [] as string[])) {
      const s = await stat(join(root, dir, file)).catch(() => null);
      if (s !== null) out.push({ name: `${dir}/${file}`, bytes: s.size });
    }
  }
  return out;
}

interface ImportCalls {
  imports: number;
  reads: number;
  /** What the spool root held while the store was reading. */
  spoolDuring: { name: string; bytes: number }[] | null;
  received: Map<string, Uint8Array>;
  result: DocResult<ImportFilesResult> | null;
}

/** A store with the import seam only. */
function importStore(opts: { root?: string; gate?: Promise<void>; readDelayMs?: number } = {}) {
  const calls: ImportCalls = { imports: 0, reads: 0, spoolDuring: null, received: new Map(), result: null };
  const store = {
    importFiles: async (input: ImportFilesInput): Promise<DocResult<ImportFilesResult>> => {
      calls.imports += 1;
      if (opts.root !== undefined) calls.spoolDuring = await spooled(opts.root);
      if (opts.gate !== undefined) await opts.gate;
      const imported: string[] = [];
      try {
        for (const file of input.files) {
          const data = await file.read();
          calls.reads += 1;
          if (opts.readDelayMs !== undefined) await sleep(opts.readDelayMs);
          if (data === null) continue;
          expect(data.byteLength).toBe(file.bytes);
          calls.received.set(file.path, data);
          imported.push(file.path);
        }
      } catch {
        calls.result = { ok: false, error: { code: "server_error" } };
        return calls.result;
      }
      calls.result = { ok: true, value: { versionId: "v-import-1", imported, skipped: [] } };
      return calls.result;
    },
  } as unknown as DocStore;
  return { store, calls };
}

function noiseFiles(n: number, bytes: number): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  for (let i = 0; i < n; i++) files[pathOf(i)] = noise(bytes);
  return files;
}

/** Write a raw request on a fresh socket; resolve with everything the server sent before it closed. */
function rawExchange(port: number, head: string, body?: Uint8Array): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const parts: Buffer[] = [];
    socket.on("data", (part: Buffer) => parts.push(part));
    socket.on("error", () => {});
    socket.on("close", () => resolve(Buffer.concat(parts).toString("latin1")));
    socket.setTimeout(10_000, () => {
      socket.destroy();
      reject(new Error("no answer"));
    });
    socket.write(head);
    if (body !== undefined) socket.write(body);
  });
}

function importHead(port: number, contentLength: number): string {
  return (
    `POST ${IMPORT_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/zip\r\n` +
    `Content-Length: ${contentLength}\r\n\r\n`
  );
}

describe("import: the ceiling is enforced before and while the body arrives (#1506 D13/D15)", () => {
  it("a declared length over the ceiling is refused on the header, before any byte is read", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const { port } = await listen(store, {
      maxImportBytes: 64 * 1024,
      importSpoolDir: root,
      importRefusalDrain: { maxMs: 200 },
    });
    // Headers only: the body is never sent, so the answer cannot have read it.
    const answer = await rawExchange(port, importHead(port, 64 * 1024 + 1));
    expect(answer).toMatch(/^HTTP\/1\.1 413 /u);
    expect(answer).toContain("payload_too_large");
    expect(calls.imports).toBe(0);
    expect(await readdir(root)).toEqual([]);
  });

  it("a body one byte over the ceiling is refused, by its length or as it streams, and no spool file remains", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const max = 64 * 1024;
    const { port } = await listen(store, { maxImportBytes: max, importSpoolDir: root });

    // Declared: fetch sends a Content-Length.
    const declared = await fetch(`http://127.0.0.1:${port}${IMPORT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: new Uint8Array(noise(max + 1)),
    }).catch((err: unknown) => err);
    if (declared instanceof Response) {
      expect(declared.status).toBe(413);
      await declared.arrayBuffer().catch(() => {});
    } else {
      expect(declared).toBeInstanceOf(Error);
    }

    // Chunked: no length to refuse up front, so the cap is checked per chunk.
    const streamed = await new Promise<number | "reset">((resolve) => {
      const req = http.request(
        { host: "127.0.0.1", port, method: "POST", path: IMPORT_PATH, headers: { "content-type": "application/zip" } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", () => resolve("reset"));
      for (let at = 0; at < max + 1; at += 8 * 1024) req.write(noise(Math.min(8 * 1024, max + 1 - at)));
      req.end();
    });
    if (streamed !== "reset") expect(streamed).toBe(413);
    expect(calls.imports).toBe(0);
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]), { timeout: 2000 });
  });
});

describe("import: spooled to disk, read one entry at a time (#1506 D13/D14)", () => {
  it("an archive of many files round-trips through one spool file, removed when the request ends", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore({ root });
    // 300 files of 8 KiB that do not deflate: a 2.4 MiB body under a 4 MiB ceiling.
    const files = noiseFiles(300, 8 * 1024);
    const zip = zipSync(files, { level: 0 });
    const { port } = await listen(store, { maxImportBytes: 4 * 1024 * 1024, importSpoolDir: root });
    const res = await fetch(`http://127.0.0.1:${port}${IMPORT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: zip,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { versionId: string; imported: string[]; skipped: unknown[] };
    expect(body.versionId).toBe("v-import-1");
    expect(body.imported).toEqual(Object.keys(files).sort());
    expect(body.skipped).toEqual([]);
    // While the store read, the archive was ONE file on disk, all of it.
    expect(calls.spoolDuring).toHaveLength(1);
    expect(calls.spoolDuring![0]!.name).toMatch(/^dm-import-[^/]+\/archive\.zip$/u);
    expect(calls.spoolDuring![0]!.bytes).toBe(zip.byteLength);
    expect(calls.reads).toBe(300);
    for (const [path, data] of Object.entries(files)) {
      expect(Buffer.from(calls.received.get(path)!).equals(Buffer.from(data))).toBe(true);
    }
    // ...and gone by the time the caller has its answer.
    expect(await readdir(root)).toEqual([]);
  });

  it("an entry whose bytes do not match the directory is reported corrupt, and the rest import", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const files = {
      "a.md": encoder.encode("# A\n"),
      "b.md": encoder.encode("# B is the one that breaks\n"),
      "c.md": encoder.encode("# C\n"),
    };
    const zip = zipSync(files, { level: 0 });
    // Stored, so b.md's text is in the zip verbatim: change one byte of it.
    const at = Buffer.from(zip).indexOf("B is the one");
    expect(at).toBeGreaterThan(0);
    zip[at] = "X".charCodeAt(0);
    const { port } = await listen(store, { importSpoolDir: root });
    const res = await fetch(`http://127.0.0.1:${port}${IMPORT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: zip,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { imported: string[]; skipped: { path: string; reason: string }[] };
    expect(body.imported).toEqual(["a.md", "c.md"]);
    expect(body.skipped).toEqual([{ path: "b.md", reason: "corrupt" }]);
    expect([...calls.received.keys()]).toEqual(["a.md", "c.md"]);
    expect(await readdir(root)).toEqual([]);
  });
});

describe("import: refused before the body is read (#1506 D15)", () => {
  it("a caller the store refuses, or a store that cannot import, is answered before a byte is spooled", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const cases: { resolve: DaemonDeps["docStores"]["resolve"]; status: number }[] = [
      // A read-only grantee: the resolve-as-save refuses it.
      { resolve: async () => ({ ok: false, error: { code: "forbidden" } }), status: 403 },
      // A store without the seam (a path pin): nothing to import into.
      { resolve: async () => ({ ok: true, value: {} as DocStore }), status: 404 },
      // A store that refuses every import (an agent's, a section's) says so
      // up front: its `importFiles` is never called and nothing is spooled.
      { resolve: async () => ({ ok: true, value: { ...store, importRefusal: { code: "forbidden" } } }), status: 403 },
      { resolve: async () => ({ ok: true, value: { ...store, importRefusal: { code: "not_found" } } }), status: 404 },
    ];
    for (const c of cases) {
      const { port } = await listen(store, { importSpoolDir: root, resolve: c.resolve, importRefusalDrain: { maxMs: 200 } });
      // A 1 MiB body is declared, and only its first bytes are ever sent:
      // the socket closes when the drain window passes.
      const answer = await rawExchange(port, importHead(port, 1024 * 1024), new Uint8Array(16));
      expect(answer).toMatch(new RegExp(`^HTTP/1\\.1 ${c.status} `, "u"));
      expect(answer.toLowerCase()).toContain("connection: close");
      expect(answer.toLowerCase()).toMatch(/content-length: \d+/u);
      expect(await readdir(root)).toEqual([]);
    }
    // The authorizer refusing comes first of all.
    const { port } = await listen(store, {
      importSpoolDir: root,
      authorize: async () => ({ status: "forbidden" }),
      importRefusalDrain: { maxMs: 200 },
    });
    const answer = await rawExchange(port, importHead(port, 1024 * 1024), new Uint8Array(16));
    expect(answer).toMatch(/^HTTP\/1\.1 403 /u);
    expect(calls.imports).toBe(0);
    expect(await readdir(root)).toEqual([]);
  });

  it("a second import while one is running answers 429 with Retry-After, and the first still succeeds", async () => {
    const root = await spoolRoot();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { store, calls } = importStore({ gate });
    const { port } = await listen(store, { importSpoolDir: root });
    const url = `http://127.0.0.1:${port}${IMPORT_PATH}`;
    const post = (files: Record<string, Uint8Array>) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/zip" }, body: zipSync(files) });
    const first = post({ "first.md": encoder.encode("# First\n") });
    await vi.waitFor(() => expect(calls.imports).toBe(1), { interval: 5 });
    const second = await post({ "second.md": encoder.encode("# Second\n") });
    expect(second.status).toBe(429);
    expect(Number(second.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(((await second.json()) as { code: string }).code).toBe("rate_limited");
    open();
    const res = await first;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { imported: string[] }).imported).toEqual(["first.md"]);
    expect(calls.imports).toBe(1);
    // The slot is free again.
    const third = await post({ "third.md": encoder.encode("# Third\n") });
    expect(third.status).toBe(200);
    await third.arrayBuffer();
    expect(await readdir(root)).toEqual([]);
  });
});

describe("import: a caller that leaves leaves nothing behind (#1506 D13)", () => {
  it("a client that disconnects mid-upload: the spool file is removed and the slot freed", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const { port } = await listen(store, { importSpoolDir: root });
    const socket = net.connect(port, "127.0.0.1");
    socket.on("error", () => {});
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write(importHead(port, 1024 * 1024));
    socket.write(noise(256 * 1024));
    // The upload has reached the spool...
    await vi.waitFor(async () => expect((await spooled(root)).some((f) => f.bytes > 0)).toBe(true), { interval: 10 });
    socket.destroy();
    // ...and is gone once the caller is.
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]), { timeout: 2000, interval: 10 });
    expect(calls.imports).toBe(0);
    const res = await fetch(`http://127.0.0.1:${port}${IMPORT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: zipSync({ "after.md": encoder.encode("# After\n") }),
    });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
  });

  it("a client that disconnects mid-import stops the reads, and nothing is written", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore({ readDelayMs: 10 });
    const { port } = await listen(store, { importSpoolDir: root });
    const zip = zipSync(noiseFiles(200, 1024), { level: 0 });
    await new Promise<void>((resolve) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: IMPORT_PATH,
        headers: { "content-type": "application/zip", "content-length": zip.byteLength },
      });
      req.on("error", () => {});
      req.on("close", () => resolve());
      req.end(zip);
      void vi.waitFor(() => expect(calls.reads).toBeGreaterThanOrEqual(3), { interval: 5 }).then(() => req.destroy());
    });
    await vi.waitFor(() => expect(calls.result).not.toBeNull(), { timeout: 4000 });
    expect(calls.result!.ok).toBe(false);
    expect(calls.reads).toBeLessThan(200);
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]), { timeout: 2000 });
  });
});

describe("import: a slow upload that keeps moving outlives the request timeout (#1506 D13)", () => {
  /** Send `body` in `pieces`, one every `everyMs`; resolve with the status or "reset". */
  function slowSend(
    port: number,
    target: { method: string; path: string; contentType: string },
    body: Uint8Array,
    pieces: number,
    everyMs: number
  ) {
    return new Promise<number | "reset">((resolve) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          method: target.method,
          path: target.path,
          headers: { "content-type": target.contentType, "content-length": body.byteLength },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", () => resolve("reset"));
      const size = Math.ceil(body.byteLength / pieces);
      let i = 0;
      const tick = setInterval(() => {
        const piece = body.subarray(i * size, (i + 1) * size);
        i += 1;
        if (i >= pieces) {
          clearInterval(tick);
          req.end(piece);
        } else req.write(piece);
      }, everyMs);
    });
  }

  it("an authorized import body taking 3x the request timeout is admitted; any other slow body is cut", async () => {
    const root = await spoolRoot();
    const { store } = importStore();
    const { port } = await listen(store, { importSpoolDir: root, requestTimeoutMs: 300 });
    const zip = zipSync(noiseFiles(10, 1024), { level: 0 });
    // ~900 ms against a 300 ms whole-request timeout, never 100 ms without bytes.
    const imp = { method: "POST", path: IMPORT_PATH, contentType: "application/zip" };
    expect(await slowSend(port, imp, zip, 10, 90)).toBe(200);
    // A document save of the same size at the same pace did not opt out: Node's 408.
    const save = { method: "PUT", path: `/v1/workspaces/${WS}/docs/a.md`, contentType: "application/json" };
    const json = encoder.encode(JSON.stringify({ content: "x".repeat(zip.byteLength) }));
    const other = await slowSend(port, save, json, 10, 90);
    expect(other === 408 || other === "reset").toBe(true);
    expect(await readdir(root)).toEqual([]);
  });

  it("an import upload that stops moving is torn down after its stall window", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const { port } = await listen(store, { importSpoolDir: root, importUploadLimits: { stallMs: 150 } });
    const t0 = Date.now();
    // Declares 1 MiB, sends 16 bytes, then nothing.
    await rawExchange(port, importHead(port, 1024 * 1024), new Uint8Array(16));
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(calls.imports).toBe(0);
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]), { timeout: 2000 });
  });

  it("every other client error still gets Node's own answer", async () => {
    const { store } = importStore();
    const { port } = await listen(store);
    expect(await rawExchange(port, "NOT AN HTTP REQUEST\r\n\r\n")).toMatch(/^HTTP\/1\.1 400 Bad Request\r\nConnection: close/u);
  });
});

// ---------------------------------------------------------------------------
// Issue #1506 round 2. R1: an import refused while its body is still arriving
// reaches the client: the answer goes out whole, the rest of the body is read
// and discarded within a bound, and only then is the socket closed — closing
// on unread bytes reset the connection, and a client 8 MiB into its upload
// saw ECONNRESET instead of its 403. R5: the spool never takes its volume to
// zero. R4: spool directories a killed process left are swept. R7: a refusal
// gives the import slot back before its socket closes.
// ---------------------------------------------------------------------------

/** POST `body` to the import route with http.request; the status and body, or "reset" when no answer arrived. */
function postImport(
  port: number,
  body: Uint8Array,
  opts: { chunked?: boolean } = {}
): Promise<{ status: number; text: string } | "reset"> {
  return new Promise((resolve) => {
    let answered = false;
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path: IMPORT_PATH,
        headers: {
          "content-type": "application/zip",
          ...(opts.chunked === true ? {} : { "content-length": body.byteLength }),
        },
      },
      (res) => {
        answered = true;
        const parts: Buffer[] = [];
        res.on("data", (part: Buffer) => parts.push(part));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") }));
        res.on("error", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString("utf8") }));
      }
    );
    req.on("error", () => {
      if (!answered) resolve("reset");
    });
    const PIECE = 1024 * 1024;
    for (let at = 0; at < body.byteLength; at += PIECE) req.write(body.subarray(at, at + PIECE));
    req.end();
  });
}

describe("import: an early refusal reaches a client that is still uploading (#1506 R1)", () => {
  it("a read-only caller sending 16 MiB gets its 403, over http.request and over fetch", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const { port } = await listen(store, {
      importSpoolDir: root,
      resolve: async () => ({ ok: false, error: { code: "forbidden" } }),
    });
    const body = new Uint8Array(16 * 1024 * 1024);
    const viaRequest = await postImport(port, body);
    expect(viaRequest).not.toBe("reset");
    expect((viaRequest as { status: number }).status).toBe(403);
    const viaFetch = await fetch(`http://127.0.0.1:${port}${IMPORT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body,
    });
    expect(viaFetch.status).toBe(403);
    expect(((await viaFetch.json()) as { code: string }).code).toBe("forbidden");
    expect(calls.imports).toBe(0);
    expect(await readdir(root)).toEqual([]);
  });

  it("a second import sending 16 MiB while one runs gets its 429, not a reset", async () => {
    const root = await spoolRoot();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const { store, calls } = importStore({ gate });
    const { port } = await listen(store, { importSpoolDir: root });
    const first = fetch(`http://127.0.0.1:${port}${IMPORT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: zipSync({ "first.md": encoder.encode("# First\n") }),
    });
    await vi.waitFor(() => expect(calls.imports).toBe(1), { interval: 5 });
    // One 16 MiB write on a raw socket: everything the server sent before it closed.
    const second = await rawExchange(port, importHead(port, 16 * 1024 * 1024), new Uint8Array(16 * 1024 * 1024));
    expect(second).toMatch(/^HTTP\/1\.1 429 /u);
    expect(second).toContain("rate_limited");
    open();
    expect((await first).status).toBe(200);
  });

  it("a body past the drain bound is cut once the answer is out", async () => {
    const root = await spoolRoot();
    const { store } = importStore();
    const { port } = await listen(store, {
      importSpoolDir: root,
      resolve: async () => ({ ok: false, error: { code: "forbidden" } }),
      // A byte bound far below the body, and a time bound far above the test.
      importRefusalDrain: { maxBytes: 1024 * 1024, maxMs: 30_000 },
    });
    const total = 64 * 1024 * 1024;
    const outcome = await new Promise<{ answer: string; wroteAll: boolean; ms: number }>((resolve) => {
      const t0 = Date.now();
      const socket = net.connect(port, "127.0.0.1");
      const parts: Buffer[] = [];
      let wroteAll = false;
      socket.on("data", (part: Buffer) => parts.push(part));
      socket.on("error", () => {});
      socket.on("close", () => resolve({ answer: Buffer.concat(parts).toString("latin1"), wroteAll, ms: Date.now() - t0 }));
      socket.write(importHead(port, total));
      socket.write(new Uint8Array(total), (err) => {
        if (err === undefined || err === null) wroteAll = true;
      });
    });
    expect(outcome.answer).toMatch(/^HTTP\/1\.1 403 /u);
    // Closed by the byte bound, long before the time bound, with the body unsent.
    expect(outcome.wroteAll).toBe(false);
    expect(outcome.ms).toBeLessThan(15_000);
  }, 20_000);

  it("a declared length over the ceiling is answered 413 to a client that sends it anyway", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const { port } = await listen(store, { maxImportBytes: 1024 * 1024, importSpoolDir: root });
    const answer = await postImport(port, new Uint8Array(8 * 1024 * 1024));
    expect(answer).not.toBe("reset");
    expect((answer as { status: number }).status).toBe(413);
    expect(calls.imports).toBe(0);
  });

  it("a wrong content type or method is answered before a bounded drain, never an unbounded one", async () => {
    const { store } = importStore();
    const { port } = await listen(store, { importRefusalDrain: { maxBytes: 64 * 1024, maxMs: 30_000 } });
    for (const head of [
      `POST ${IMPORT_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\nContent-Length: ${16 * 1024 * 1024}\r\n\r\n`,
      `PUT ${IMPORT_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/zip\r\nContent-Length: ${16 * 1024 * 1024}\r\n\r\n`,
    ]) {
      const t0 = Date.now();
      const answer = await rawExchange(port, head, new Uint8Array(16 * 1024 * 1024));
      expect(answer).toMatch(/^HTTP\/1\.1 40[05] /u);
      expect(answer.toLowerCase()).toContain("connection: close");
      expect(Date.now() - t0).toBeLessThan(10_000);
    }
  }, 30_000);
});

describe("import: the spool never fills its volume (#1506 R5)", () => {
  const MiB = 1024 * 1024;

  it("a chunked import needs the headroom plus one re-check interval before a byte is spooled", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const asked: string[] = [];
    const { port } = await listen(store, {
      importSpoolDir: root,
      // Under the 64 MiB floor + one 16 MiB re-check interval.
      importSpoolFreeBytes: async (dir) => {
        asked.push(dir);
        return 64 * MiB + 16 * MiB - 1;
      },
    });
    const answer = await postImport(port, zipSync({ "a.md": encoder.encode("# A\n") }), { chunked: true });
    expect(answer).not.toBe("reset");
    expect((answer as { status: number }).status).toBe(429);
    expect(JSON.parse((answer as { text: string }).text)).toMatchObject({ code: "rate_limited" });
    expect(asked).toEqual([root]);
    expect(calls.imports).toBe(0);
    expect(await readdir(root)).toEqual([]);
    // The same body with its length declared needs room for itself past the headroom only.
    const declared = await postImport(port, zipSync({ "a.md": encoder.encode("# A\n") }));
    expect((declared as { status: number }).status).toBe(200);
  });

  it("a small chunked import is admitted on a volume with less free space than the ceiling", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    const { port } = await listen(store, {
      maxImportBytes: 1024 * MiB,
      importSpoolDir: root,
      importSpoolFreeBytes: async () => 900 * MiB,
    });
    const body = zipSync({ "a.md": encoder.encode("# A\n"), "pad.md": new Uint8Array(10 * 1024).fill(0x61) }, { level: 0 });
    const answer = await postImport(port, body, { chunked: true });
    expect(answer).not.toBe("reset");
    expect((answer as { status: number }).status).toBe(200);
    expect(calls.imports).toBe(1);
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]), { timeout: 2000 });
  });

  it("free space is re-read while spooling, and the upload stops at the headroom floor", async () => {
    const root = await spoolRoot();
    const { store, calls } = importStore();
    let reads = 0;
    const { port } = await listen(store, {
      importSpoolDir: root,
      // Room at admission; then another writer fills the disk to under the 64 MiB floor.
      importSpoolFreeBytes: async () => (++reads === 1 ? 8 * 1024 * MiB : 10 * MiB),
    });
    const answer = await postImport(port, new Uint8Array(40 * MiB), { chunked: true });
    expect(answer).not.toBe("reset");
    expect((answer as { status: number }).status).toBe(429);
    // Admission, then the check after the first 16 MiB spooled.
    expect(reads).toBe(2);
    expect(calls.imports).toBe(0);
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]), { timeout: 2000 });
  }, 20_000);
});

describe("import: spool directories a killed process left are swept (#1506 R4)", () => {
  it("removes only spool-named directories older than the bound, by the newer of the directory and its archive", async () => {
    const root = await spoolRoot();
    const HOUR = 60 * 60_000;
    const now = Date.parse("2026-11-11T12:00:00Z");
    const at = (msAgo: number) => new Date(now - msAgo);
    const make = async (name: string, dirAgo: number, archiveAgo: number | null) => {
      await mkdir(join(root, name));
      if (archiveAgo !== null) {
        await writeFile(join(root, name, "archive.zip"), "x");
        await utimes(join(root, name, "archive.zip"), at(archiveAgo), at(archiveAgo));
      }
      await utimes(join(root, name), at(dirAgo), at(dirAgo));
    };
    await make("dm-import-Old123", 3 * HOUR, 3 * HOUR); // stale: swept
    await make("dm-import-Empty1", 3 * HOUR, null); // stale and empty: swept
    await make("dm-import-Live12", 3 * HOUR, 10 * 60_000); // old directory, archive still being written: kept
    await make("dm-import-Young1", 30 * 60_000, 30 * 60_000); // young: kept
    await make("dm-import-spool-test-Abc123", 3 * HOUR, 3 * HOUR); // not a spool name: kept
    await make("other", 3 * HOUR, null); // not ours: kept
    await writeFile(join(root, "dm-import-File12"), "x"); // a file, not a spool directory: kept
    await utimes(join(root, "dm-import-File12"), at(3 * HOUR), at(3 * HOUR));

    const removed = await sweepStaleImportSpools(root, { olderThanMs: 2 * HOUR, now: () => now });
    expect(removed.sort()).toEqual(["dm-import-Empty1", "dm-import-Old123"]);
    expect((await readdir(root)).sort()).toEqual(
      ["dm-import-File12", "dm-import-Live12", "dm-import-Young1", "dm-import-spool-test-Abc123", "other"].sort()
    );
    // A root that cannot be read sweeps nothing and does not throw.
    expect(await sweepStaleImportSpools(join(root, "missing"), { olderThanMs: 0 })).toEqual([]);
  });

  it("the listener sweeps its spool directory before its first import, sparing a young spool", async () => {
    const root = await spoolRoot();
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    await mkdir(join(root, "dm-import-Stale1"));
    await utimes(join(root, "dm-import-Stale1"), old, old);
    await mkdir(join(root, "dm-import-Fresh1"));
    const { store } = importStore();
    const { port } = await listen(store, { importSpoolDir: root });
    const res = await fetch(`http://127.0.0.1:${port}${IMPORT_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/zip" },
      body: zipSync({ "a.md": encoder.encode("# A\n") }),
    });
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    await vi.waitFor(async () => expect(await readdir(root)).toEqual(["dm-import-Fresh1"]), { timeout: 2000 });
  });

  it("sweeps before every import: a leftover young at the first import is gone after a later one", async () => {
    const root = await spoolRoot();
    await mkdir(join(root, "dm-import-Later1"));
    const { store, calls } = importStore();
    const { port } = await listen(store, { importSpoolDir: root });
    const first = await postImport(port, zipSync({ "a.md": encoder.encode("# A\n") }));
    expect(first).toMatchObject({ status: 200 });
    await vi.waitFor(async () => expect(await readdir(root)).toEqual(["dm-import-Later1"]), { timeout: 2000 });
    // Time passes: the leftover is now older than the bound.
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    await utimes(join(root, "dm-import-Later1"), old, old);
    const second = await postImport(port, zipSync({ "b.md": encoder.encode("# B\n") }));
    expect(second).toMatchObject({ status: 200 });
    expect(calls.imports).toBe(2);
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([]), { timeout: 2000 });
  });
});

describe("import: a refusal gives the slot back before its socket closes (#1506 R7)", () => {
  const small = () => zipSync({ "retry.md": encoder.encode("# Retry\n") });

  it("an import retried the moment its stalled upload is torn down is admitted", async () => {
    const root = await spoolRoot();
    const { store } = importStore();
    const { port } = await listen(store, { importSpoolDir: root, importUploadLimits: { stallMs: 150 } });
    await rawExchange(port, importHead(port, 1024 * 1024), new Uint8Array(16));
    const retry = await postImport(port, small());
    expect(retry).toMatchObject({ status: 200 });
  });

  it("an import retried the moment its oversize upload is answered 413 is admitted", async () => {
    const root = await spoolRoot();
    const { store } = importStore();
    const { port } = await listen(store, { maxImportBytes: 64 * 1024, importSpoolDir: root });
    const over = await postImport(port, new Uint8Array(256 * 1024), { chunked: true });
    expect(over).toMatchObject({ status: 413 });
    const retry = await postImport(port, small());
    expect(retry).toMatchObject({ status: 200 });
  });
});
