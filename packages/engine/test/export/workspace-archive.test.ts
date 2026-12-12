/**
 * Workspace export/import archive (Phase 2 wave A, specs/workspace-export-
 * import-design.md): markers stay in the bytes, files sit at their own paths
 * plus one manifest, and import drops and reports anything unsafe, out of
 * scope or over a cap instead of repairing it.
 */
import { describe, it, expect } from "vitest";
import { inflateSync, strToU8, unzipSync, zipSync } from "fflate";
import { createHash } from "node:crypto";
import {
  WORKSPACE_ARCHIVE_MAX_DIRECTORY_BYTES,
  WORKSPACE_ARCHIVE_MAX_ENTRIES,
  WORKSPACE_EXPORT_MANIFEST_PATH,
  WorkspaceArchiveTooLargeError,
  isWorkspaceExportManifest,
  maxDeflatedBytes,
  openWorkspaceArchive,
  planWorkspaceArchive,
  workspaceExportFileName,
  writeWorkspaceArchive,
  type ArchiveByteSource,
  type ParseWorkspaceArchiveOptions,
  type WorkspaceArchiveSkipped,
  type WorkspaceExportManifest,
} from "../../src/export/workspace-archive.js";
import { crc32 } from "node:zlib";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"c-01M2B8F58988NM8TVEB0SKYX35","author":"Ada","principalId":"user-1","principalKind":"user","timestamp":"2026-09-11T10:00:00.000Z","status":"open","payload":{"text":"tighten this"}} -->';
const DOC = `# Plan\n\nFirst line. ${MARKER}\n`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const AT = "2026-11-06T23:00:00.000Z";

const decoder = new TextDecoder();
const base = { workspaceId: "01WS", workspaceName: "DraftMesh Docs", versionId: "abc123def4567890", exportedAt: AT };

type Source = { path: string; content: string | Uint8Array };

function sizeOf(content: string | Uint8Array): number {
  return typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;
}

/** Plan and write an archive from in-memory files, as the export route does from a store. */
async function archiveOf(
  sources: readonly Source[],
  opts: { exportedAt?: string; sizes?: boolean } = {}
): Promise<{ zip: Uint8Array; manifest: WorkspaceExportManifest; skipped: WorkspaceArchiveSkipped[]; bound: number | null }> {
  const identity = { ...base, exportedAt: opts.exportedAt ?? AT };
  const first = new Map<string, string | Uint8Array>();
  for (const s of sources) if (!first.has(s.path)) first.set(s.path, s.content);
  const plan = planWorkspaceArchive({
    ...identity,
    files: sources.map((s) => ({ path: s.path, bytes: opts.sizes === false ? null : sizeOf(s.content) })),
  });
  const chunks: Uint8Array[] = [];
  const written = await writeWorkspaceArchive({
    ...identity,
    files: plan.files,
    read: async (path) => first.get(path)!,
    write: (chunk) => void chunks.push(chunk),
    maxContentBytes: 64 * 1024 * 1024,
  });
  const zip = new Uint8Array(Buffer.concat(chunks));
  expect(written.bytes).toBe(zip.byteLength);
  return { zip, manifest: written.manifest, skipped: plan.skipped, bound: plan.maxArchiveBytes };
}

describe("planWorkspaceArchive + writeWorkspaceArchive", () => {
  it("keeps markers in the bytes, copies binaries verbatim, and puts files at their own paths plus the manifest", async () => {
    const { zip, manifest, skipped } = await archiveOf([
      { path: "product/plan.md", content: DOC },
      { path: "assets/logo.png", content: PNG },
      { path: "data/metrics.json", content: '{"a":1}' },
    ]);
    expect(skipped).toEqual([]);
    const entries = unzipSync(zip);
    // Files in path order, then the manifest last.
    expect(Object.keys(entries)).toEqual([
      "assets/logo.png",
      "data/metrics.json",
      "product/plan.md",
      WORKSPACE_EXPORT_MANIFEST_PATH,
    ]);
    expect(decoder.decode(entries["product/plan.md"])).toBe(DOC);
    expect(decoder.decode(entries["product/plan.md"])).toContain("@draftmesh");
    expect(entries["assets/logo.png"]).toEqual(PNG);
    expect(manifest.format).toBe("draftmesh-workspace-export");
    expect(manifest.files.map((f) => f.path)).toEqual(["assets/logo.png", "data/metrics.json", "product/plan.md"]);
    expect(manifest.files[0]!.bytes).toBe(PNG.byteLength);
    expect(manifest.files[2]!.sha256).toBe(createHash("sha256").update(DOC).digest("hex"));
    expect(JSON.parse(decoder.decode(entries[WORKSPACE_EXPORT_MANIFEST_PATH]))).toEqual(manifest);
  });

  it("drops and reports unsafe, dot-prefixed and out-of-scope paths; duplicates keep the first", async () => {
    const { zip, skipped } = await archiveOf([
      { path: "../escape.md", content: "x" },
      { path: "/abs.md", content: "x" },
      { path: ".draftmesh/config.md", content: "x" },
      { path: "notes.txt", content: "x" },
      { path: "a.md", content: "first" },
      { path: "a.md", content: "second" },
    ]);
    const entries = unzipSync(zip);
    expect(Object.keys(entries)).toEqual(["a.md", WORKSPACE_EXPORT_MANIFEST_PATH]);
    expect(decoder.decode(entries["a.md"])).toBe("first");
    expect(skipped).toEqual([
      { path: "../escape.md", reason: "unsafe_path" },
      { path: "/abs.md", reason: "unsafe_path" },
      { path: ".draftmesh/config.md", reason: "unsafe_path" },
      { path: "notes.txt", reason: "out_of_scope" },
    ]);
  });

  it("zips reproducibly for one exportedAt, and tolerates a date no zip can carry", async () => {
    const one = await archiveOf([{ path: "a.md", content: DOC }]);
    const two = await archiveOf([{ path: "a.md", content: DOC }]);
    expect(Buffer.from(one.zip).equals(Buffer.from(two.zip))).toBe(true);
    expect(decoder.decode(unzipSync(one.zip)["a.md"])).toBe(DOC);
    const undated = await archiveOf([{ path: "a.md", content: DOC }], { exportedAt: "not a date" });
    expect(decoder.decode(unzipSync(undated.zip)["a.md"])).toBe(DOC);
  });

  it("bounds the finished zip from the listing alone, whatever the bytes turn out to be", async () => {
    // Random bytes do not deflate: the entry is stored, so its body is exactly its size.
    const noise = new Uint8Array(40_000).map(() => Math.floor(Math.random() * 256));
    const sources: Source[] = [
      { path: "img/noise.png", content: noise },
      { path: "empty.md", content: "" },
      { path: 'odd/"quoted" ünïcode\tname.md', content: "# odd\n" },
      { path: "text/long.md", content: "a line that deflates well\n".repeat(2000) },
    ];
    const { zip, bound, manifest } = await archiveOf(sources);
    expect(bound).not.toBeNull();
    expect(zip.byteLength).toBeLessThanOrEqual(bound!);
    // Tight where nothing compresses: headers and the manifest are all that is added.
    expect(bound! - sources.reduce((n, s) => n + sizeOf(s.content), 0)).toBeLessThan(2048);
    const entries = unzipSync(zip);
    expect(entries["img/noise.png"]).toEqual(noise);
    expect(entries["empty.md"]!.byteLength).toBe(0);
    expect(manifest.files.map((f) => f.bytes)).toEqual([0, 40_000, 6, 52_000]);
    // A listing with an unknown size has no bound: the caller cannot refuse early.
    expect((await archiveOf(sources, { sizes: false })).bound).toBeNull();
  });
});

describe("writeWorkspaceArchive marks files an import would refuse (issue #1517)", () => {
  const files = [
    { path: "a.md", content: "# A\n" },
    { path: "shots/bad.png", content: new Uint8Array([0xef, 0xbf, 0xbd, 0x50]) },
    { path: "shots/good.png", content: PNG },
  ];
  const write = async (judge?: (path: string, data: Uint8Array) => string | null) => {
    const plan = planWorkspaceArchive({
      workspaceId: "w", workspaceName: "W", versionId: "v", exportedAt: AT,
      files: files.map((f) => ({ path: f.path, bytes: typeof f.content === "string" ? Buffer.byteLength(f.content) : f.content.byteLength })),
    });
    const chunks: Uint8Array[] = [];
    const written = await writeWorkspaceArchive({
      workspaceId: "w", workspaceName: "W", versionId: "v", exportedAt: AT,
      files: plan.files,
      read: async (path) => files.find((f) => f.path === path)!.content,
      write: (chunk) => void chunks.push(chunk),
      maxContentBytes: 1024 * 1024,
      ...(judge !== undefined ? { judge } : {}),
    });
    return { written, zip: new Uint8Array(Buffer.concat(chunks)), bound: plan.maxArchiveBytes! };
  };

  it("records the reason on that file's manifest row only, and still writes the file", async () => {
    const seen: string[] = [];
    const { written, zip, bound } = await write((path, data) => {
      seen.push(`${path}:${data.byteLength}`);
      return path === "shots/bad.png" ? "invalid_content" : null;
    });
    // Judged on the bytes written (text as UTF-8), once per file, in order.
    expect(seen).toEqual(["a.md:4", "shots/bad.png:4", "shots/good.png:11"]);
    const entries = unzipSync(zip);
    expect([...entries["shots/bad.png"]!]).toEqual([0xef, 0xbf, 0xbd, 0x50]);
    const manifest = JSON.parse(decoder.decode(entries[WORKSPACE_EXPORT_MANIFEST_PATH]!)) as WorkspaceExportManifest;
    expect(manifest).toEqual(written.manifest);
    expect(manifest.files.map((f) => [f.path, f.notImportable])).toEqual([
      ["a.md", undefined],
      ["shots/bad.png", "invalid_content"],
      ["shots/good.png", undefined],
    ]);
    expect(Object.keys(manifest.files[0]!)).toEqual(["path", "bytes", "sha256"]);
    expect(isWorkspaceExportManifest(manifest)).toBe(true);
    // The plan's bound still holds with every row marked.
    const all = await write(() => "invalid_content");
    expect(all.zip.byteLength).toBeLessThanOrEqual(bound);
  });

  it("writes the same manifest as before when nothing is marked or no judge is given", async () => {
    const none = await write(() => null);
    const absent = await write();
    expect(Buffer.from(none.zip).equals(Buffer.from(absent.zip))).toBe(true);
  });

  it("the manifest guard never reads notImportable: an odd value does not refuse the archive", () => {
    const { manifest } = { manifest: { format: "draftmesh-workspace-export", version: 1, workspaceId: "w", workspaceName: "W", versionId: "v", exportedAt: AT, files: [{ path: "a.md", bytes: 1, sha256: "x", notImportable: null }] } };
    expect(isWorkspaceExportManifest(manifest)).toBe(true);
  });
});

describe("writeWorkspaceArchive holds a bounded number of files (issue #1501)", () => {
  const listing = (n: number, bytes: number | null) =>
    Array.from({ length: n }, (_, i) => ({ path: `docs/${String(i).padStart(4, "0")}.md`, bytes }));
  const body = (path: string) => `# ${path}\n\n${"filler that deflates. ".repeat(40)}\n`;

  /**
   * A reader and a sink that watch each other. An entry is two writes (its
   * header, then its body), so `writes >> 1` files have left the writer for
   * good when a read starts; the rest of the reads started are the plaintexts
   * the writer can still be holding.
   */
  function instrument() {
    let started = 0;
    let writes = 0;
    let maxHeld = 0;
    return {
      read: async (path: string) => {
        started += 1;
        maxHeld = Math.max(maxHeld, started - (writes >> 1));
        await new Promise((resolve) => setImmediate(resolve));
        return body(path);
      },
      write: (_chunk: Uint8Array) => {
        writes += 1;
      },
      started: () => started,
      maxHeld: () => maxHeld,
    };
  }

  it("never holds more than the read-ahead window, in files", async () => {
    const io = instrument();
    const files = listing(200, 1000);
    const written = await writeWorkspaceArchive({
      ...base,
      files,
      read: io.read,
      write: io.write,
      maxContentBytes: 64 * 1024 * 1024,
      readAheadFiles: 3,
    });
    expect(io.started()).toBe(200);
    expect(written.manifest.files).toHaveLength(200);
    expect(io.maxHeld()).toBeLessThanOrEqual(3);
    expect(io.maxHeld()).toBeGreaterThan(1); // the window is really used
  });

  it("the window is also bounded in listed bytes, and is one file when sizes are unknown", async () => {
    const byBytes = instrument();
    await writeWorkspaceArchive({
      ...base,
      files: listing(50, 1000),
      read: byBytes.read,
      write: byBytes.write,
      maxContentBytes: 64 * 1024 * 1024,
      readAheadFiles: 10,
      readAheadBytes: 2500,
    });
    expect(byBytes.maxHeld()).toBe(2);

    const unknown = instrument();
    await writeWorkspaceArchive({
      ...base,
      files: listing(50, null),
      read: unknown.read,
      write: unknown.write,
      maxContentBytes: 64 * 1024 * 1024,
      readAheadFiles: 10,
    });
    expect(unknown.maxHeld()).toBe(1);
  });

  it("waits for a slow sink instead of reading ahead of it", async () => {
    const io = instrument();
    let release: (() => void) | null = null;
    let blocked = false;
    const done = writeWorkspaceArchive({
      ...base,
      files: listing(100, 1000),
      read: io.read,
      write: (chunk) => {
        io.write(chunk);
        if (blocked || release !== null) return;
        blocked = true;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      maxContentBytes: 64 * 1024 * 1024,
      readAheadFiles: 4,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The first write has not been taken: only the first window was ever read.
    expect(io.started()).toBe(4);
    release!();
    await done;
    expect(io.started()).toBe(100);
  });

  it("an abort rejects with its reason and starts no further read", async () => {
    const io = instrument();
    const controller = new AbortController();
    const reason = new Error("the client disconnected");
    let writes = 0;
    const done = writeWorkspaceArchive({
      ...base,
      files: listing(200, 1000),
      read: io.read,
      write: (chunk) => {
        io.write(chunk);
        writes += 1;
        if (writes === 20) controller.abort(reason); // ten files in
      },
      signal: controller.signal,
      maxContentBytes: 64 * 1024 * 1024,
      readAheadFiles: 4,
    });
    await expect(done).rejects.toBe(reason);
    const atAbort = io.started();
    expect(atAbort).toBeLessThanOrEqual(10 + 4);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(io.started()).toBe(atAbort);

    // Already aborted: nothing is read at all.
    const never = instrument();
    await expect(
      writeWorkspaceArchive({
        ...base,
        files: listing(5, 1000),
        read: never.read,
        write: never.write,
        signal: AbortSignal.abort(reason),
        maxContentBytes: 64 * 1024 * 1024,
      })
    ).rejects.toBe(reason);
    expect(never.started()).toBe(0);
  });

  it("an abort does not wait for a read or a sink that never settles", async () => {
    const reason = new Error("deadline");
    const stuckRead = new AbortController();
    const reading = writeWorkspaceArchive({
      ...base,
      files: listing(3, 1000),
      read: () => new Promise<string>(() => {}),
      write: () => {},
      signal: stuckRead.signal,
      maxContentBytes: 64 * 1024 * 1024,
    });
    stuckRead.abort(reason);
    await expect(reading).rejects.toBe(reason);

    const stuckSink = new AbortController();
    const writing = writeWorkspaceArchive({
      ...base,
      files: listing(3, 1000),
      read: async (path) => body(path),
      write: () => new Promise<void>(() => {}),
      signal: stuckSink.signal,
      maxContentBytes: 64 * 1024 * 1024,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    stuckSink.abort(reason);
    await expect(writing).rejects.toBe(reason);
  });

  it("stops at the content ceiling when the listing could not size the files", async () => {
    const io = instrument();
    await expect(
      writeWorkspaceArchive({
        ...base,
        files: listing(100, null),
        read: io.read,
        write: io.write,
        maxContentBytes: 5000,
      })
    ).rejects.toBeInstanceOf(WorkspaceArchiveTooLargeError);
    // ~860 bytes a file: the sixth read crosses 5000, and no seventh is made.
    expect(io.started()).toBe(6);
  });

  it("a failed read fails the write, with no unhandled rejection from the reads behind it", async () => {
    const boom = new Error("blob store down");
    await expect(
      writeWorkspaceArchive({
        ...base,
        files: listing(10, 1000),
        read: async () => {
          throw boom;
        },
        write: () => {},
        maxContentBytes: 64 * 1024 * 1024,
        readAheadFiles: 4,
      })
    ).rejects.toBe(boom);
  });
});

const caps = { maxEntryBytes: () => 1024 * 1024, maxTotalBytes: 8 * 1024 * 1024 };

type Read = { position: number; length: number };

/** An in-memory `ArchiveByteSource` that copies what it hands out and logs every read. */
function memorySource(zip: Uint8Array, log?: Read[]): ArchiveByteSource {
  return {
    size: zip.byteLength,
    read: async (position, length) => {
      log?.push({ position, length });
      return zip.slice(position, position + length);
    },
  };
}

type Outcome =
  | {
      ok: true;
      value: { manifest: WorkspaceExportManifest | null; files: { path: string; data: Uint8Array }[]; skipped: WorkspaceArchiveSkipped[] };
    }
  | { ok: false; error: string; detail: string; stage: "listing" | "reads" };

/**
 * The file-backed reader as an import drives it: list, read every file, a
 * null read reported `corrupt`, and nothing left is `empty`.
 */
async function viaOpen(zip: Uint8Array, opts: ParseWorkspaceArchiveOptions): Promise<Outcome> {
  const opened = await openWorkspaceArchive(memorySource(zip), opts);
  if (!opened.ok) return { ...opened, stage: "listing" };
  const files: { path: string; data: Uint8Array }[] = [];
  const skipped = [...opened.value.skipped];
  for (const file of opened.value.files) {
    const data = await opened.value.read(file.path);
    expect(data === null || data.byteLength === file.bytes).toBe(true);
    if (data === null) skipped.push({ path: file.path, reason: "corrupt" });
    else files.push({ path: file.path, data });
  }
  skipped.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (files.length === 0) {
    return { ok: false, error: "empty", detail: "the archive holds no document or image DraftMesh can import", stage: "reads" };
  }
  return { ok: true, value: { manifest: opened.value.manifest, files, skipped } };
}

describe("openWorkspaceArchive: what an import admits", () => {
  it("round-trips an export: same files, same bytes, the manifest read back", async () => {
    const assembled = await archiveOf([
      { path: "product/plan.md", content: DOC },
      { path: "assets/logo.png", content: PNG },
      { path: "nested/deep/ünïcode name.md", content: "# ü\n" },
    ]);
    const parsed = await viaOpen(assembled.zip, caps);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.manifest).toEqual(assembled.manifest);
    expect(parsed.value.skipped).toEqual([]);
    expect(parsed.value.files.map((f) => f.path)).toEqual(["assets/logo.png", "nested/deep/ünïcode name.md", "product/plan.md"]);
    expect(decoder.decode(parsed.value.files[2]!.data)).toBe(DOC);
    expect(parsed.value.files[0]!.data).toEqual(PNG);
  });

  it("imports a plain folder zip with no manifest", async () => {
    const zip = zipSync({ "a.md": strToU8("# A\n"), "folder/": new Uint8Array(0), "folder/b.md": strToU8("# B\n") });
    const parsed = await viaOpen(zip, caps);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.manifest).toBeNull();
    expect(parsed.value.files.map((f) => f.path)).toEqual(["a.md", "folder/b.md"]);
    expect(parsed.value.skipped).toEqual([]);
  });

  it("skips and reports zip-slip, dot-prefixed, out-of-scope and oversize entries without failing the import", async () => {
    const zip = zipSync({
      "../x.md": strToU8("x"),
      "/etc/x.md": strToU8("x"),
      "a\\b.md": strToU8("x"),
      "notes.txt": strToU8("x"),
      ".draftmesh/evil.md": strToU8("x"),
      "big.md": new Uint8Array(2048),
      "ok.md": strToU8("# ok\n"),
    });
    const parsed = await viaOpen(zip, { maxEntryBytes: () => 1024, maxTotalBytes: 1024 * 1024 });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files.map((f) => f.path)).toEqual(["ok.md"]);
    expect(parsed.value.skipped).toEqual([
      { path: "../x.md", reason: "unsafe_path" },
      { path: ".draftmesh/evil.md", reason: "unsafe_path" },
      { path: "/etc/x.md", reason: "unsafe_path" },
      { path: "a\\b.md", reason: "unsafe_path" },
      { path: "big.md", reason: "too_large" },
      { path: "notes.txt", reason: "out_of_scope" },
    ]);
  });

  it("refuses a total over the ceiling, a non-zip, a foreign manifest and an empty archive", async () => {
    const over = await viaOpen(zipSync({ "a.md": new Uint8Array(600), "b.md": new Uint8Array(600) }), {
      maxEntryBytes: () => 1024,
      maxTotalBytes: 1000,
    });
    expect(over).toMatchObject({ ok: false, error: "too_large" });

    expect(await viaOpen(strToU8("not a zip at all"), caps)).toMatchObject({ ok: false, error: "not_a_zip" });

    const foreign = zipSync({
      [WORKSPACE_EXPORT_MANIFEST_PATH]: strToU8(JSON.stringify({ format: "something-else", version: 1 })),
      "a.md": strToU8("x"),
    });
    expect(await viaOpen(foreign, caps)).toMatchObject({ ok: false, error: "bad_manifest" });

    const empty = zipSync({ "notes.txt": strToU8("x"), "dir/": new Uint8Array(0) });
    expect(await viaOpen(empty, caps)).toMatchObject({ ok: false, error: "empty" });
  });
});

describe("names git reads as .git aliases (issue #1494): export and import agree", () => {
  const ZWNJ = String.fromCharCode(0x200c);
  // The BOM reaches these checks now that entry names keep it (issue #1530).
  const BOM = String.fromCharCode(0xfeff);
  const RLO = String.fromCharCode(0x202e);
  const ALIASES = [
    `${ZWNJ}.git/x.md`,
    `${BOM}.git/x.md`,
    `${RLO}.GIT/x.md`,
    `${ZWNJ}git~1/x.md`,
    `notes/GIT~3/x.md`,
    `docs/${ZWNJ}.claude/x.md`,
    `a/${ZWNJ}../b.md`,
  ];
  const expected = [...ALIASES].sort().map((path) => ({ path, reason: "unsafe_path" }));

  it("an export skips each as unsafe_path, and the import reader refuses it the same way", async () => {
    const { zip, skipped } = await archiveOf([...ALIASES.map((path) => ({ path, content: "# x\n" })), { path: "ok.md", content: "# ok\n" }]);
    expect(Object.keys(unzipSync(zip))).toEqual(["ok.md", WORKSPACE_EXPORT_MANIFEST_PATH]);
    expect([...skipped].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(expected);

    // A zip from elsewhere that carries them: the import reader refuses each.
    const foreign = zipSync(Object.fromEntries([...ALIASES, "ok.md"].map((p) => [p, strToU8("# x\n")])));
    const opened = await viaOpen(foreign, caps);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.files.map((f) => f.path)).toEqual(["ok.md"]);
    expect([...opened.value.skipped].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(expected);
  });
});

describe("a file's name survives export and import exactly (issue #1530)", () => {
  /** U+FEFF, the byte-order mark, built in code so no raw BOM sits in this file. */
  const BOM = String.fromCharCode(0xfeff);

  it("imports a leading-BOM name and its BOM-less twin under their own names, each with its own bytes", async () => {
    const { zip, skipped } = await archiveOf([
      { path: `${BOM}a.md`, content: "# bom\n" },
      { path: "a.md", content: "# plain\n" },
    ]);
    expect(skipped).toEqual([]);
    const opened = await viaOpen(zip, caps);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.skipped).toEqual([]);
    expect(opened.value.files.map((f) => f.path)).toEqual(["a.md", `${BOM}a.md`]);
    const [plain, bom] = opened.value.files;
    expect(bom!.path.codePointAt(0)).toBe(0xfeff);
    expect(bom!.path.length).toBe(5);
    expect(decoder.decode(bom!.data)).toBe("# bom\n");
    expect(plain!.path.codePointAt(0)).toBe("a".codePointAt(0));
    expect(decoder.decode(plain!.data)).toBe("# plain\n");
    expect(opened.value.manifest?.files.map((f) => f.path).sort()).toEqual(["a.md", `${BOM}a.md`]);
  });

  it("keeps a BOM that leads a nested segment", async () => {
    const nested = `notes/${BOM}b.md`;
    const { zip, skipped } = await archiveOf([
      { path: nested, content: "# nested bom\n" },
      { path: "notes/b.md", content: "# nested plain\n" },
    ]);
    expect(skipped).toEqual([]);
    const opened = await viaOpen(zip, caps);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.skipped).toEqual([]);
    const byPath = new Map(opened.value.files.map((f) => [f.path, decoder.decode(f.data)]));
    expect([...byPath.keys()].sort()).toEqual(["notes/b.md", nested].sort());
    expect(byPath.get(nested)).toBe("# nested bom\n");
    expect(byPath.get("notes/b.md")).toBe("# nested plain\n");
    expect(opened.value.files.find((f) => f.path !== "notes/b.md")!.path.codePointAt(6)).toBe(0xfeff);
  });

  it("refuses a name that is only a BOM and an extension alike on export and import: HFS+ reads it as a dot-file", async () => {
    // `isSafeRelativePath` admits it, but `isRefusedSyncLocation` strips the BOM and sees ".md".
    const only = `${BOM}.md`;
    const { zip, skipped } = await archiveOf([
      { path: only, content: "# only\n" },
      { path: "ok.md", content: "# ok\n" },
    ]);
    expect(skipped).toEqual([{ path: only, reason: "unsafe_path" }]);
    expect(Object.keys(unzipSync(zip))).toEqual(["ok.md", WORKSPACE_EXPORT_MANIFEST_PATH]);
    const foreign = zipSync({ [only]: strToU8("# only\n"), "ok.md": strToU8("# ok\n") });
    const opened = await viaOpen(foreign, caps);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.files.map((f) => f.path)).toEqual(["ok.md"]);
    expect(opened.value.skipped).toEqual([{ path: only, reason: "unsafe_path" }]);
  });

  it("still reads a manifest whose JSON starts with a BOM: only entry names keep it", async () => {
    const manifest = strToU8(
      BOM + JSON.stringify({ format: "draftmesh-workspace-export", version: 1, workspaceId: "w", workspaceName: "n", versionId: "", exportedAt: AT, files: [] })
    );
    expect(manifest[0]).toBe(0xef);
    const zip = zipSync({ [WORKSPACE_EXPORT_MANIFEST_PATH]: manifest, "a.md": strToU8("# A\n") });
    const opened = await viaOpen(zip, caps);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.value.manifest).toMatchObject({ format: "draftmesh-workspace-export", workspaceId: "w" });
    expect(opened.value.files.map((f) => f.path)).toEqual(["a.md"]);
  });
});

describe("openWorkspaceArchive hardening", () => {
  /** Patch a little-endian u32 field of the first central-directory entry. */
  function patchCentral(zip: Uint8Array, fieldOffset: number, value: number): Uint8Array {
    const out = new Uint8Array(zip);
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    for (let o = 0; o + 4 <= out.length; o++) {
      if (view.getUint32(o, true) === 0x02014b50) {
        view.setUint32(o + fieldOffset, value, true);
        return out;
      }
    }
    throw new Error("no central directory entry");
  }

  it("refuses a zip64 end record (a 98-byte body claiming 2^32 entries) before inflating anything", async () => {
    // zip64 EOCD (56) + zip64 locator (20) + EOCD with 0xffff counts (22).
    const body = new Uint8Array(98);
    const view = new DataView(body.buffer);
    view.setUint32(0, 0x06064b50, true);
    view.setUint32(56, 0x07064b50, true);
    view.setUint32(76, 0x06054b50, true);
    view.setUint16(76 + 8, 0xffff, true);
    view.setUint16(76 + 10, 0xffff, true);
    view.setUint32(76 + 12, 0xffffffff, true);
    view.setUint32(76 + 16, 0xffffffff, true);
    const started = Date.now();
    const parsed = await viaOpen(body, caps);
    expect(parsed).toMatchObject({ ok: false, error: "too_large" });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("refuses a zip64 locator hidden behind an ordinary end record, and an end record whose two counts disagree", async () => {
    const zip = zipSync({ "a.md": strToU8("# A\n") });
    const view0 = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    let eocd = -1;
    for (let o = zip.length - 22; o >= 0; o--) if (view0.getUint32(o, true) === 0x06054b50) { eocd = o; break; }
    expect(eocd).toBeGreaterThan(0);
    // Splice a zip64 record (56) + locator (20) in front of the end record.
    const withLocator = new Uint8Array(zip.length + 76);
    withLocator.set(zip.subarray(0, eocd), 0);
    const v = new DataView(withLocator.buffer);
    v.setUint32(eocd, 0x06064b50, true);
    v.setUint32(eocd + 32, 0xffffffff, true); // total entries (low 32 bits)
    v.setUint32(eocd + 56, 0x07064b50, true);
    withLocator.set(zip.subarray(eocd), eocd + 76);
    const started = Date.now();
    expect(await viaOpen(withLocator, caps)).toMatchObject({ ok: false, error: "too_large" });
    expect(Date.now() - started).toBeLessThan(1000);

    const mismatch = new Uint8Array(zip);
    new DataView(mismatch.buffer, mismatch.byteOffset, mismatch.byteLength).setUint16(eocd + 8, 2, true);
    expect(await viaOpen(mismatch, caps)).toMatchObject({ ok: false, error: "not_a_zip" });
  });

  it("refuses an archive that lists one name twice instead of inflating every copy", async () => {
    // Build two entries, then rename the second to the first's name in the bytes.
    const zip = zipSync({ "a.md": strToU8("# first\n"), "b.md": strToU8("# second\n") });
    const renamed = new Uint8Array(zip);
    for (let o = 0; o + 4 <= renamed.length; o++) {
      // Both the local header name and the central-directory name "b.md" → "a.md".
      if (renamed[o] === 0x62 && renamed[o + 1] === 0x2e && renamed[o + 2] === 0x6d && renamed[o + 3] === 0x64) renamed[o] = 0x61;
    }
    expect(await viaOpen(renamed, caps)).toMatchObject({ ok: false, error: "not_a_zip" });
  });

  it("charges a stored entry by the bytes that will be copied, not its declared original size", async () => {
    const zip = zipSync({ "big.md": new Uint8Array(3000) }, { level: 0 });
    const lying = patchCentral(zip, 24, 0); // uncompressed size claims 0
    const parsed = await viaOpen(lying, { maxEntryBytes: () => 1024, maxTotalBytes: 1024 * 1024 });
    expect(parsed).toMatchObject({ ok: false, error: "empty" });
    const honest = await viaOpen(zip, { maxEntryBytes: () => 1024, maxTotalBytes: 1024 * 1024 });
    expect(honest).toMatchObject({ ok: false, error: "empty" });
  });

  it("skips an entry whose bytes do not match the directory's length or CRC as corrupt instead of importing it truncated", async () => {
    const zip = zipSync({ "a.md": strToU8("# A, a document long enough to deflate properly\n".repeat(20)), "b.md": strToU8("# B\n") });
    const badCrc = patchCentral(zip, 16, 0x12345678);
    const parsed = await viaOpen(badCrc, caps);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.files.map((f) => f.path)).toEqual(["b.md"]);
    expect(parsed.value.skipped).toEqual([{ path: "a.md", reason: "corrupt" }]);
    const shortClaim = patchCentral(zip, 24, 5); // declares 5 of the real bytes
    const truncated = await viaOpen(shortClaim, caps);
    expect(truncated.ok && truncated.value.skipped).toEqual([{ path: "a.md", reason: "corrupt" }]);
  });
});

describe("manifest guard and file name", () => {
  it("accepts only our format and version with the declared fields", async () => {
    const good = (await archiveOf([])).manifest;
    expect(isWorkspaceExportManifest(good)).toBe(true);
    expect(isWorkspaceExportManifest({ ...good, version: 2 })).toBe(false);
    expect(isWorkspaceExportManifest({ ...good, files: [{ path: 1 }] })).toBe(false);
    expect(isWorkspaceExportManifest(null)).toBe(false);
  });

  it("builds a header-safe download name", () => {
    expect(workspaceExportFileName("DraftMesh Docs", "abc123def4567890xyz")).toBe("draftmesh-docs-abc123def456.zip");
    expect(workspaceExportFileName("  Ünsafe \"name\"  ", "")).toBe("nsafe-name.zip");
    expect(workspaceExportFileName("", "v1")).toBe("workspace-v1.zip");
  });
});

describe("openWorkspaceArchive: a file-backed archive read one entry at a time (#1506)", () => {
  /** mulberry32: a seeded PRNG, so a red case replays. */
  function prng(seed: number) {
    let a = seed >>> 0;
    const next = (): number => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]! };
  }

  const PATHS = [
    "a.md",
    "b.md",
    "notes/c.md",
    "nested/deep/ünïcode name.md",
    "img/logo.png",
    "img/photo.jpg",
    "data/metrics.json",
    "notes.txt",
    "../x.md",
    "/etc/x.md",
    "a\\b.md",
    ".draftmesh/evil.md",
    "folder/",
  ] as const;

  function content(r: ReturnType<typeof prng>): Uint8Array {
    const length = r.int(2600);
    if (r.next() < 0.5) return strToU8(`# ${"compressible prose ".repeat(Math.ceil(length / 19))}`.slice(0, length));
    const bytes = new Uint8Array(length);
    for (let i = 0; i < length; i++) bytes[i] = r.int(256);
    return bytes;
  }

  function encodeAll(haystack: Uint8Array, from: string, to: string): Uint8Array {
    const a = strToU8(from);
    const b = strToU8(to);
    const out = new Uint8Array(haystack);
    for (let o = 0; o + a.length <= out.length; o++) {
      if (a.every((x, i) => out[o + i] === x)) out.set(b, o);
    }
    return out;
  }

  /** One generated archive: the zip, what each name may hold, and the caps it is read under. */
  async function generate(
    r: ReturnType<typeof prng>
  ): Promise<{ zip: Uint8Array; originals: Map<string, Uint8Array[]>; opts: ParseWorkspaceArchiveOptions; odd: Set<string>; duplicate: boolean; badManifest: boolean }> {
    const originals = new Map<string, Uint8Array[]>();
    /** Entries rewritten into a method neither stored nor deflate. */
    const odd = new Set<string>();
    const opts: ParseWorkspaceArchiveOptions = {
      maxEntryBytes: (path) => (path.endsWith(".png") || path.endsWith(".jpg") ? 2500 : 2000),
      maxTotalBytes: r.pick([3000, 9000, 1_000_000]),
    };
    const chosen = PATHS.filter(() => r.next() < 0.45);
    if (r.next() < 0.5) {
      // Our own writer: the export path, with its manifest.
      const sources = chosen.map((path) => ({ path, content: content(r) }));
      const { zip, skipped } = await archiveOf(sources);
      // What the export itself skipped is not in the zip.
      const dropped = new Set(skipped.map((s) => s.path));
      for (const s of sources) if (!dropped.has(s.path)) originals.set(s.path, [s.content as Uint8Array]);
      return { zip, originals, opts, odd, duplicate: false, badManifest: false };
    }
    // fflate, stored and deflated entries, sometimes a manifest (ours or not), sometimes a duplicate.
    const entries: Record<string, [Uint8Array, { level: 0 | 6 }]> = {};
    for (const path of chosen) {
      const data = path.endsWith("/") ? new Uint8Array(0) : content(r);
      entries[path] = [data, { level: r.next() < 0.4 ? 0 : 6 }];
      originals.set(path, [data]);
    }
    let badManifest = false;
    if (r.next() < 0.3) {
      const manifest =
        r.next() < 0.7
          ? JSON.stringify({ format: "draftmesh-workspace-export", version: 1, workspaceId: "w", workspaceName: "n", versionId: "", exportedAt: AT, files: [] })
          : "{ not json";
      badManifest = manifest === "{ not json";
      entries[WORKSPACE_EXPORT_MANIFEST_PATH] = [strToU8(manifest), { level: r.next() < 0.5 ? 0 : 6 }];
    }
    let zip: Uint8Array = zipSync(entries);
    // Sometimes the manifest, and sometimes a file, in a method neither reader inflates.
    for (const name of Object.keys(entries)) {
      const odds = name === WORKSPACE_EXPORT_MANIFEST_PATH ? 0.35 : 0.08;
      if (r.next() < odds) {
        zip = withMethod(zip, name, r.pick(UNKNOWN_METHODS));
        odd.add(name);
      }
    }
    let duplicate = false;
    if (entries["a.md"] !== undefined && entries["b.md"] !== undefined && r.next() < 0.3) {
      zip = encodeAll(zip, "b.md", "a.md");
      originals.set("a.md", [...(originals.get("a.md") ?? []), ...(originals.get("b.md") ?? [])]);
      duplicate = true;
    }
    return { zip, originals, opts, odd, duplicate, badManifest };
  }

  /** Compression methods that are neither stored (0) nor deflate (8). */
  const UNKNOWN_METHODS = [1, 6, 9, 12, 14, 93, 95, 98, 99] as const;

  /** A copy of `zip` with `name`'s method set to `method` in its directory entry AND its local header. */
  function withMethod(zip: Uint8Array, name: string, method: number): Uint8Array {
    const out = new Uint8Array(zip);
    const v = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const eocd = out.length - 22;
    expect(v.getUint32(eocd, true)).toBe(0x06054b50);
    let o = v.getUint32(eocd + 16, true);
    for (let i = 0; i < v.getUint16(eocd + 10, true); i++) {
      const n = v.getUint16(o + 28, true);
      if (decoder.decode(out.subarray(o + 46, o + 46 + n)) === name) {
        v.setUint16(o + 10, method, true);
        v.setUint16(v.getUint32(o + 42, true) + 8, method, true);
        return out;
      }
      o += 46 + n + v.getUint16(o + 30, true) + v.getUint16(o + 32, true);
    }
    throw new Error(`no directory entry "${name}"`);
  }

  /** The method `name`'s directory entry claims, or null when the test cannot find it. */
  function directoryMethod(zip: Uint8Array, name: string): number | null {
    try {
      const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
      let eocd = -1;
      for (let o = zip.length - 22; o >= Math.max(0, zip.length - 22 - 0xffff); o--) if (v.getUint32(o, true) === 0x06054b50) { eocd = o; break; }
      if (eocd < 0) return null;
      let o = v.getUint32(eocd + 16, true);
      for (let i = 0; i < v.getUint16(eocd + 10, true); i++) {
        const n = v.getUint16(o + 28, true);
        if (decoder.decode(zip.subarray(o + 46, o + 46 + n)) === name) return v.getUint16(o + 10, true);
        o += 46 + n + v.getUint16(o + 30, true) + v.getUint16(o + 32, true);
      }
    } catch {
      // A directory this walk runs off the end of: no claim.
    }
    return null;
  }

  it("refuses a manifest in an unknown compression method as not a zip, and skips such a file as corrupt", async () => {
    const manifest = strToU8(
      JSON.stringify({ format: "draftmesh-workspace-export", version: 1, workspaceId: "w", workspaceName: "n", versionId: "", exportedAt: AT, files: [] })
    );
    const opts: ParseWorkspaceArchiveOptions = { maxEntryBytes: () => 1_000_000, maxTotalBytes: 1_000_000 };
    for (const method of [99, 1, 12, 14, 93]) {
      for (const level of [0, 6] as const) {
        const base = zipSync({ "a.md": [strToU8("# A\n"), { level }], [WORKSPACE_EXPORT_MANIFEST_PATH]: [manifest, { level }] });
        const zip = withMethod(base, WORKSPACE_EXPORT_MANIFEST_PATH, method);
        const expected = { ok: false, error: "not_a_zip", detail: `unknown compression type ${method}` };
        expect(await openWorkspaceArchive(memorySource(zip), opts), `method ${method} level ${level}`).toEqual(expected);

        // A file in that method is one skipped entry, never inflated; its neighbour reads intact.
        const files = withMethod(zipSync({ "a.md": [strToU8("# A\n"), { level }], "b.md": [strToU8("# B\n"), { level }] }), "b.md", method);
        const opened = await viaOpen(files, opts);
        expect(opened.ok && opened.value.skipped, `method ${method} level ${level}`).toEqual([{ path: "b.md", reason: "corrupt" }]);
        // Was: equal to the buffered reader's outcome (deleted, #1530); asserted directly instead.
        expect(opened.ok && opened.value.manifest, `method ${method} level ${level}`).toBeNull();
        expect(opened.ok && opened.value.files.map((f) => [f.path, decoder.decode(f.data)]), `method ${method} level ${level}`).toEqual([["a.md", "# A\n"]]);
      }
    }
  });

  function mutate(zip: Uint8Array, r: ReturnType<typeof prng>): Uint8Array {
    if (r.next() < 0.1) return zip.slice(0, r.int(zip.length));
    const out = new Uint8Array(zip);
    const n = 1 + r.int(3);
    for (let i = 0; i < n; i++) {
      // Half the time aim at the directory and end record, where the claims live.
      const at = r.next() < 0.5 ? zip.length - 1 - r.int(Math.min(zip.length, 200)) : r.int(zip.length);
      out[at] = r.next() < 0.3 ? 0xff : r.int(256);
    }
    return out;
  }

  /** The test's own reading of a directory entry and its local header: the oracle for the stricter checks. */
  function strictnessExplains(zip: Uint8Array, path: string, opts: { crc?: boolean } = {}): boolean {
    const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    let eocd = -1;
    for (let o = zip.length - 22; o >= Math.max(0, zip.length - 22 - 0xffff); o--) if (v.getUint32(o, true) === 0x06054b50) { eocd = o; break; }
    const cdOffset = v.getUint32(eocd + 16, true);
    let o = cdOffset;
    for (let i = 0; i < v.getUint16(eocd + 10, true); i++) {
      const flags = v.getUint16(o + 8, true);
      const n = v.getUint16(o + 28, true);
      const nameBytes = zip.subarray(o + 46, o + 46 + n);
      const name = (flags & 0x800) !== 0 ? decoder.decode(nameBytes) : String.fromCharCode(...nameBytes);
      if (name === path) {
        const method = v.getUint16(o + 10, true);
        const crc = v.getUint32(o + 16, true);
        const c = v.getUint32(o + 20, true);
        const u = v.getUint32(o + 24, true);
        const at = v.getUint32(o + 42, true);
        if (at + 30 > cdOffset || v.getUint32(at, true) !== 0x04034b50) return true;
        if (v.getUint16(at + 8, true) !== method) return true;
        if ((v.getUint16(at + 6, true) & 8) === 0) {
          if (v.getUint32(at + 14, true) !== crc || v.getUint32(at + 18, true) !== c || v.getUint32(at + 22, true) !== u) return true;
        }
        const ln = v.getUint16(at + 26, true);
        if (ln !== n || !zip.subarray(at + 30, at + 30 + ln).every((b, k) => b === nameBytes[k])) return true;
        const dataStart = at + 30 + ln + v.getUint16(at + 28, true);
        if (dataStart + c > cdOffset) return true;
        if (method === 8 && c > maxDeflatedBytes(u)) return true;
        if (opts.crc !== true) return false;
        // With `crc`, the inflated bytes against the directory's length and CRC-32 too.
        const body = zip.subarray(dataStart, dataStart + c);
        let data: Uint8Array;
        try {
          data = method === 0 ? body : inflateSync(body, { out: new Uint8Array(u) });
        } catch {
          return true; // a stream that does not inflate
        }
        return data.byteLength !== u || crc32(data) !== crc;
      }
      o += 46 + n + v.getUint16(o + 30, true) + v.getUint16(o + 32, true);
    }
    throw new Error(`no directory entry "${path}"`);
  }

  // Was "agrees with parseWorkspaceArchive …": the buffered reference reader was
  // deleted (#1530), so the cross-reader equality is gone and each outcome is
  // checked against what the generator built instead.
  it("reads generated archives back exactly, and is never looser on byte-mutated copies", async () => {
    const r = prng(1506);
    let mutatedCases = 0;
    let mutatedAdmitting = 0;
    for (let round = 0; round < 160; round++) {
      const { zip, originals, opts, odd, duplicate, badManifest } = await generate(r);
      const label0 = `round ${round}`;
      // The archive as written.
      const opened = await viaOpen(zip, opts);
      if (opened.ok) {
        expect(duplicate, label0).toBe(false);
        expect(odd.has(WORKSPACE_EXPORT_MANIFEST_PATH) || badManifest, label0).toBe(false);
        // Every file comes back byte-exact, and none in a method neither stored nor deflate.
        for (const f of opened.value.files) {
          expect(odd.has(f.path), `${label0}: ${f.path}`).toBe(false);
          expect(Buffer.from(originals.get(f.path)![0]!).equals(Buffer.from(f.data)), `${label0}: ${f.path}`).toBe(true);
        }
        // Only an entry in an unknown method is corrupt in an untouched archive.
        for (const s of opened.value.skipped) if (s.reason === "corrupt") expect(odd.has(s.path), `${label0}: ${s.path}`).toBe(true);
        // Nothing is lost silently: every file the archive holds is imported or reported.
        const accounted = new Set([...opened.value.files.map((f) => f.path), ...opened.value.skipped.map((s) => s.path)]);
        expect([...accounted].sort(), label0).toEqual([...originals.keys()].filter((p) => !p.endsWith("/")).sort());
      } else if (opened.error === "not_a_zip") {
        expect(duplicate || odd.has(WORKSPACE_EXPORT_MANIFEST_PATH), label0).toBe(true);
      } else if (opened.error === "bad_manifest") {
        expect(badManifest, label0).toBe(true);
      } else {
        expect(["too_large", "empty"], label0).toContain(opened.error);
      }

      for (let m = 0; m < 3; m++) {
        const bad = mutate(zip, r);
        const D = await viaOpen(bad, opts);
        const label = `round ${round} mutation ${m}`;
        mutatedCases += 1;
        // Never looser: whatever the reader admits is a file the archive was built with.
        if (D.ok) {
          if (D.value.files.length > 0) mutatedAdmitting += 1;
          for (const f of D.value.files) {
            expect(originals.get(f.path)?.some((o) => Buffer.from(o).equals(Buffer.from(f.data))), `${label}: ${f.path}`).toBe(true);
          }
          // An entry dropped as corrupt is one the stricter local-header, range and CRC checks explain.
          for (const s of D.value.skipped) {
            if (s.reason === "corrupt") expect(odd.has(s.path) || strictnessExplains(bad, s.path, { crc: true }), `${label}: ${s.path}`).toBe(true);
          }
        }
        // The manifest's method refuses the archive in fflate's words, naming the method the directory claims.
        if (!D.ok && D.stage === "listing") {
          const named = /^unknown compression type (\d+)$/.exec(D.detail);
          if (named !== null) expect(directoryMethod(bad, WORKSPACE_EXPORT_MANIFEST_PATH), label).toBe(Number(named[1]));
        }
      }
    }
    // The relation is not vacuous: many mutated archives still admit files (0.40 at this seed).
    expect(mutatedAdmitting / mutatedCases).toBeGreaterThan(0.35);
  });

  /** End record offset, directory offset, and each entry's local-header offset, of an archive the test wrote. */
  function layout(zip: Uint8Array) {
    const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    const eocd = zip.length - 22;
    expect(v.getUint32(eocd, true)).toBe(0x06054b50);
    const cdOffset = v.getUint32(eocd + 16, true);
    const entries: { name: string; localOffset: number; method: number; c: number; u: number }[] = [];
    let o = cdOffset;
    for (let i = 0; i < v.getUint16(eocd + 10, true); i++) {
      const n = v.getUint16(o + 28, true);
      entries.push({
        name: decoder.decode(zip.subarray(o + 46, o + 46 + n)),
        localOffset: v.getUint32(o + 42, true),
        method: v.getUint16(o + 10, true),
        c: v.getUint32(o + 20, true),
        u: v.getUint32(o + 24, true),
      });
      o += 46 + n + v.getUint16(o + 30, true) + v.getUint16(o + 32, true);
    }
    entries.sort((a, b) => a.localOffset - b.localOffset);
    const regionOf = (name: string): [number, number] => {
      const i = entries.findIndex((e) => e.name === name);
      return [entries[i]!.localOffset, entries[i + 1]?.localOffset ?? cdOffset];
    };
    return { eocd, cdOffset, directoryBytes: eocd - cdOffset, entries, regionOf };
  }

  function randomBytes(n: number, seed: number): Uint8Array {
    const r = prng(seed);
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = r.int(256);
    return out;
  }

  it("lists without reading any file's data, and reads each entry in pieces no larger than its charge or the directory", async () => {
    const ours = (
      await archiveOf([
        { path: "a.md", content: `# A\n\n${"compressible prose ".repeat(4000)}` },
        { path: "img/b.png", content: randomBytes(30_000, 1) },
        { path: "c.md", content: "# c\n" },
        { path: "img/d.png", content: randomBytes(200_000, 2) },
      ])
    ).zip;
    // fflate deflates incompressible data too, so its compressed bytes exceed the declared size.
    const theirs = zipSync({ "e.png": randomBytes(150_000, 3), "f.md": strToU8("# f\n"), "g.md": [strToU8("# g\n".repeat(500)), { level: 0 }] });
    for (const zip of [ours, theirs]) {
      const { cdOffset, directoryBytes, entries, regionOf } = layout(zip);
      const log: Read[] = [];
      const opened = await openWorkspaceArchive(memorySource(zip, log), caps);
      if (!opened.ok) throw new Error(opened.detail);
      const manifestRegion = entries.some((e) => e.name === WORKSPACE_EXPORT_MANIFEST_PATH) ? regionOf(WORKSPACE_EXPORT_MANIFEST_PATH) : null;
      for (const read of log) {
        const inDirectory = read.position >= cdOffset;
        const inManifest = manifestRegion !== null && read.position >= manifestRegion[0] && read.position + read.length <= manifestRegion[1];
        expect(inDirectory || inManifest, JSON.stringify(read)).toBe(true);
        const manifest = entries.find((e) => e.name === WORKSPACE_EXPORT_MANIFEST_PATH);
        const manifestCharge = manifest === undefined ? 0 : manifest.method === 0 ? Math.max(manifest.c, manifest.u) : manifest.u;
        expect(read.length).toBeLessThanOrEqual(Math.max(directoryBytes, manifestCharge));
      }
      for (const file of opened.value.files) {
        const entry = entries.find((e) => e.name === file.path)!;
        const charge = entry.method === 0 ? Math.max(entry.c, entry.u) : entry.u;
        const [from, to] = regionOf(file.path);
        log.length = 0;
        const data = await opened.value.read(file.path);
        expect(data?.byteLength).toBe(file.bytes);
        expect(log.length).toBeGreaterThan(0);
        for (const read of log) {
          expect(read.length, file.path).toBeLessThanOrEqual(Math.max(charge, directoryBytes));
          expect(read.position >= from && read.position + read.length <= to, `${file.path} ${JSON.stringify(read)}`).toBe(true);
        }
      }
    }
    const e = layout(theirs).entries.find((x) => x.name === "e.png")!;
    expect(e.method === 8 && e.c > e.u).toBe(true);
  });

  it("reads no more of a directory than its entry count can span, whatever the end record claims", async () => {
    // A virtual 1 GiB file: one entry claimed at offset 0, the end record at the very end.
    const size = 1024 * 1024 * 1024;
    const end = new Uint8Array(22);
    const v = new DataView(end.buffer);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(8, 1, true);
    v.setUint16(10, 1, true);
    v.setUint32(12, 46, true);
    v.setUint32(16, 0, true);
    const log: Read[] = [];
    const source: ArchiveByteSource = {
      size,
      read: async (position, length) => {
        log.push({ position, length });
        const out = new Uint8Array(length);
        for (let i = 0; i < length; i++) if (position + i >= size - 22) out[i] = end[position + i - (size - 22)]!;
        return out;
      },
    };
    const opened = await openWorkspaceArchive(source, caps);
    expect(opened).toMatchObject({ ok: false, error: "not_a_zip" });
    expect(Math.max(...log.map((r) => r.length))).toBeLessThanOrEqual(46 + 3 * 0xffff);
  });

  /** A virtual archive: `count` claimed entries from offset 0, each `entry(i)` bytes laid end to end, then the end record. */
  function virtualArchive(size: number, count: number, entry: ((i: number) => Uint8Array) | null): ArchiveByteSource & { log: Read[] } {
    const end = new Uint8Array(22);
    const v = new DataView(end.buffer);
    v.setUint32(0, 0x06054b50, true);
    v.setUint16(8, count, true);
    v.setUint16(10, count, true);
    v.setUint32(12, 46, true);
    const log: Read[] = [];
    return {
      size,
      log,
      read: async (position, length) => {
        log.push({ position, length });
        // Never allocate past the directory ceiling: a read that large is the defect under test.
        if (length > WORKSPACE_ARCHIVE_MAX_DIRECTORY_BYTES) throw new Error(`a read of ${length} bytes`);
        const out = new Uint8Array(length);
        if (entry !== null) {
          const first = entry(0).byteLength;
          for (let i = Math.floor(position / first); i * first < position + length && i < count; i++) {
            const bytes = entry(i);
            for (let k = 0; k < bytes.length; k++) {
              const at = i * first + k - position;
              if (at >= 0 && at < length) out[at] = bytes[k]!;
            }
          }
        }
        for (let k = 0; k < 22; k++) {
          const at = size - 22 + k - position;
          if (at >= 0 && at < length) out[at] = end[k]!;
        }
        return out;
      },
    };
  }

  it("refuses a directory past the ceiling instead of reading it whole, whatever the entry count claims", async () => {
    const size = 1024 * 1024 * 1024;
    const zeros = virtualArchive(size, WORKSPACE_ARCHIVE_MAX_ENTRIES, null);
    expect(await openWorkspaceArchive(zeros, caps)).toMatchObject({ ok: false, error: "not_a_zip" });
    expect(Math.max(...zeros.log.map((r) => r.length))).toBeLessThanOrEqual(WORKSPACE_ARCHIVE_MAX_DIRECTORY_BYTES);

    // Well-formed entries, each carrying a 64 KiB extra field: the walk reaches the ceiling first.
    const entry = (i: number): Uint8Array => {
      const name = strToU8(`d/${String(i).padStart(5, "0")}.md`);
      const out = new Uint8Array(46 + name.length + 0xffff);
      const v = new DataView(out.buffer);
      v.setUint32(0, 0x02014b50, true);
      v.setUint16(28, name.length, true);
      v.setUint16(30, 0xffff, true);
      out.set(name, 46);
      return out;
    };
    const wide = virtualArchive(size, WORKSPACE_ARCHIVE_MAX_ENTRIES, entry);
    expect(await openWorkspaceArchive(wide, caps)).toMatchObject({ ok: false, error: "too_large" });
    expect(Math.max(...wide.log.map((r) => r.length))).toBe(WORKSPACE_ARCHIVE_MAX_DIRECTORY_BYTES);
  });

  describe("drops an entry whose bytes cannot be trusted", () => {
    const A = strToU8("# A, a document long enough to deflate properly\n".repeat(20));
    const B = strToU8("# B\n");
    const base = () => zipSync({ "a.md": A, "b.md": B });

    async function readBoth(zip: Uint8Array, source: ArchiveByteSource = memorySource(zip)) {
      const opened = await openWorkspaceArchive(source, caps);
      if (!opened.ok) throw new Error(opened.detail);
      return { a: await opened.value.read("a.md"), b: await opened.value.read("b.md") };
    }

    function patchLocal(zip: Uint8Array, name: string, field: number, value: number, width: 2 | 4): Uint8Array {
      const out = new Uint8Array(zip);
      const at = layout(zip).regionOf(name)[0];
      const v = new DataView(out.buffer);
      if (width === 2) v.setUint16(at + field, value, true);
      else v.setUint32(at + field, value, true);
      return out;
    }

    it("reads both entries of the untouched archive", async () => {
      const { a, b } = await readBoth(base());
      expect(a).toEqual(A);
      expect(b).toEqual(B);
    });

    it("refuses a local header that disagrees with the directory on its name, method or sizes", async () => {
      const zip = base();
      const at = layout(zip).regionOf("a.md")[0];
      const renamed = new Uint8Array(zip);
      renamed[at + 30] = "c".charCodeAt(0); // the local name only: "c.md"
      // The directory alone is consistent; only the local header disagrees.
      expect(await readBoth(renamed)).toEqual({ a: null, b: B });
      expect((await readBoth(patchLocal(zip, "a.md", 8, 0, 2))).a).toBeNull(); // method
      expect((await readBoth(patchLocal(zip, "a.md", 18, 7, 4))).a).toBeNull(); // compressed size
      expect((await readBoth(patchLocal(zip, "a.md", 22, 7, 4))).a).toBeNull(); // uncompressed size
      expect((await readBoth(patchLocal(zip, "a.md", 0, 0, 4))).a).toBeNull(); // signature
    });

    it("reads a streaming writer's entry (bit 3: zero sizes and CRC in the local header) by the directory's claim", async () => {
      // As macOS Archive Utility and Windows write them.
      let zip = patchLocal(base(), "a.md", 6, 0x8, 2);
      for (const field of [14, 18, 22]) zip = patchLocal(zip, "a.md", field, 0, 4);
      expect(await readBoth(zip)).toEqual({ a: A, b: B });
    });

    it("refuses an entry whose data runs into the central directory", async () => {
      const zip = zipSync({ "a.md": [A, { level: 0 }], "b.md": [B, { level: 0 }] });
      const { cdOffset, regionOf } = layout(zip);
      expect(regionOf("b.md")[1]).toBe(cdOffset);
      // b.md is the last entry; claim 100 more stored bytes in its directory entry and its local header.
      const out = new Uint8Array(zip);
      const v = new DataView(out.buffer);
      for (let o = cdOffset; o < out.length - 22; ) {
        const n = v.getUint16(o + 28, true);
        if (decoder.decode(out.subarray(o + 46, o + 46 + n)) === "b.md") v.setUint32(o + 20, B.length + 100, true);
        o += 46 + n + v.getUint16(o + 30, true) + v.getUint16(o + 32, true);
      }
      const lying = patchLocal(out, "b.md", 18, B.length + 100, 4);
      expect(await readBoth(lying)).toEqual({ a: A, b: null });
    });

    it("refuses a deflate entry claiming far more compressed bytes than its size allows, without reading them", async () => {
      const big = randomBytes(5000, 9);
      const zip = zipSync({ "a.md": big, "b.md": B });
      const { cdOffset } = layout(zip);
      const out = new Uint8Array(zip);
      const v = new DataView(out.buffer);
      v.setUint32(cdOffset + 24, 100, true); // a.md is the first directory entry: claim 100 bytes inflated
      const lying = patchLocal(out, "a.md", 22, 100, 4);
      expect(maxDeflatedBytes(100)).toBeLessThan(layout(lying).entries[0]!.c);
      const log: Read[] = [];
      expect(await readBoth(lying, memorySource(lying, log))).toEqual({ a: null, b: B });
      expect(Math.max(...log.map((r) => r.length))).toBeLessThan(5000);
    });

    it("treats a truncated archive as not a zip, and a file that shrinks under a read as one corrupt entry", async () => {
      const zip = base();
      const cut = zip.subarray(0, zip.length - 10);
      expect(await openWorkspaceArchive(memorySource(cut), caps)).toMatchObject({ ok: false, error: "not_a_zip" });
      // The data region comes back one byte short.
      const [from, to] = layout(zip).regionOf("a.md");
      const shrinking: ArchiveByteSource = {
        size: zip.length,
        read: async (position, length) => {
          const bytes = zip.slice(position, position + length);
          return position >= from + 30 + 4 && position < to ? bytes.subarray(0, bytes.length - 1) : bytes;
        },
      };
      expect(await readBoth(zip, shrinking)).toEqual({ a: null, b: B });
    });

    it("refuses an entry whose CRC-32 or length disagrees", async () => {
      const zip = base();
      const { cdOffset } = layout(zip);
      const out = new Uint8Array(zip);
      const v = new DataView(out.buffer);
      v.setUint32(cdOffset + 16, crc32(A) ^ 1, true);
      const lying = patchLocal(out, "a.md", 14, crc32(A) ^ 1, 4);
      expect(await readBoth(lying)).toEqual({ a: null, b: B });
    });

    it("throws for a path the listing does not hold", async () => {
      const opened = await openWorkspaceArchive(memorySource(base()), caps);
      if (!opened.ok) throw new Error(opened.detail);
      await expect(opened.value.read("nope.md")).rejects.toThrow(/not a listed entry/);
    });
  });
});
