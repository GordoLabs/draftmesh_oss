// The real working-tree scanner over real temp folders. "Not read" is proven
// with the scanner's onRead seam (createWorkingTreeScannerWith), which is
// called for every file whose bytes are actually read.
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isWorkspaceExportPath } from "@draftmesh/engine/export/workspace-archive";
import { createWorkingTreeScanner, createWorkingTreeScannerWith } from "../src/scan.js";
import { DEFAULT_SCAN_LIMITS } from "../src/scan-types.js";
import type { ScanResult, StatIndex } from "../src/scan-types.js";

const sha = (s: string | Uint8Array): string => createHash("sha256").update(s).digest("hex");
const text = (b: Uint8Array | null): string | null => (b === null ? null : Buffer.from(b).toString("utf8"));

const dirs: string[] = [];
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "dm-fs-scan-"));
  dirs.push(d);
  return d;
}
const chmodded: string[] = [];
afterEach(async () => {
  for (const p of chmodded.splice(0)) await chmod(p, 0o755).catch(() => {});
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function put(root: string, path: string, content: string | Uint8Array): Promise<void> {
  const abs = join(root, ...path.split("/"));
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
}

function tipOf(files: Record<string, string>): Map<string, { sha256: string }> {
  return new Map(Object.entries(files).map(([p, c]) => [p, { sha256: sha(c) }]));
}

function counting() {
  const reads: string[] = [];
  const scanner = createWorkingTreeScannerWith({ onRead: (p) => reads.push(p) });
  return { scanner, reads };
}

const changesOf = (r: ScanResult) => r.changes.map((c) => [c.path, text(c.bytes)]);
const skippedOf = (r: ScanResult, reason: ScanResult["skipped"][number]["reason"]) =>
  r.skipped.filter((s) => s.reason === reason).map((s) => s.path);

describe("scan — new, changed, deleted", () => {
  it("reports new, changed and deleted docs vs the tip, and does not read unchanged files whose StatKey matches", async () => {
    const root = await tmp();
    await put(root, "a.md", "alpha\n");
    await put(root, "b.md", "bravo, edited outside\n");
    await put(root, "sub/c.md", "charlie\n");
    const { scanner, reads } = counting();
    const tip = tipOf({ "a.md": "alpha\n", "b.md": "bravo\n", "gone.md": "gone\n" });

    const first = await scanner.scan(root, tip, new Map(), DEFAULT_SCAN_LIMITS);
    expect(first.complete).toBe(true);
    expect(changesOf(first)).toEqual([
      ["b.md", "bravo, edited outside\n"],
      ["gone.md", null],
      ["sub/c.md", "charlie\n"],
    ]);
    expect([...first.index.keys()].sort()).toEqual(["a.md", "b.md", "sub/c.md"]);
    expect(first.index.get("a.md")!.sha256).toBe(sha("alpha\n"));
    expect(reads.sort()).toEqual(["a.md", "b.md", "sub/c.md"]); // no index yet: everything is read once

    // The tip has caught up; the index from the first scan makes the next one read nothing.
    const tip2 = tipOf({ "a.md": "alpha\n", "b.md": "bravo, edited outside\n", "sub/c.md": "charlie\n" });
    reads.length = 0;
    const second = await scanner.scan(root, tip2, first.index, DEFAULT_SCAN_LIMITS);
    expect(second.changes).toEqual([]);
    expect(second.complete).toBe(true);
    expect(reads).toEqual([]);
    expect([...second.index.keys()].sort()).toEqual(["a.md", "b.md", "sub/c.md"]);

    // An edit changes the StatKey: exactly that file is read and reported.
    await put(root, "a.md", "alpha, longer now\n");
    const third = await scanner.scan(root, tip2, second.index, DEFAULT_SCAN_LIMITS);
    expect(changesOf(third)).toEqual([["a.md", "alpha, longer now\n"]]);
    expect(reads).toEqual(["a.md"]);
  });

  it("re-reads a file whose index entry matches the stat but names other bytes than the tip", async () => {
    const root = await tmp();
    await put(root, "a.md", "one\n");
    const { scanner, reads } = counting();
    const first = await scanner.scan(root, tipOf({ "a.md": "one\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    reads.length = 0;
    // The tip moved on (another writer) while the disk still holds "one\n": the disk wins, so it is a change.
    const r = await scanner.scan(root, tipOf({ "a.md": "two\n" }), first.index, DEFAULT_SCAN_LIMITS);
    expect(changesOf(r)).toEqual([["a.md", "one\n"]]);
    expect(reads).toEqual(["a.md"]);
  });

  it("returns a fresh index and never mutates the one passed in", async () => {
    const root = await tmp();
    await put(root, "a.md", "x\n");
    const given: StatIndex = new Map([["old.md", { stat: { size: 1, mtimeMs: 1, ino: 1 }, sha256: sha("o") }]]);
    const before = JSON.stringify([...given]);
    const r = await createWorkingTreeScanner().scan(root, new Map(), given, DEFAULT_SCAN_LIMITS);
    expect(r.index).not.toBe(given);
    expect(JSON.stringify([...given])).toBe(before);
    expect([...r.index.keys()]).toEqual(["a.md"]);
  });
});

describe("scan — what the walk never looks at", () => {
  it("skips .draftmesh/, .git/, swap files, node_modules/, backup files and non-export files", async () => {
    const root = await tmp();
    await put(root, "keep.md", "kept\n");
    await put(root, ".draftmesh/versions/objects/ab/x.md", "internal\n");
    await put(root, ".git/HEAD.md", "git\n");
    await put(root, ".foo.md.swp", "swap\n");
    await put(root, "docs/.dm-tmp-123", "temp\n");
    await put(root, "node_modules/x.md", "vendored\n");
    await put(root, "pkg/node_modules/deep/y.md", "vendored\n");
    await put(root, "x.md~", "backup\n");
    await put(root, "notes.txt", "plain\n");
    await put(root, "src/main.ts", "code\n");
    await put(root, ".DS_Store", "mac\n");
    const { scanner, reads } = counting();
    const r = await scanner.scan(root, new Map(), new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(true);
    const expected = ["keep.md", ...(isWorkspaceExportPath("notes.txt") ? ["notes.txt"] : [])];
    expect(r.changes.map((c) => c.path)).toEqual(expected);
    expect(reads.sort()).toEqual(expected);
    expect(r.skipped).toEqual([]); // nothing out of scope is in the tip: skipped silently
  });

  it("never reports a tip path that is out of scope as deleted: it is skipped as not_export_path", async () => {
    const root = await tmp();
    await put(root, "a.md", "a\n");
    const tip = tipOf({ "a.md": "a\n", "node_modules/readme.md": "r\n", "code/main.ts": "c\n", "x.md~": "b\n" });
    const r = await createWorkingTreeScanner().scan(root, tip, new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(true);
    expect(r.changes).toEqual([]);
    expect(skippedOf(r, "not_export_path")).toEqual(["code/main.ts", "node_modules/readme.md", "x.md~"]);
  });

  it("a symlinked .git or node_modules is skipped by name and does not make the walk incomplete", async () => {
    const root = await tmp();
    const outside = await tmp();
    await put(outside, "y.md", "outside\n");
    await put(root, "a.md", "a\n");
    await symlink(outside, join(root, "node_modules"));
    await symlink(outside, join(root, ".venv"));
    const r = await createWorkingTreeScanner().scan(root, tipOf({ "gone.md": "g\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(true);
    expect(changesOf(r)).toEqual([
      ["a.md", "a\n"],
      ["gone.md", null],
    ]);
  });
});

describe("scan — symlinks, limits, unreadable", () => {
  it("never follows a symlinked file or folder; the walk is incomplete and a tip path under the link is not deleted", async () => {
    const root = await tmp();
    const outside = await tmp();
    await put(outside, "secret.md", "outside the folder\n");
    await put(outside, "dir/inner.md", "inner\n");
    await put(root, "a.md", "a\n");
    await symlink(join(outside, "secret.md"), join(root, "link.md"));
    await symlink(join(outside, "dir"), join(root, "linked"));
    const { scanner, reads } = counting();
    const tip = tipOf({ "a.md": "a\n", "linked/old.md": "old\n", "gone.md": "g\n" });
    const r = await scanner.scan(root, tip, new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(false);
    expect(skippedOf(r, "symlink")).toEqual(["link.md", "linked"]);
    expect(r.changes).toEqual([]); // no deletions from an incomplete walk, nothing read through a link
    expect(reads).toEqual(["a.md"]);
  });

  it("maxFiles: 5 with 8 docs → 5 examined, incomplete, a limit recorded once, no deletions", async () => {
    const root = await tmp();
    for (let i = 1; i <= 8; i++) await put(root, `d${i}.md`, `doc ${i}\n`);
    const tip = tipOf({ "zz-gone.md": "gone\n" });
    const r = await createWorkingTreeScanner().scan(root, tip, new Map(), { ...DEFAULT_SCAN_LIMITS, maxFiles: 5 });
    expect(r.complete).toBe(false);
    expect([...r.index.keys()].sort()).toEqual(["d1.md", "d2.md", "d3.md", "d4.md", "d5.md"]);
    expect(r.changes.map((c) => c.path)).toEqual(["d1.md", "d2.md", "d3.md", "d4.md", "d5.md"]);
    expect(skippedOf(r, "limit")).toEqual(["d6.md"]);
  });

  it("maxTotalBytes stops reading before the file that would pass it", async () => {
    const root = await tmp();
    await put(root, "a.md", "x".repeat(600));
    await put(root, "b.md", "y".repeat(600));
    const r = await createWorkingTreeScanner().scan(root, tipOf({ "c.md": "c" }), new Map(), {
      ...DEFAULT_SCAN_LIMITS,
      maxTotalBytes: 1000,
    });
    expect(r.complete).toBe(false);
    expect(r.changes.map((c) => c.path)).toEqual(["a.md"]);
    expect(skippedOf(r, "limit")).toEqual(["b.md"]);
  });

  it("a 6 MB file over maxFileBytes is too_large: never read, never reported deleted", async () => {
    const root = await tmp();
    await put(root, "big.md", Buffer.alloc(6_000_000, 0x61));
    await put(root, "small.md", "s\n");
    const { scanner, reads } = counting();
    const tip = tipOf({ "big.md": "the old small version\n", "small.md": "s\n" });
    const r = await scanner.scan(root, tip, new Map(), { ...DEFAULT_SCAN_LIMITS, maxFileBytes: 5_000_000 });
    expect(r.complete).toBe(true);
    expect(skippedOf(r, "too_large")).toEqual(["big.md"]);
    expect(r.changes).toEqual([]);
    expect(reads).toEqual(["small.md"]);
    expect(r.index.has("big.md")).toBe(false);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an unreadable folder makes the walk incomplete; nothing is deleted",
    async () => {
      const root = await tmp();
      await put(root, "a.md", "a\n");
      await put(root, "locked/inside.md", "i\n");
      await chmod(join(root, "locked"), 0o000);
      chmodded.push(join(root, "locked"));
      const tip = tipOf({ "a.md": "a\n", "locked/inside.md": "i\n", "gone.md": "g\n" });
      const r = await createWorkingTreeScanner().scan(root, tip, new Map(), DEFAULT_SCAN_LIMITS);
      expect(r.complete).toBe(false);
      expect(skippedOf(r, "unreadable")).toEqual(["locked"]);
      expect(r.changes).toEqual([]);
    }
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an unreadable file is skipped as unreadable and makes the walk incomplete",
    async () => {
      const root = await tmp();
      await put(root, "a.md", "a\n");
      await chmod(join(root, "a.md"), 0o000);
      chmodded.push(join(root, "a.md"));
      const r = await createWorkingTreeScanner().scan(root, tipOf({ "gone.md": "g\n" }), new Map(), DEFAULT_SCAN_LIMITS);
      expect(r.complete).toBe(false);
      expect(skippedOf(r, "unreadable")).toEqual(["a.md"]);
      expect(r.changes).toEqual([]);
    }
  );

  it("a name that is not NFC-stable is unreadable and makes the walk incomplete (no invented mapping)", async () => {
    const root = await tmp();
    const nfd = "café.md";
    await put(root, nfd, "nfd\n");
    const { readdir } = await import("node:fs/promises");
    // A normalizing volume may store it as NFC; then there is nothing to test.
    if (!(await readdir(root)).includes(nfd)) return;
    const r = await createWorkingTreeScanner().scan(root, tipOf({ "café.md": "nfd\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(false);
    expect(skippedOf(r, "unreadable")).toEqual([nfd]);
    expect(r.changes).toEqual([]); // the NFC tip path is not reported deleted
  });

  it("a badly named file the walk would skip anyway (source code, dot name) keeps the walk complete", async () => {
    const root = await tmp();
    await put(root, "a.md", "a\n");
    await put(root, "src/donne\u0301es.rs", "code\n");
    await put(root, ".cache-\u0301x/inner.md", "hidden\n");
    const { readdir } = await import("node:fs/promises");
    if (!(await readdir(join(root, "src"))).includes("donne\u0301es.rs")) return; // normalizing volume
    const r = await createWorkingTreeScanner().scan(root, tipOf({ "a.md": "a\n", "gone.md": "g\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.skipped).toEqual([]);
    expect(r.complete).toBe(true);
    expect(changesOf(r)).toEqual([["gone.md", null]]);
  });

  it("a badly named folder is unreadable (it may hold documents) and makes the walk incomplete", async () => {
    const root = await tmp();
    await put(root, "re\u0301sume\u0301/cv.md", "cv\n");
    const { readdir } = await import("node:fs/promises");
    if (!(await readdir(root)).includes("re\u0301sume\u0301")) return; // normalizing volume
    const r = await createWorkingTreeScanner().scan(root, tipOf({ "gone.md": "g\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(false);
    expect(skippedOf(r, "unreadable")).toEqual(["re\u0301sume\u0301"]);
    expect(r.changes).toEqual([]);
  });

  it("a file that changes while it is read is unreadable: no change, no index entry, walk incomplete", async () => {
    const root = await tmp();
    await put(root, "busy.md", "being written\n");
    const { appendFileSync } = await import("node:fs");
    const scanner = createWorkingTreeScannerWith({
      onRead: (p) => appendFileSync(join(root, ...p.split("/")), "more bytes arriving\n"),
    });
    const r = await scanner.scan(root, tipOf({ "gone.md": "g\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(false);
    expect(skippedOf(r, "unreadable")).toEqual(["busy.md"]);
    expect(r.changes).toEqual([]);
    expect(r.index.has("busy.md")).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("a name that is not valid UTF-8 is unreadable", async () => {
    const root = await tmp();
    const { writeFile: write } = await import("node:fs/promises");
    await write(Buffer.concat([Buffer.from(root + "/bad-"), Buffer.from([0xff]), Buffer.from(".md")]), "x");
    const r = await createWorkingTreeScanner().scan(root, new Map(), new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(false);
    expect(skippedOf(r, "unreadable")).toHaveLength(1);
  });
});

describe("scan — shape changes", () => {
  it("a folder replaced by a file, and a file replaced by a folder", async () => {
    const root = await tmp();
    // tip: a folder named "a.md" holding b.md, and a file c.md
    await put(root, "a.md", "now a file\n");
    await put(root, "c.md/d.md", "now inside a folder\n");
    const tip = tipOf({ "a.md/b.md": "b\n", "c.md": "c\n" });
    const r = await createWorkingTreeScanner().scan(root, tip, new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(true);
    expect(changesOf(r)).toEqual([
      ["a.md", "now a file\n"],
      ["a.md/b.md", null],
      ["c.md", null],
      ["c.md/d.md", "now inside a folder\n"],
    ]);
  });
});

describe("scanPaths", () => {
  it("reports exactly the listed paths", async () => {
    const root = await tmp();
    await put(root, "a.md", "a, edited\n");
    await put(root, "b.md", "b, edited but not listed\n");
    await put(root, "same.md", "same\n");
    const { scanner, reads } = counting();
    const tip = tipOf({ "a.md": "a\n", "b.md": "b\n", "same.md": "same\n", "gone.md": "g\n" });
    const r = await scanner.scanPaths(root, ["same.md", "gone.md", "a.md", "new.md", "a.md"], tip, new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.complete).toBe(true);
    expect(changesOf(r)).toEqual([
      ["a.md", "a, edited\n"],
      ["gone.md", null],
    ]);
    expect([...r.index.keys()].sort()).toEqual(["a.md", "same.md"]);
    expect(reads.sort()).toEqual(["a.md", "same.md"]);

    // With the index, an unchanged listed file is not read again.
    reads.length = 0;
    const again = await scanner.scanPaths(root, ["same.md"], tip, r.index, DEFAULT_SCAN_LIMITS);
    expect(again.changes).toEqual([]);
    expect(reads).toEqual([]);
  });

  it("a listed path under a symlinked folder is a symlink skip, not a deletion; complete stays true", async () => {
    const root = await tmp();
    const outside = await tmp();
    await put(outside, "x.md", "outside\n");
    await symlink(outside, join(root, "linked"));
    const { scanner, reads } = counting();
    const r = await scanner.scanPaths(root, ["linked/x.md"], tipOf({ "linked/x.md": "old\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.changes).toEqual([]);
    expect(skippedOf(r, "symlink")).toEqual(["linked/x.md"]);
    expect(r.complete).toBe(true);
    expect(reads).toEqual([]);
  });

  it("a listed path whose folder became a file, or which became a folder, is gone", async () => {
    const root = await tmp();
    await put(root, "dir", "a file where the folder was\n");
    await put(root, "f.md/inner.md", "x\n");
    const tip = tipOf({ "dir/a.md": "a\n", "f.md": "f\n" });
    const r = await createWorkingTreeScanner().scanPaths(root, ["dir/a.md", "f.md"], tip, new Map(), DEFAULT_SCAN_LIMITS);
    expect(changesOf(r)).toEqual([
      ["dir/a.md", null],
      ["f.md", null],
    ]);
    expect(r.complete).toBe(true);
  });

  it("an out-of-scope listed path is skipped (not_export_path when in the tip), never read", async () => {
    const root = await tmp();
    await put(root, "node_modules/x.md", "v\n");
    await put(root, "a.ts", "code\n");
    const { scanner, reads } = counting();
    const tip = tipOf({ "node_modules/x.md": "old\n" });
    const r = await scanner.scanPaths(root, ["node_modules/x.md", "a.ts", ".hidden.md"], tip, new Map(), DEFAULT_SCAN_LIMITS);
    expect(r.changes).toEqual([]);
    expect(r.skipped).toEqual([{ path: "node_modules/x.md", reason: "not_export_path" }]);
    expect(reads).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an unreadable listed path makes the result incomplete",
    async () => {
      const root = await tmp();
      await put(root, "a.md", "a\n");
      await chmod(join(root, "a.md"), 0o000);
      chmodded.push(join(root, "a.md"));
      const r = await createWorkingTreeScanner().scanPaths(root, ["a.md"], tipOf({ "a.md": "old\n" }), new Map(), DEFAULT_SCAN_LIMITS);
      expect(r.complete).toBe(false);
      expect(skippedOf(r, "unreadable")).toEqual(["a.md"]);
      expect(r.changes).toEqual([]);
    }
  );
});

describe("scan — the workspace policy file", () => {
  const POLICY = "draftmesh.policy.yml";

  it("examines the root policy file (new, changed, deleted), and no other .yml", async () => {
    const root = await tmp();
    await put(root, POLICY, "version: 1\nrules: []\n");
    await put(root, "sub/draftmesh.policy.yml", "x\n");
    await put(root, "other.yml", "x\n");
    const scanner = createWorkingTreeScanner();
    const created = await scanner.scan(root, tipOf({}), new Map(), DEFAULT_SCAN_LIMITS);
    expect(changesOf(created)).toEqual([[POLICY, "version: 1\nrules: []\n"]]);

    const changed = await scanner.scan(root, tipOf({ [POLICY]: "old\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    expect(changesOf(changed)).toEqual([[POLICY, "version: 1\nrules: []\n"]]);

    await rm(join(root, POLICY));
    const deleted = await scanner.scan(root, tipOf({ [POLICY]: "old\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    expect(changesOf(deleted)).toEqual([[POLICY, null]]);
    expect(skippedOf(deleted, "not_export_path")).toEqual([]);
  });

  it("scanPaths checks the policy file like a document", async () => {
    const root = await tmp();
    await put(root, POLICY, "edited on disk\n");
    const r = await createWorkingTreeScanner().scanPaths(root, [POLICY], tipOf({ [POLICY]: "old\n" }), new Map(), DEFAULT_SCAN_LIMITS);
    expect(changesOf(r)).toEqual([[POLICY, "edited on disk\n"]]);
    expect(r.complete).toBe(true);
  });
});
