// The adoption loop end to end: the real fs store (openFsStore — the real
// scanner, the watcher on by default), with the hosted DocStore
// (createBackendDocStore) on top. Disk wins: an outside edit, add or delete
// becomes a version by "filesystem"; DraftMesh's own writes never come back as one.
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VersionEntry } from "@draftmesh/engine/version/backend";
import type { DocPrincipal } from "@draftmesh/engine/docs/doc-store";
import { deriveAttribution } from "@draftmesh/engine/history/version-history";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import type { BackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import type { ExternalCommitNotice, OpenedStore } from "@draftmesh/store-kit";
import { FILESYSTEM_AUTHOR, openFsStore } from "@draftmesh/store-fs";

const PRINCIPAL: DocPrincipal = { principalId: "p-ada", displayName: "Ada", email: null, principalKind: "user" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const dirs: string[] = [];
const stores: OpenedStore[] = [];

beforeEach(() => {
  resetTipSnapshotCache();
  openNotices.length = 0;
});
afterEach(async () => {
  for (const s of stores.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "dm-fs-adoption-"));
  dirs.push(d);
  return d;
}

async function put(root: string, path: string, content: string): Promise<void> {
  const abs = join(root, ...path.split("/"));
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
}
const onDisk = (root: string, path: string) => readFile(join(root, ...path.split("/")), "utf8");

interface Opened {
  store: OpenedStore;
  docs: BackendDocStore;
  notices: ExternalCommitNotice[];
  logs: string[];
}

async function open(root: string, workspaceId = ulid()): Promise<Opened> {
  const notices: ExternalCommitNotice[] = [];
  const logs: string[] = [];
  const store = await openFsStore({
    root,
    durable: true,
    ctx: {
      workspaceId,
      workspaceName: "Adoption",
      env: {},
      log: (l) => logs.push(l),
      onExternalCommit: (n) => notices.push(n),
    },
  });
  stores.push(store);
  const docs = createBackendDocStore({
    backend: store.backend,
    maxDocumentBytes: 1_000_000,
    workspaceId,
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Web", email: "web@draftmesh.internal" },
  });
  // The open's own adoption (an import of what the folder held) is notified too; tests look at what comes after.
  openNotices.push(...notices.splice(0));
  return { store, docs, notices, logs };
}
const openNotices: ExternalCommitNotice[] = [];

async function entries(store: OpenedStore): Promise<VersionEntry[]> {
  return (await store.backend.log({ limit: 100 })).entries;
}

async function readText(docs: BackendDocStore, path: string): Promise<{ content: string; versionId: string }> {
  const r = await docs.read(path);
  if (!r.ok || r.value.encoding !== "text") throw new Error(`read ${path}: ${JSON.stringify(r)}`);
  return { content: r.value.content, versionId: r.value.versionId };
}

const byFilesystem = (e: VersionEntry) => e.authorEmail === FILESYSTEM_AUTHOR.email;

describe("fs adoption — outside edits become versions by filesystem", () => {
  it("opening a folder with 3 docs makes one import commit by filesystem; the DocStore lists and reads them", async () => {
    const root = await tmp();
    await put(root, "a.md", "# A\n");
    await put(root, "b.md", "# B\n");
    await put(root, "notes/c.md", "# C\n");
    await put(root, "src/main.ts", "code\n");
    const { store, docs } = await open(root);
    const log = await entries(store);
    expect(log).toHaveLength(1);
    expect(log[0]!.authorName).toBe("filesystem");
    expect(log[0]!.authorEmail).toBe("filesystem@draftmesh.device");
    expect(log[0]!.kind).toBe("import");
    expect(openNotices.splice(0)).toEqual([
      { versionId: log[0]!.id, paths: ["a.md", "b.md", "notes/c.md"], createdPaths: ["a.md", "b.md", "notes/c.md"], deletedPaths: [] },
    ]);
    const list = await docs.list({ pageSize: 50, cursor: null });
    expect(list.ok && list.value.docs.map((i) => i.path).sort()).toEqual(["a.md", "b.md", "notes/c.md"]);
    expect((await readText(docs, "notes/c.md")).content).toBe("# C\n");
  });

  it("an edit on disk is adopted by the watcher within 3 s; the previous version still reads the old bytes", async () => {
    const root = await tmp();
    await put(root, "a.md", "first\n");
    const { store, docs, notices } = await open(root);
    const v1 = (await readText(docs, "a.md")).versionId;
    await sleep(300); // let the open settle before the outside edit
    await put(root, "a.md", "second, from another editor\n");
    // No reads in between: the watcher alone must get it recorded.
    await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 3000, interval: 25 });
    expect(notices[0]).toMatchObject({ paths: ["a.md"], createdPaths: [], deletedPaths: [] });
    const head = (await entries(store))[0]!;
    expect(head.id).toBe(notices[0]!.versionId);
    expect(head.kind).toBe("save");
    expect(head.authorEmail).toBe("filesystem@draftmesh.device");
    expect(deriveAttribution(head.authorEmail).attribution).toBe("disk");
    const now = await readText(docs, "a.md");
    expect(now.content).toBe("second, from another editor\n");
    expect(now.versionId).toBe(head.id);
    const old = await docs.readVersion("a.md", v1);
    expect(old.ok && old.value.encoding === "text" && old.value.content).toBe("first\n");
  });

  it("a stale web save after a disk edit is refused as document_moved and the disk bytes are kept", async () => {
    const root = await tmp();
    await put(root, "a.md", "v1\n");
    const { docs } = await open(root);
    const v1 = (await readText(docs, "a.md")).versionId;
    await put(root, "a.md", "edited on disk\n");
    const saved = await docs.save("a.md", { content: "web edit on v1\n", baseVersionId: v1 }, PRINCIPAL);
    expect(saved.ok).toBe(false);
    if (saved.ok) return;
    expect(saved.error.code).toBe("precondition_failed");
    expect(saved.error.staleReason).toBe("document_moved");
    expect(await onDisk(root, "a.md")).toBe("edited on disk\n");
    expect((await readText(docs, "a.md")).content).toBe("edited on disk\n");
  });

  it("an editor-style atomic save (temp file renamed over the doc) is exactly one adopted version", async () => {
    const root = await tmp();
    await put(root, "x.md", "before\n");
    const { store, notices } = await open(root);
    await sleep(300);
    const before = (await entries(store)).length;
    await writeFile(join(root, ".x.md.tmp"), "after the atomic save\n");
    await rename(join(root, ".x.md.tmp"), join(root, "x.md"));
    await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 3000, interval: 25 });
    await sleep(1000); // any second adoption would land in here
    const log = await entries(store);
    expect(log.length - before).toBe(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]!.paths).toEqual(["x.md"]);
  });

  it("a delete on disk becomes a delete commit and the doc is in the deleted list", async () => {
    const root = await tmp();
    await put(root, "keep.md", "keep\n");
    await put(root, "drop.md", "drop\n");
    const { store, docs, notices } = await open(root);
    await sleep(300);
    await unlink(join(root, "drop.md"));
    await vi.waitFor(() => expect(notices).toHaveLength(1), { timeout: 3000, interval: 25 });
    expect(notices[0]).toMatchObject({ paths: ["drop.md"], createdPaths: [], deletedPaths: ["drop.md"] });
    const head = (await entries(store))[0]!;
    expect(head.kind).toBe("delete");
    expect(byFilesystem(head)).toBe(true);
    const deleted = await docs.listDeleted!({ pageSize: 10, cursor: null });
    expect(deleted.ok && deleted.value.items.map((i) => i.path)).toEqual(["drop.md"]);
    const read = await docs.read("drop.md");
    expect(read.ok).toBe(false);
  });

  it("a DraftMesh save writes the file and is never adopted back as a filesystem commit", async () => {
    const root = await tmp();
    await put(root, "a.md", "one\n");
    const { store, docs, notices } = await open(root);
    const v1 = (await readText(docs, "a.md")).versionId;
    const saved = await docs.save("a.md", { content: "two, from the web\n", baseVersionId: v1 }, PRINCIPAL);
    expect(saved.ok).toBe(true);
    expect(await onDisk(root, "a.md")).toBe("two, from the web\n");
    const created = await docs.save("new/b.md", { content: "created on the web\n", baseVersionId: "" }, PRINCIPAL);
    expect(created.ok).toBe(true);
    expect(await onDisk(root, "new/b.md")).toBe("created on the web\n");
    await sleep(1500);
    const log = await entries(store);
    expect(log.filter(byFilesystem)).toHaveLength(1); // the open's import only
    expect(byFilesystem(log[0]!)).toBe(false);
    expect(notices).toHaveLength(0);
  });

  it("a folder with node_modules/ (2,000 .md files) is not scanned into the workspace", async () => {
    const root = await tmp();
    await put(root, "README.md", "# project\n");
    const vendored = join(root, "node_modules", "some-pkg", "docs");
    await mkdir(vendored, { recursive: true });
    await Promise.all(Array.from({ length: 2000 }, (_, i) => writeFile(join(vendored, `page-${i}.md`), `vendored ${i}\n`)));
    const { store, docs } = await open(root);
    const list = await docs.list({ pageSize: 100, cursor: null });
    expect(list.ok && list.value.docs.map((i) => i.path)).toEqual(["README.md"]);
    expect(Object.keys(await store.backend.snapshot("main"))).toEqual(["README.md"]);
  });

  it("an edit made while the store was closed is adopted at the next open", async () => {
    const root = await tmp();
    const ws = ulid();
    await put(root, "a.md", "before closing\n");
    const first = await open(root, ws);
    const v1 = (await readText(first.docs, "a.md")).versionId;
    await first.store.close();
    await put(root, "a.md", "edited while closed\n");
    await put(root, "added.md", "added while closed\n");
    resetTipSnapshotCache();
    openNotices.length = 0;
    const second = await open(root, ws);
    const head = (await entries(second.store))[0]!;
    expect(byFilesystem(head)).toBe(true);
    expect(head.kind).toBe("save");
    expect(openNotices).toEqual([
      { versionId: head.id, paths: ["a.md", "added.md"], createdPaths: ["added.md"], deletedPaths: [] },
    ]);
    expect((await readText(second.docs, "a.md")).content).toBe("edited while closed\n");
    expect((await readText(second.docs, "added.md")).content).toBe("added while closed\n");
    const old = await second.docs.readVersion("a.md", v1);
    expect(old.ok && old.value.encoding === "text" && old.value.content).toBe("before closing\n");
  });

  it("a doc replaced by a folder of the same name on disk is adopted (file → folder)", async () => {
    const root = await tmp();
    await put(root, "x.md", "a file\n");
    const { store, docs } = await open(root);
    await sleep(300);
    await unlink(join(root, "x.md"));
    await put(root, "x.md/y.md", "now inside a folder\n");
    await vi.waitFor(
      async () => {
        resetTipSnapshotCache();
        expect((await readText(docs, "x.md/y.md")).content).toBe("now inside a folder\n");
      },
      { timeout: 3000, interval: 50 }
    );
    expect(Object.keys(await store.backend.snapshot("main"))).toEqual(["x.md/y.md"]);
  });
});
