// The fs store: commits mirrored into the folder, and adoption of outside
// edits orchestrated over the scanner seam (fake scanners from fake-scanner.ts).
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentMovedError } from "@draftmesh/engine/version/backend";
import { StoreBusyError, StorePathRefusedError } from "@draftmesh/store-kit";
import type { ExternalCommitNotice, OpenedStore } from "@draftmesh/store-kit";
import { FILESYSTEM_AUTHOR, openFsStoreForTest } from "../src/index.js";
import type { FsStoreTestOptions } from "../src/index.js";
import { createWorkingTreeScanner } from "../src/scan.js";
import { bytesOf, diskScanner, scriptedScanner } from "./fake-scanner.js";

const AUTHOR = { name: "Web User", email: "web@draftmesh.internal" };
const sha = (s: string | Uint8Array): string => createHash("sha256").update(s).digest("hex");

const dirs: string[] = [];
const stores: OpenedStore[] = [];

async function tmp(prefix = "dm-fs-store-"): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

interface Opened {
  store: OpenedStore;
  notices: ExternalCommitNotice[];
  logs: string[];
}

async function openAt(root: string, test: FsStoreTestOptions, watch = false): Promise<Opened> {
  const notices: ExternalCommitNotice[] = [];
  const logs: string[] = [];
  const store = await openFsStoreForTest(
    {
      root,
      durable: true,
      watch,
      ctx: {
        workspaceId: "ws",
        workspaceName: "Test",
        env: {},
        log: (l) => logs.push(l),
        onExternalCommit: (n) => notices.push(n),
      },
    },
    test
  );
  stores.push(store);
  return { store, notices, logs };
}

afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function listAll(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const name of await readdir(rel === "" ? root : join(root, rel))) {
    const path = rel === "" ? name : `${rel}/${name}`;
    const st = await stat(join(root, path));
    if (st.isDirectory()) out.push(`${path}/`, ...(await listAll(root, path)));
    else out.push(path);
  }
  return out.sort();
}

const exists = (p: string) => stat(p).then(() => true, () => false);

describe("fs store — commits mirror into the folder", () => {
  it("writes nested files, prunes emptied folders (keeping root), swaps folder↔file, keeps binary bytes exact", async () => {
    const root = await tmp();
    const { store } = await openAt(root, { scanner: null });
    const b = store.backend;
    const binary = new Uint8Array(256).map((_, i) => i);
    await b.commit({ files: { "a/b/c.md": "# deep", "top.md": "top", "img.png": binary }, message: "one", author: AUTHOR });
    expect(await readFile(join(root, "a/b/c.md"), "utf8")).toBe("# deep");
    expect(Buffer.compare(await readFile(join(root, "img.png")), Buffer.from(binary))).toBe(0);

    await b.commit({ files: {}, deletePaths: ["a/b/c.md"], message: "del", author: AUTHOR });
    expect(await exists(join(root, "a"))).toBe(false);
    expect(await exists(root)).toBe(true);

    await b.commit({ files: { "x/y.md": "y" }, message: "folder", author: AUTHOR });
    // folder → file in one commit
    await b.commit({ files: { x: "now a file" }, deletePaths: ["x/y.md"], message: "f2f", author: AUTHOR });
    expect(await readFile(join(root, "x"), "utf8")).toBe("now a file");
    // file → folder in one commit
    await b.commit({ files: { "x/z.md": "z" }, deletePaths: ["x"], message: "f2d", author: AUTHOR });
    expect(await readFile(join(root, "x/z.md"), "utf8")).toBe("z");

    const all = await listAll(root);
    expect(all.filter((p) => !p.startsWith(".draftmesh"))).toEqual(["img.png", "top.md", "x/", "x/z.md"]);
    expect(all.some((p) => p.split("/").some((s) => s.startsWith(".dm-tmp-")))).toBe(false);
    expect(await exists(join(root, ".draftmesh/versions/pending.json"))).toBe(false);
  });

  it("never writes through a symlinked folder that points outside the root", async () => {
    const root = await tmp();
    const outside = await tmp("dm-fs-outside-");
    await symlink(outside, join(root, "link"));
    const { store, logs } = await openAt(root, { scanner: null });
    const id = await store.backend.commit({ files: { "link/evil.md": "x", "ok.md": "ok" }, message: "m", author: AUTHOR });
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(join(root, "ok.md"), "utf8")).toBe("ok");
    expect(await store.backend.head()).toBe(id);
    expect(logs.filter((l) => l.includes('"link/evil.md"'))).toHaveLength(1);
  });
});

describe("fs store — adoption of outside edits", () => {
  it("open on a folder with files and no history → one import commit by filesystem", async () => {
    const root = await tmp();
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs/b.md"), "b");
    await writeFile(join(root, "a.md"), "a");
    const { store, notices } = await openAt(root, { scanner: diskScanner() });
    const { entries } = await store.backend.log();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "import",
      authorName: "filesystem",
      authorEmail: "filesystem@draftmesh.device",
      message: "Imported 2 file(s) from the folder",
    });
    expect(FILESYSTEM_AUTHOR).toEqual({ name: "filesystem", email: "filesystem@draftmesh.device" });
    expect(notices).toEqual([
      { versionId: entries[0]!.id, paths: ["a.md", "docs/b.md"], createdPaths: ["a.md", "docs/b.md"], deletedPaths: [] },
    ]);
    expect(await store.backend.readFile!("main", "docs/b.md")).toBe("b");
  });

  it("writes and deletions in one scan → a save then a delete commit; the deleted path is a tombstone", async () => {
    const root = await tmp();
    const scanner = scriptedScanner();
    const { store, notices } = await openAt(root, { scanner, adoptThrottleMs: 0 });
    await store.backend.commit({ files: { "a.md": "a", "b.md": "b" }, message: "seed", author: AUTHOR });
    scanner.queue.push({
      changes: [
        { path: "a.md", bytes: bytesOf("a edited") },
        { path: "b.md", bytes: null },
        { path: "c.md", bytes: bytesOf("new") },
      ],
      complete: true,
      index: new Map(),
      skipped: [],
    });
    const { entries } = await store.backend.log();
    expect(entries.map((e) => [e.kind, e.authorName, e.message])).toEqual([
      ["delete", "filesystem", "Deleted outside DraftMesh: 1 file(s)"],
      ["save", "filesystem", "Changed outside DraftMesh: 2 file(s)"],
      ["save", "Web User", "seed"],
    ]);
    expect(notices).toEqual([
      { versionId: entries[1]!.id, paths: ["a.md", "c.md"], createdPaths: ["c.md"], deletedPaths: [] },
      { versionId: entries[0]!.id, paths: ["b.md"], createdPaths: [], deletedPaths: ["b.md"] },
    ]);
    const { tombstones } = await store.backend.tombstones!({ limit: 10 });
    expect(tombstones.map((t) => t.path)).toEqual(["b.md"]);
  });

  it("an incomplete scan never adopts a deletion", async () => {
    const root = await tmp();
    const scanner = scriptedScanner();
    const { store } = await openAt(root, { scanner, adoptThrottleMs: 0 });
    const seeded = await store.backend.commit({ files: { "a.md": "a" }, message: "seed", author: AUTHOR });
    scanner.queue.push({ changes: [{ path: "a.md", bytes: null }], complete: false, index: new Map(), skipped: [] });
    expect(await store.backend.head()).toBe(seeded);
    expect(scanner.scans).toBe(2);
    expect(await store.backend.readFile!("main", "a.md")).toBe("a");
  });

  it("a disk edit before a stale web save is adopted first; the save gets DocumentMovedError", async () => {
    const root = await tmp();
    const { store } = await openAt(root, { scanner: diskScanner(), adoptThrottleMs: 60_000 });
    const b = store.backend;
    await b.commit({ files: { "a.md": "v1" }, message: "v1", author: AUTHOR });
    await writeFile(join(root, "a.md"), "from disk");
    const err = await b
      .commit({ files: { "a.md": "from web" }, expectedDocuments: { "a.md": sha("v1") }, message: "web", author: AUTHOR })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DocumentMovedError);
    expect(await readFile(join(root, "a.md"), "utf8")).toBe("from disk");
    const { entries } = await b.log();
    expect(entries[0]).toMatchObject({ authorName: "filesystem", kind: "save" });
    expect(await b.readFile!(entries[0]!.id, "a.md")).toBe("from disk");
  });

  it("an adopting commit does not rewrite the file", async () => {
    const root = await tmp();
    await writeFile(join(root, "a.md"), "already here");
    const past = new Date("2020-01-01T00:00:00Z");
    await utimes(join(root, "a.md"), past, past);
    const before = await stat(join(root, "a.md"));
    const { store } = await openAt(root, { scanner: diskScanner() });
    expect((await store.backend.log()).entries).toHaveLength(1);
    const after = await stat(join(root, "a.md"));
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
  });

  it("watcher dirty → a read adopts first; and with no reads a debounced background adoption runs", async () => {
    const root = await tmp();
    const scanner = diskScanner({ watch: true });
    const { store, notices } = await openAt(root, { scanner, adoptThrottleMs: 0 }, true);
    expect(scanner.dirty).not.toBeNull();
    const scansAtOpen = scanner.scans;
    // Not dirty, watcher present: reads never scan, even with a zero throttle.
    await store.backend.head();
    expect(scanner.scans).toBe(scansAtOpen);

    const invalidate = vi.spyOn(store.backend as unknown as { invalidateHead(): void }, "invalidateHead");
    await writeFile(join(root, "a.md"), "outside");
    scanner.dirty!();
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(await store.backend.readFile!("main", "a.md")).toBe("outside");
    expect(scanner.scans).toBe(scansAtOpen + 1);

    await writeFile(join(root, "b.md"), "background");
    scanner.dirty!();
    await new Promise((r) => setTimeout(r, 600));
    expect(scanner.scans).toBe(scansAtOpen + 2);
    expect(notices.map((n) => n.paths)).toEqual([["a.md"], ["b.md"]]);
    expect(await store.backend.readFile!("main", "b.md")).toBe("background");
    expect(scanner.scans).toBe(scansAtOpen + 2);
  });

  it("dirty and the full scan fails: the save still goes through, its own paths checked by a targeted scan", async () => {
    const root = await tmp();
    const scanner = scriptedScanner();
    let onDirty: (() => void) | null = null;
    scanner.watch = (_root, cb) => ((onDirty = cb), () => {});
    const { store } = await openAt(root, { scanner }, true);
    onDirty!();
    scanner.queue.push(new Error("EIO walking the tree"));
    const id = await store.backend.commit({ files: { "a.md": "a" }, message: "m", author: AUTHOR });
    expect(await store.backend.head()).toBe(id);
    expect(scanner.pathScans).toBe(1);
    expect(await readFile(join(root, "a.md"), "utf8")).toBe("a");
    // Still dirty, so the next save tries the full scan again; a failing targeted scan still refuses.
    scanner.queue.push(new Error("EIO again"));
    scanner.pathQueue.push(new Error("EIO on the file"));
    await expect(store.backend.commit({ files: { "a.md": "b" }, message: "m2", author: AUTHOR })).rejects.toBeInstanceOf(
      StoreBusyError
    );
    expect(await readFile(join(root, "a.md"), "utf8")).toBe("a");
  });

  it("no watcher: reads within adoptThrottleMs share one scan; 20 concurrent reads → one scan", async () => {
    const root = await tmp();
    await writeFile(join(root, "seed.md"), "seed");
    let clock = 1_000_000;
    const scanner = diskScanner();
    const { store } = await openAt(root, { scanner, adoptThrottleMs: 1000, now: () => clock });
    expect(scanner.scans).toBe(1); // open
    await store.backend.head();
    expect(scanner.scans).toBe(1); // within the throttle of the open scan
    clock += 1500;
    await store.backend.head();
    await store.backend.log();
    expect(scanner.scans).toBe(2);
    clock += 1500;
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? store.backend.head() : store.backend.snapshot("main"))));
    expect(scanner.scans).toBe(3);
    // Reads by commit id never scan.
    clock += 1500;
    const id = await store.backend.commit({ files: { "a.md": "a" }, message: "m", author: AUTHOR });
    const scans = scanner.scans;
    await store.backend.readFile!(id, "a.md");
    await store.backend.log({ ref: id });
    await store.backend.readBlob!(sha("a"));
    expect(scanner.scans).toBe(scans);
  });

  it("a targeted scan that throws refuses the commit with StoreBusyError and writes nothing", async () => {
    const root = await tmp();
    const scanner = scriptedScanner();
    const { store } = await openAt(root, { scanner });
    scanner.pathQueue.push(new Error("EIO while reading"));
    const err = await store.backend
      .commit({ files: { "a.md": "a" }, message: "m", author: AUTHOR })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreBusyError);
    expect(await store.backend.head()).toBeNull();
    expect(await exists(join(root, "a.md"))).toBe(false);
    // The next attempt (scan healthy again) goes through.
    await store.backend.commit({ files: { "a.md": "a" }, message: "m", author: AUTHOR });
    expect(await readFile(join(root, "a.md"), "utf8")).toBe("a");
  });

  describe("a target path the pre-commit check could not read is never overwritten", () => {
    it("unreadable (chmod 000): the save is refused and the outside bytes stay", async () => {
      const root = await tmp();
      const { store } = await openAt(root, { scanner: createWorkingTreeScanner(), adoptThrottleMs: 60_000 });
      const m1 = await store.backend.commit({ files: { "a.md": "v1" }, message: "m1", author: AUTHOR });
      await writeFile(join(root, "a.md"), "outside");
      await chmod(join(root, "a.md"), 0o000);
      try {
        const err = await store.backend
          .commit({ files: { "a.md": "v2" }, message: "m2", author: AUTHOR })
          .catch((e: unknown) => e);
        // Not retryable: the same save fails the same way until the file is fixed.
        expect(err).toBeInstanceOf(StorePathRefusedError);
        expect((err as StorePathRefusedError).path).toBe("a.md");
        expect((err as Error).message).toContain('"a.md" in the workspace folder could not be read');
        expect(await store.backend.head()).toBe(m1);
      } finally {
        await chmod(join(root, "a.md"), 0o644);
      }
      expect(await readFile(join(root, "a.md"), "utf8")).toBe("outside");
    });

    it("too large to read: the save is refused and the outside bytes stay", async () => {
      const root = await tmp();
      const limits = { maxFiles: 100, maxFileBytes: 12, maxTotalBytes: 1_000_000 };
      const { store } = await openAt(root, { scanner: createWorkingTreeScanner(), adoptThrottleMs: 60_000, scanLimits: limits });
      const m1 = await store.backend.commit({ files: { "a.md": "v1" }, message: "m1", author: AUTHOR });
      const big = "outside bytes, far more than twelve";
      await writeFile(join(root, "a.md"), big);
      await expect(store.backend.commit({ files: { "a.md": "v2" }, message: "m2", author: AUTHOR })).rejects.toBeInstanceOf(
        StorePathRefusedError
      );
      expect(await store.backend.head()).toBe(m1);
      expect(await readFile(join(root, "a.md"), "utf8")).toBe(big);
    });

    it("a symlinked target: refused as standing (not retryable), the link's target untouched", async () => {
      const root = await tmp();
      const outside = await tmp();
      await writeFile(join(outside, "real.md"), "outside");
      await symlink(join(outside, "real.md"), join(root, "a.md"));
      const { store } = await openAt(root, { scanner: createWorkingTreeScanner(), adoptThrottleMs: 60_000 });
      const err = await store.backend
        .commit({ files: { "a.md": "v1" }, message: "m1", author: AUTHOR })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StorePathRefusedError);
      expect((err as StorePathRefusedError).code).toBe("store_path_refused");
      expect(await readFile(join(outside, "real.md"), "utf8")).toBe("outside");
    });

    it("a file that changed while it was read (readable now) stays the retryable busy refusal", async () => {
      const root = await tmp();
      const scanner = scriptedScanner();
      const { store } = await openAt(root, { scanner });
      await writeFile(join(root, "a.md"), "outside");
      scanner.pathQueue.push({ changes: [], complete: false, index: new Map(), skipped: [{ path: "a.md", reason: "unreadable" }] });
      await expect(store.backend.commit({ files: { "a.md": "a" }, message: "m", author: AUTHOR })).rejects.toBeInstanceOf(
        StoreBusyError
      );
      expect(await readFile(join(root, "a.md"), "utf8")).toBe("outside");
    });

    it("too large, but the bytes DraftMesh itself wrote: later saves and a delete go through", async () => {
      const root = await tmp();
      const limits = { maxFiles: 100, maxFileBytes: 12, maxTotalBytes: 1_000_000 };
      const { store } = await openAt(root, { scanner: createWorkingTreeScanner(), adoptThrottleMs: 60_000, scanLimits: limits });
      const big = "thirty-nine bytes written by DraftMesh!";
      await store.backend.commit({ files: { "a.md": big }, message: "m1", author: AUTHOR });
      await store.backend.commit({ files: { "a.md": `${big} again` }, message: "m2", author: AUTHOR });
      expect(await readFile(join(root, "a.md"), "utf8")).toBe(`${big} again`);
      await store.backend.commit({ files: {}, deletePaths: ["a.md"], message: "m3", author: AUTHOR });
      expect(await exists(join(root, "a.md"))).toBe(false);
    });

    it("dirty (full-scan path): an unreadable target still refuses the save", async () => {
      const root = await tmp();
      const scanner = createWorkingTreeScanner();
      let onDirty: (() => void) | null = null;
      scanner.watch = (_root, cb) => ((onDirty = cb), () => {});
      const { store } = await openAt(root, { scanner, adoptThrottleMs: 60_000 }, true);
      const m1 = await store.backend.commit({ files: { "a.md": "v1" }, message: "m1", author: AUTHOR });
      await writeFile(join(root, "a.md"), "outside");
      await chmod(join(root, "a.md"), 0o000);
      try {
        onDirty!();
        await expect(store.backend.commit({ files: { "a.md": "v2" }, message: "m2", author: AUTHOR })).rejects.toBeInstanceOf(
          StorePathRefusedError
        );
        expect(await store.backend.head()).toBe(m1);
      } finally {
        await chmod(join(root, "a.md"), 0o644);
      }
      expect(await readFile(join(root, "a.md"), "utf8")).toBe("outside");
    });
  });

  it("with no scanner nothing is adopted", async () => {
    const root = await tmp();
    await writeFile(join(root, "a.md"), "outside");
    const { store } = await openAt(root, { scanner: null, adoptThrottleMs: 0 });
    expect(await store.backend.head()).toBeNull();
  });

  it("a second store on the same folder in one process is refused (location_in_use)", async () => {
    const root = await tmp();
    await openAt(root, { scanner: null });
    await expect(openAt(root, { scanner: null })).rejects.toMatchObject({ reason: "location_in_use" });
  });

  it("a relative root is refused (misconfigured)", async () => {
    await expect(openAt("relative/dir", { scanner: null })).rejects.toMatchObject({ reason: "misconfigured" });
  });
});

describe("fs store — the workspace policy file is adopted like a document", () => {
  const POLICY = "draftmesh.policy.yml";
  const DENY = 'version: 1\nrules:\n  - paths: ["secret/**"]\n    actions: { read: deny }\n';

  it("a policy on disk at open, and every later edit or deletion of it, is what the head enforces", async () => {
    const { createBackendPolicyReader, createWorkspacePolicyCache } = await import("@draftmesh/engine/policy/policy-cache");
    const root = await tmp();
    await writeFile(join(root, POLICY), DENY);
    await mkdir(join(root, "secret"));
    await writeFile(join(root, "secret/a.md"), "# secret\n");
    const { store, notices } = await openAt(root, { scanner: createWorkingTreeScanner(), adoptThrottleMs: 0 });
    const b = store.backend;
    const cache = createWorkspacePolicyCache();
    const load = () => cache.load("ws", createBackendPolicyReader(b));

    // (1) Already on disk at open: enforced.
    const first = await load();
    expect(first.state).toBe("file");
    expect(first.text).toBe(DENY);

    // (2) Loosened on disk: the head moves and the new text is enforced.
    await writeFile(join(root, POLICY), "version: 1\nrules: []\n");
    const loosened = await load();
    expect(loosened.state).toBe("file");
    expect(loosened.text).toBe("version: 1\nrules: []\n");

    // Broken on disk: invalid, not the stale DENY text.
    await writeFile(join(root, POLICY), "version: 1\nrules: [\n");
    expect((await load()).state).toBe("invalid");

    // (3) A write whose base is the hash DraftMesh last saw is refused once the disk moved on.
    const seen = sha("version: 1\nrules: [\n");
    await writeFile(join(root, POLICY), DENY);
    await expect(
      b.commit({ files: { [POLICY]: "version: 1\nrules: []\n" }, message: "owner", author: AUTHOR, expectedDocuments: { [POLICY]: seen } })
    ).rejects.toBeInstanceOf(DocumentMovedError);
    expect(await readFile(join(root, POLICY), "utf8")).toBe(DENY);

    // Deleted on disk: no policy.
    await rm(join(root, POLICY));
    expect((await load()).state).toBe("none");

    // The policy file is not a document: no external-commit notice names it.
    expect(notices.flatMap((n) => n.paths)).not.toContain(POLICY);
  });
});
