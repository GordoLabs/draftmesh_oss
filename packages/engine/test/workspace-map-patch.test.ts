/**
 * Issue #1634: the save-time patch of the workspace map (`patchWorkspaceMapEntries`).
 *
 * A fake versioned source (each write is a new version; a blob oid is the
 * sha256 of the bytes) lets these cases hold a read open while something
 * else writes the map — the concurrency and ordering properties the patch
 * must keep. The real store and the cloud tap are driven in
 * test/server/map-commit-tap.test.ts.
 */
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { DocListPage } from "@draftmesh/contracts";
import { getCount } from "@draftmesh/platform/obs/metrics";
import {
  createMemoryWorkspaceMapStore,
  decorateDocListPage,
  describeDoc,
  patchWorkspaceMapEntries,
  refreshWorkspaceMap,
  withoutWorkspaceMapEntries,
  type MapPatchSource,
  type MapSweepSource,
  type StoredWorkspaceMap,
  type WorkspaceMapStore,
} from "../src/docs/workspace-map.js";
import type { DocResult, ReadResult } from "../src/docs/doc-store.js";

const WS = "ws-1634";
const AUTHOR = { author: "Describer", principalKind: "user" as const };

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** A tiny versioned workspace: every `write` is a new version. */
function versioned(initial: Record<string, string>) {
  const versions: Map<string, string>[] = [new Map(Object.entries(initial))];
  const head = (): Map<string, string> => versions[versions.length - 1]!;
  const at = (versionId?: string): Map<string, string> | undefined =>
    versionId === undefined ? head() : versions[Number(versionId.slice(1))];
  /** The NEXT read of a path, parked by `holdRead` until released. */
  const held = new Map<string, { gate: Promise<void>; reached: () => void }>();
  let failRead: string | null = null;
  /** One-shot hooks around the sweep's listing snapshot (`onceBeforeList` / `onceAfterList`). */
  let beforeList: (() => Promise<void>) | null = null;
  let afterList: (() => Promise<void>) | null = null;

  const readNow = (path: string): DocResult<ReadResult> => {
    const content = head().get(path);
    if (content === undefined) return { ok: false, error: { code: "not_found" } };
    return {
      ok: true,
      value: {
        encoding: "text",
        path,
        content,
        markers: [],
        degradedCount: 0,
        duplicateIdCount: 0,
        versionId: `v${versions.length - 1}`,
        contentHash: `sha256:${sha(content.replace(/<!--[^]*?-->/gu, ""))}`,
      },
    };
  };

  const source: MapPatchSource & MapSweepSource = {
    async list() {
      return {
        ok: true,
        value: { docs: [...head().entries()].map(([path, c]) => ({ path, byteSize: c.length })), nextCursor: null },
      };
    },
    async listAll() {
      if (beforeList !== null) {
        const fn = beforeList;
        beforeList = null;
        await fn();
      }
      // The snapshot is the head as it is NOW; `afterList` runs after it is
      // taken and before the listing returns.
      const value = [...head().entries()].map(([path, c]) => ({ path, byteSize: c.length, blobOid: sha(c) }));
      if (afterList !== null) {
        const fn = afterList;
        afterList = null;
        await fn();
      }
      return { ok: true, value };
    },
    async read(path) {
      if (failRead === path) return { ok: false, error: { code: "server_error" } };
      // Resolve the version BEFORE waiting: a held read returns the bytes it
      // started on, as a real read of one blob at one head does.
      const result = readNow(path);
      const parked = held.get(path);
      if (parked !== undefined) {
        held.delete(path);
        parked.reached();
        await parked.gate;
      }
      return result;
    },
    async blobOid(path, versionId) {
      const content = at(versionId)?.get(path);
      return content === undefined ? null : sha(content);
    },
  };

  return {
    source,
    write(path: string, content: string | null): void {
      const next = new Map(head());
      if (content === null) next.delete(path);
      else next.set(path, content);
      versions.push(next);
    },
    /** Park the next read of `path`: `reached` resolves once it has its bytes, `release` lets it return. */
    holdRead(path: string): { reached: Promise<void>; release: () => void } {
      let release!: () => void;
      let reached!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const reachedP = new Promise<void>((resolve) => (reached = resolve));
      held.set(path, { gate, reached });
      return { reached: reachedP, release };
    },
    /** Run `fn` inside the next sweep's listing, before its snapshot is taken. */
    onceBeforeList(fn: () => Promise<void>): void {
      beforeList = fn;
    },
    /** Run `fn` inside the next sweep's listing, after its snapshot is taken. */
    onceAfterList(fn: () => Promise<void>): void {
      afterList = fn;
    },
    failReadsOf(path: string | null): void {
      failRead = path;
    },
    readNow,
  };
}

/** A store recording every save. */
function recordingStore(): WorkspaceMapStore & { saves: StoredWorkspaceMap[]; failSaves: boolean } {
  const inner = createMemoryWorkspaceMapStore();
  const store = {
    saves: [] as StoredWorkspaceMap[],
    failSaves: false,
    load: (ws: string) => inner.load(ws),
    async save(ws: string, map: StoredWorkspaceMap) {
      if (store.failSaves) throw new Error("save failed");
      store.saves.push(map);
      await inner.save(ws, map);
    },
  };
  return store;
}

async function heldMap(files: Record<string, string>) {
  const ws = versioned(files);
  const store = recordingStore();
  const built = await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
  expect(built.ok).toBe(true);
  store.saves.length = 0;
  return { ws, store };
}

const SEED = {
  "a.md": "# Alpha\n\nAlpha is the first document in this workspace and says so plainly.\n",
  "b.md": "# Beta\n\nBeta is the second document in this workspace and says so plainly.\n",
};

describe("patchWorkspaceMapEntries (#1634)", () => {
  it("does nothing — no read, no write — when no map is held for the workspace", async () => {
    const ws = versioned(SEED);
    const store = recordingStore();
    let reads = 0;
    const source: MapPatchSource = {
      read: async (p) => {
        reads += 1;
        return ws.source.read(p);
      },
      blobOid: ws.source.blobOid,
    };
    const result = await patchWorkspaceMapEntries(source, { workspaceId: WS, store, paths: ["a.md"] });
    expect(result.held).toBe(false);
    expect(reads).toBe(0);
    expect(store.saves).toEqual([]);
    expect(await store.load(WS)).toBeNull();
  });

  it("patches only the named entry's title, and the next sweep re-extracts exactly that document, keeping the title", async () => {
    const { ws, store } = await heldMap(SEED);
    const before = (await store.load(WS))!;
    ws.write("a.md", "# Alpha, renamed in prose\n\nAlpha is still first.\n");

    const result = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    expect(result.patched).toEqual(["a.md"]);
    const after = (await store.load(WS))!;
    expect(after.docs["a.md"]?.title).toBe("Alpha, renamed in prose");
    // The other entry is the very object it was: patched, never rebuilt.
    expect(after.docs["b.md"]).toBe(before.docs["b.md"]);

    // Only the title moved: the summary and outline wait for the next map
    // read, which re-extracts a.md (and only a.md) in full.
    expect(after.docs["a.md"]?.summary).toBe(before.docs["a.md"]?.summary);
    const reads: string[] = [];
    const spy: MapSweepSource = { ...ws.source, read: async (p) => (reads.push(p), ws.source.read(p)) };
    await refreshWorkspaceMap(spy, { workspaceId: WS, store });
    expect(reads).toEqual(["a.md"]);
    const swept = (await store.load(WS))!;
    expect(swept.docs["a.md"]?.title).toBe("Alpha, renamed in prose");
    expect(swept.docs["a.md"]?.summary).toMatch(/^Alpha is still first/);
  });

  it("writes nothing for a body-only edit: one load, one read, the heading scan — no lock, no save", async () => {
    const { ws, store } = await heldMap(SEED);
    let loads = 0;
    let oidAsks = 0;
    const counted: WorkspaceMapStore = { load: async (w) => ((loads += 1), store.load(w)), save: store.save };
    const source: MapPatchSource = {
      read: ws.source.read,
      blobOid: async (p, v) => ((oidAsks += 1), ws.source.blobOid(p, v)),
    };
    ws.write("a.md", `${SEED["a.md"]}\nOne more sentence typed in the body.\n`);
    const result = await patchWorkspaceMapEntries(source, { workspaceId: WS, store: counted, paths: ["a.md"] });
    expect(result.patched).toEqual([]);
    expect(loads).toBe(1);
    expect(oidAsks).toBe(0);
    expect(store.saves).toEqual([]);
  });

  it("adds an entry for a new document and drops one for a deleted document", async () => {
    const { ws, store } = await heldMap(SEED);
    ws.write("c.md", "# Gamma\n");
    ws.write("b.md", null);
    const result = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["c.md", "b.md"] });
    expect(result.patched).toEqual(["c.md"]);
    expect(result.removed).toEqual(["b.md"]);
    const after = (await store.load(WS))!;
    expect(after.docs["c.md"]?.title).toBe("Gamma");
    expect(after.docs["b.md"]).toBeUndefined();
  });

  it("extracts nothing and writes nothing for a marker-only write", async () => {
    const { ws, store } = await heldMap(SEED);
    ws.write("a.md", `${SEED["a.md"]}<!-- @draftmesh{"id":"m1"} -->`);
    const extracted = getCount("docs.map.doc_links_extracted");
    const result = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    expect(getCount("docs.map.doc_links_extracted")).toBe(extracted);
    expect(result.skipped).toEqual(["a.md"]);
    expect(store.saves).toEqual([]);
  });

  it("leaves the entry untouched when the read fails — never a basename over a real title", async () => {
    const { ws, store } = await heldMap(SEED);
    ws.write("a.md", "# Alpha two\n");
    ws.failReadsOf("a.md");
    const result = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    expect(result.skipped).toEqual(["a.md"]);
    expect(store.saves).toEqual([]);
    expect((await store.load(WS))!.docs["a.md"]?.title).toBe("Alpha");
  });

  it("leaves the entry untouched when the oid cannot be resolved, and survives a failed save", async () => {
    const { ws, store } = await heldMap(SEED);
    ws.write("a.md", "# Alpha two\n");
    const throwing: MapPatchSource = {
      read: ws.source.read,
      blobOid: async () => {
        throw new Error("boom");
      },
    };
    const result = await patchWorkspaceMapEntries(throwing, { workspaceId: WS, store, paths: ["a.md"] });
    expect(result.skipped).toEqual(["a.md"]);
    expect((await store.load(WS))!.docs["a.md"]?.title).toBe("Alpha");

    store.failSaves = true;
    const failed = getCount("docs.map.save_failed");
    const saved = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    expect(saved.saved).toBe(false);
    expect(getCount("docs.map.save_failed")).toBe(failed + 1);
    expect((await store.load(WS))!.docs["a.md"]?.title).toBe("Alpha");
  });

  it("keeps an entry and a contributed line written while its reads were in flight", async () => {
    const { ws, store } = await heldMap(SEED);
    ws.write("a.md", "# Alpha two\n\nAlpha moved on.\n");
    const { reached, release } = ws.holdRead("a.md");
    const patching = patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    await reached;

    // Meanwhile: a describe on b.md AND on a.md itself, and another commit's
    // patch adding c.md — each writing the map while a.md's read is held.
    const bHash = ws.readNow("b.md");
    const aHash = ws.readNow("a.md");
    if (!bHash.ok || !aHash.ok) throw new Error("read");
    const described = await describeDoc(
      ws.source,
      { path: "b.md", contentHash: bHash.value.contentHash, summary: "Beta, in a line." },
      { workspaceId: WS, store, author: AUTHOR }
    );
    expect(described.ok).toBe(true);
    ws.write("c.md", "# Gamma\n");
    await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["c.md"] });
    const describedA = await describeDoc(
      ws.source,
      { path: "a.md", contentHash: aHash.value.contentHash, summary: "Alpha, in a line." },
      { workspaceId: WS, store, author: AUTHOR }
    );
    expect(describedA.ok).toBe(true);

    release();
    const result = await patching;
    expect(result.patched).toEqual(["a.md"]);
    const after = (await store.load(WS))!;
    expect(after.docs["a.md"]?.title).toBe("Alpha two");
    expect(after.docs["a.md"]?.contributed?.summary).toBe("Alpha, in a line.");
    expect(after.docs["b.md"]?.contributed?.summary).toBe("Beta, in a line.");
    expect(after.docs["c.md"]?.title).toBe("Gamma");
  });

  it("never lets an out-of-order patch regress a newer entry, and a duplicate writes nothing", async () => {
    const { ws, store } = await heldMap(SEED);
    ws.write("a.md", "# Alpha one\n");
    const { reached, release } = ws.holdRead("a.md");
    // The first commit's patch reads v1 and stalls there...
    const stale = patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    await reached;
    ws.write("a.md", "# Alpha two\n");
    // ...while the second commit's patch lands first, with v2.
    const fresh = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    expect(fresh.patched).toEqual(["a.md"]);
    // Now the stale one finishes: its read is no longer the head's.
    release();
    const late = await stale;
    expect(late.patched).toEqual([]);
    expect((await store.load(WS))!.docs["a.md"]?.title).toBe("Alpha two");

    // A duplicate of the latest patch: nothing to write.
    store.saves.length = 0;
    const duplicate = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    expect(duplicate.patched).toEqual([]);
    expect(store.saves).toEqual([]);
  });

  it("caps one patch at maxPaths and leaves the rest to the sweep", async () => {
    const { ws, store } = await heldMap(SEED);
    const paths: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ws.write(`n${i}.md`, `# Note ${i}\n`);
      paths.push(`n${i}.md`);
    }
    const result = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths, maxPaths: 3 });
    expect(result.patched).toEqual(["n0.md", "n1.md", "n2.md"]);
    expect(result.overflow).toBe(2);
    const after = (await store.load(WS))!;
    expect(after.docs["n3.md"]).toBeUndefined();
  });

  it("leaves a document over maxDocBytes to the sweep", async () => {
    const { ws, store } = await heldMap(SEED);
    ws.write("a.md", `# Alpha big\n\n${"x".repeat(200)}\n`);
    const result = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"], maxDocBytes: 100 });
    expect(result.skipped).toEqual(["a.md"]);
    expect((await store.load(WS))!.docs["a.md"]?.title).toBe("Alpha");
  });

  it("moves a renamed document's contributed line with its entry", async () => {
    const { ws, store } = await heldMap(SEED);
    const read = ws.readNow("a.md");
    if (!read.ok) throw new Error("read");
    await describeDoc(
      ws.source,
      { path: "a.md", contentHash: read.value.contentHash, summary: "Alpha, in a line." },
      { workspaceId: WS, store, author: AUTHOR }
    );
    ws.write("docs/a.md", SEED["a.md"]);
    ws.write("a.md", null);
    const result = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["docs/a.md", "a.md"] });
    expect(result.patched).toEqual(["docs/a.md"]);
    expect(result.removed).toEqual(["a.md"]);
    const after = (await store.load(WS))!;
    expect(after.docs["docs/a.md"]?.title).toBe("Alpha");
    expect(after.docs["docs/a.md"]?.contributed?.summary).toBe("Alpha, in a line.");
  });
});

describe("a patched title is never taken for extracted facts (#1634)", () => {
  it("a retitled entry is re-extracted even when the bytes return to the ones it was stamped from", async () => {
    const { ws, store } = await heldMap(SEED);
    const stamped = (await store.load(WS))!.docs["a.md"]!;
    ws.write("a.md", "# Alpha two\n\nAlpha moved on.\n");
    await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    const retitled = (await store.load(WS))!.docs["a.md"]!;
    expect(retitled.title).toBe("Alpha two");
    // No reuse key survives the title write: neither of the sweep's reuse
    // branches can match it.
    expect(retitled.blobOid).toBeUndefined();
    expect(retitled.sourceHash).toBeUndefined();
    expect(retitled.modifiedAt).toBeUndefined();
    expect(retitled.extraction).toBe(stamped.extraction);

    // The document goes back to the EXACT bytes the old stamps described, and
    // that commit's patch never ran (dropped, superseded, over a cap). Had the
    // stamps been kept, the sweep would reuse the entry by oid and serve
    // "Alpha two" for bytes whose H1 is "Alpha".
    ws.write("a.md", SEED["a.md"]);
    const reads: string[] = [];
    const extracted = getCount("docs.map.doc_links_extracted");
    const spy: MapSweepSource = { ...ws.source, read: async (p) => (reads.push(p), ws.source.read(p)) };
    await refreshWorkspaceMap(spy, { workspaceId: WS, store });
    expect(reads).toEqual(["a.md"]);
    expect(getCount("docs.map.doc_links_extracted")).toBe(extracted + 1);
    const swept = (await store.load(WS))!.docs["a.md"]!;
    expect(swept.title).toBe("Alpha");
    expect(swept.blobOid).toBe(stamped.blobOid);
  });

  it("a new document's title-only entry carries no extraction stamp, and the next sweep extracts it", async () => {
    const { ws, store } = await heldMap(SEED);
    ws.write("c.md", "# Gamma\n\nGamma is the third document in this workspace, said plainly.\n");
    await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["c.md"] });
    const entry = (await store.load(WS))!.docs["c.md"]!;
    expect(entry).toMatchObject({ title: "Gamma", summary: "", summarySource: "none", headings: [] });
    expect(entry.extraction).toBeUndefined();
    expect(entry.blobOid).toBeUndefined();
    expect(entry.sourceHash).toBeUndefined();

    const reads: string[] = [];
    const spy: MapSweepSource = { ...ws.source, read: async (p) => (reads.push(p), ws.source.read(p)) };
    await refreshWorkspaceMap(spy, { workspaceId: WS, store });
    expect(reads).toEqual(["c.md"]);
    const swept = (await store.load(WS))!.docs["c.md"]!;
    expect(swept.title).toBe("Gamma");
    expect(swept.summarySource).not.toBe("none");
    expect(swept.extraction).toBeDefined();
    expect(swept.blobOid).toBeDefined();
  });

  it("derives the title with no link or table pass: a 2,000-row table document is retitled, never extracted", async () => {
    let table = "# Tracker\n\nA lead paragraph that is long enough to be a real strong lead sentence here.\n\n| id | name | status | notes |\n|---|---|---|---|\n";
    for (let i = 0; i < 2000; i += 1) table += `| R-${i} | Row ${i} | open | see [doc](a/b-${i}.md) |\n`;
    const { ws, store } = await heldMap(SEED);
    ws.write("t.md", table);
    ws.write("a.md", table.replace("# Tracker", "# Alpha tracker"));
    const extracted = getCount("docs.map.doc_links_extracted");
    const result = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["t.md", "a.md"] });
    expect(getCount("docs.map.doc_links_extracted")).toBe(extracted);
    expect(result.patched).toEqual(["t.md", "a.md"]);
    const after = (await store.load(WS))!;
    expect(after.docs["t.md"]?.title).toBe("Tracker");
    expect(after.docs["a.md"]?.title).toBe("Alpha tracker");
  });

  it("drops the entry of a deleted binary document", async () => {
    const ws = versioned(SEED);
    const bin = new Map<string, string>([["deck.pptx", "oid-1"]]);
    const source: MapPatchSource & MapSweepSource = {
      ...ws.source,
      async listAll() {
        const base = await ws.source.listAll!();
        if (!base.ok) return base;
        return { ok: true, value: [...base.value, ...[...bin].map(([path, blobOid]) => ({ path, blobOid }))] };
      },
      async blobOid(path, v) {
        if (path.endsWith(".pptx")) return bin.get(path) ?? null;
        return ws.source.blobOid(path, v);
      },
    };
    const store = recordingStore();
    await refreshWorkspaceMap(source, { workspaceId: WS, store });
    expect((await store.load(WS))!.docs["deck.pptx"]).toBeDefined();
    bin.delete("deck.pptx");
    const result = await patchWorkspaceMapEntries(source, { workspaceId: WS, store, paths: ["deck.pptx"] });
    expect(result.removed).toEqual(["deck.pptx"]);
    expect((await store.load(WS))!.docs["deck.pptx"]).toBeUndefined();
  });

  it("survives a commit naming 200,000 paths: the first is patched, the rest counted", async () => {
    const { ws, store } = await heldMap(SEED);
    ws.write("a.md", "# Alpha two\n");
    const paths = ["a.md"];
    for (let i = 0; i < 200_000; i += 1) paths.push(`imp/f${i}.md`);
    const result = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths, maxPaths: 1 });
    expect(result.patched).toEqual(["a.md"]);
    expect(result.overflow).toBe(200_000);
  });
});

describe("a map read publishing while the patch writes (#1634)", () => {
  it("keeps a new document's entry and the line describeDoc answered ok for it", async () => {
    const ws = versioned({ "a.md": SEED["a.md"] });
    const store = recordingStore();
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    // Make the next sweep read a.md, and hold it there: it has listed already.
    ws.write("a.md", `${SEED["a.md"]}!\n`);
    const { reached, release } = ws.holdRead("a.md");
    const sweep = refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    await reached;

    ws.write("new.md", "# Brand new\n\nA new document created while a map read was in flight elsewhere.\n");
    const patched = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["new.md"] });
    expect(patched.patched).toEqual(["new.md"]);
    const read = ws.readNow("new.md");
    if (!read.ok) throw new Error("read");
    const described = await describeDoc(
      ws.source,
      { path: "new.md", contentHash: read.value.contentHash, summary: "What the new document is for." },
      { workspaceId: WS, store, author: AUTHOR }
    );
    expect(described.ok).toBe(true);

    release();
    await sweep;
    const after = (await store.load(WS))!;
    expect(after.docs["new.md"]?.title).toBe("Brand new");
    expect(after.docs["new.md"]?.contributed?.summary).toBe("What the new document is for.");

    // The next map read extracts it in full and the line still shows.
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    const next = (await store.load(WS))!.docs["new.md"]!;
    expect(next.extraction).toBeDefined();
    expect(next.contributed?.summary).toBe("What the new document is for.");
    expect(next.contributed?.contentHash).toBe(next.contentHash);
  });

  it("does not put an old title back over the patch's", async () => {
    const ws = versioned({
      "a.md": "# Old title\n\nAlpha is the first document in this workspace and says so plainly.\n",
      "b.md": SEED["b.md"],
    });
    const store = recordingStore();
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    ws.write("b.md", `${SEED["b.md"]}!\n`);
    const { reached, release } = ws.holdRead("b.md");
    // This sweep lists before the rename and reuses a.md's old entry by oid.
    const sweep = refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    await reached;
    ws.write("a.md", "# New title\n\nAlpha is the first document in this workspace and says so plainly.\n");
    await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    expect((await store.load(WS))!.docs["a.md"]?.title).toBe("New title");
    release();
    await sweep;
    expect((await store.load(WS))!.docs["a.md"]?.title).toBe("New title");
    // And the next map read, listing the new bytes, extracts and agrees.
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    const next = (await store.load(WS))!.docs["a.md"]!;
    expect(next.title).toBe("New title");
    expect(next.blobOid).toBeDefined();
  });

  it("does not put back an entry the patch dropped for a deleted document", async () => {
    const ws = versioned(SEED);
    const store = recordingStore();
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    ws.write("b.md", `${SEED["b.md"]}!\n`);
    const { reached, release } = ws.holdRead("b.md");
    const sweep = refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    await reached;
    ws.write("a.md", null);
    await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["a.md"] });
    release();
    await sweep;
    expect((await store.load(WS))!.docs["a.md"]).toBeUndefined();
  });
});

describe("the sweep loads `prior` before it lists (#1634)", () => {
  const NEW = "# Brand new\n\nA new document created while a map read was listing.\n";

  async function createPatchDescribe(
    ws: ReturnType<typeof versioned>,
    store: WorkspaceMapStore,
    path: string,
    content: string
  ): Promise<void> {
    ws.write(path, content);
    const patched = await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: [path] });
    expect(patched.patched).toEqual([path]);
    const read = ws.readNow(path);
    if (!read.ok) throw new Error("read");
    const described = await describeDoc(
      ws.source,
      { path, contentHash: read.value.contentHash, summary: "LINE" },
      { workspaceId: WS, store, author: AUTHOR }
    );
    expect(described.ok).toBe(true);
  }

  it("keeps a document created, titled and described after the listing snapshot (the round-2 race)", async () => {
    const ws = versioned({ "a.md": SEED["a.md"] });
    const store = recordingStore();
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    ws.onceAfterList(() => createPatchDescribe(ws, store, "new.md", NEW));
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    const after = (await store.load(WS))!.docs["new.md"];
    expect(after?.title).toBe("Brand new");
    expect(after?.contributed?.summary).toBe("LINE");
    // The next map read lists it, extracts it in full, and the line stays.
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    const next = (await store.load(WS))!.docs["new.md"];
    expect(next?.extraction).toBeDefined();
    expect(next?.contributed?.summary).toBe("LINE");
  });

  it("window 1 — created after the load, before the listing: listed and extracted, the line kept", async () => {
    const ws = versioned({ "a.md": SEED["a.md"] });
    const store = recordingStore();
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    ws.onceBeforeList(() => createPatchDescribe(ws, store, "new.md", NEW));
    const res = await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    expect(res.ok && res.value.listed.has("new.md")).toBe(true);
    const after = (await store.load(WS))!.docs["new.md"];
    expect(after?.title).toBe("Brand new");
    expect(after?.extraction).toBeDefined();
    expect(after?.blobOid).toBeDefined();
    expect(after?.contributed?.summary).toBe("LINE");
  });

  it("window 2 — deleted after the load, before the listing: pruned, and not resurrected", async () => {
    for (const withPatch of [true, false]) {
      const ws = versioned(SEED);
      const store = recordingStore();
      await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
      ws.onceBeforeList(async () => {
        ws.write("b.md", null);
        if (withPatch) await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["b.md"] });
      });
      const res = await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
      expect(res.ok && res.value.listed.has("b.md")).toBe(false);
      expect((await store.load(WS))!.docs["b.md"]).toBeUndefined();
      await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
      expect((await store.load(WS))!.docs["b.md"]).toBeUndefined();
    }
  });

  it("window 3 — deleted and re-created after the load, before the listing: the new bytes are extracted", async () => {
    const ws = versioned(SEED);
    const store = recordingStore();
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    ws.onceBeforeList(async () => {
      ws.write("b.md", null);
      await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["b.md"] });
      ws.write("b.md", "# Beta reborn\n\nBeta came back as a different document with different words in it.\n");
      await patchWorkspaceMapEntries(ws.source, { workspaceId: WS, store, paths: ["b.md"] });
    });
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    const after = (await store.load(WS))!.docs["b.md"]!;
    expect(after.title).toBe("Beta reborn");
    expect(after.extraction).toBeDefined();
    expect(after.summary).toMatch(/^Beta came back/);
    expect(after.blobOid).toBe(sha("# Beta reborn\n\nBeta came back as a different document with different words in it.\n"));
  });
});

// Issue #1713 (review): a publish must never ADD an entry for a document that
// is gone from the head. The #1634 rule above keeps a dropped entry dropped
// only when a stored map and `prior` can show the drop; with no stored map (a
// cold build, or a row a takedown removed) or a document created after the
// load, a sweep parked on a read published a removed document's title and
// summary from its older listing.
describe("a publish never adds an entry for a document removed since its listing (#1713)", () => {
  /** `ws.source`, counting its listings. */
  function counted(ws: ReturnType<typeof versioned>) {
    const calls = { listings: 0 };
    const source: MapSweepSource = {
      list: (query) => ws.source.list(query),
      listAll: () => {
        calls.listings += 1;
        return ws.source.listAll!();
      },
      read: (path, opts) => ws.source.read(path, opts),
    };
    return { source, calls };
  }

  it("a cold build: the document removed after the listing is not published, and nothing of it is stored", async () => {
    const ws = versioned(SEED);
    const store = recordingStore();
    const dropsBefore = getCount("docs.map.publish_dropped_gone");
    ws.onceAfterList(async () => ws.write("a.md", null));
    const res = await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    if (!res.ok) throw new Error("refresh");
    expect(Object.keys(res.value.map.docs)).toEqual(["b.md"]);
    expect(Object.keys((await store.load(WS))!.docs)).toEqual(["b.md"]);
    expect(JSON.stringify(store.saves)).not.toContain("Alpha");
    expect(getCount("docs.map.publish_dropped_gone")).toBe(dropsBefore + 1);
  });

  it("a document created after the load, listed, then removed while the sweep read it", async () => {
    const { ws, store } = await heldMap({ "a.md": SEED["a.md"] });
    const NEW = "# Brand new\n\nA new document that is removed again before the map read publishes.\n";
    ws.onceBeforeList(async () => ws.write("new.md", NEW));
    const { reached, release } = ws.holdRead("new.md");
    const sweep = refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    await reached;
    ws.write("new.md", null);
    release();
    const res = await sweep;
    if (!res.ok) throw new Error("refresh");
    expect(res.value.map.docs["new.md"]).toBeUndefined();
    expect((await store.load(WS))!.docs["new.md"]).toBeUndefined();
    expect(JSON.stringify(store.saves)).not.toContain("Brand new");
  });

  it("lists once more only when it would add an entry: a steady-state read lists once", async () => {
    const ws = versioned(SEED);
    const store = recordingStore();
    const { source, calls } = counted(ws);
    // Cold: every entry is new, so the publish lists again.
    await refreshWorkspaceMap(source, { workspaceId: WS, store });
    expect(calls.listings).toBe(2);
    // Warm, nothing changed; then an edit to a document the map already holds.
    calls.listings = 0;
    await refreshWorkspaceMap(source, { workspaceId: WS, store });
    expect(calls.listings).toBe(1);
    ws.write("a.md", `${SEED["a.md"]}!\n`);
    await refreshWorkspaceMap(source, { workspaceId: WS, store });
    expect(calls.listings).toBe(2);
    // A new document is an added entry: one more listing, and it is published.
    calls.listings = 0;
    ws.write("c.md", "# Gamma\n\nGamma is the third document in this workspace and says so plainly.\n");
    await refreshWorkspaceMap(source, { workspaceId: WS, store });
    expect(calls.listings).toBe(2);
    expect((await store.load(WS))!.docs["c.md"]?.title).toBe("Gamma");
  });

  it("a second listing that fails adds nothing; the next map read adds it", async () => {
    const ws = versioned(SEED);
    const store = recordingStore();
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    ws.write("c.md", "# Gamma\n\nGamma is the third document in this workspace and says so plainly.\n");
    let listings = 0;
    const flaky: MapSweepSource = {
      list: (query) => ws.source.list(query),
      listAll: async () => {
        listings += 1;
        return listings === 2 ? { ok: false, error: { code: "server_error" } } : ws.source.listAll!();
      },
      read: (path, opts) => ws.source.read(path, opts),
    };
    const res = await refreshWorkspaceMap(flaky, { workspaceId: WS, store });
    expect(res.ok && Object.keys(res.value.map.docs).sort()).toEqual(["a.md", "b.md"]);
    expect((await store.load(WS))!.docs["c.md"]).toBeUndefined();
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    expect((await store.load(WS))!.docs["c.md"]?.title).toBe("Gamma");
  });
});

describe("withoutWorkspaceMapEntries (#1713)", () => {
  it("removes only the named entries, keeps every other entry and its contributed line, and re-derives the root", async () => {
    const ws = versioned({
      ...SEED,
      "SKILL.md": "---\nname: release-notes\ndescription: Writes the release notes from the merged pull requests.\n---\n\n# Skill\n\nSteps.\n",
    });
    const store = recordingStore();
    await refreshWorkspaceMap(ws.source, { workspaceId: WS, store });
    const read = ws.readNow("b.md");
    if (!read.ok) throw new Error("read");
    const described = await describeDoc(
      ws.source,
      { path: "b.md", contentHash: read.value.contentHash, summary: "What Beta is for." },
      { workspaceId: WS, store, author: AUTHOR, limiter: { take: () => true } }
    );
    expect(described.ok).toBe(true);
    const held = (await store.load(WS))!;
    expect(held.root?.looksLike).toBe("skill");

    const { map, removed } = withoutWorkspaceMapEntries(held, ["SKILL.md", "a.md", "never.md", "a.md"]);
    expect(removed.sort()).toEqual(["SKILL.md", "a.md"]);
    expect(Object.keys(map.docs)).toEqual(["b.md"]);
    // The same entry object, line included: nothing about it was rebuilt.
    expect(map.docs["b.md"]).toBe(held.docs["b.md"]);
    expect(map.docs["b.md"]?.contributed?.summary).toBe("What Beta is for.");
    expect(map.root).toBeUndefined();
    expect(JSON.stringify(map)).not.toContain("release-notes");
    // The input is not mutated, and a map that holds none of the paths is returned as it is.
    expect(Object.keys(held.docs).sort()).toEqual(["SKILL.md", "a.md", "b.md"]);
    expect(withoutWorkspaceMapEntries(held, ["never.md"])).toEqual({ map: held, removed: [] });
    expect(withoutWorkspaceMapEntries(held, ["never.md"]).map).toBe(held);
  });
});

describe("the listing stays read-only against the map (#1634)", () => {
  it("decorates from a load alone: no save, no document read", async () => {
    const { store } = await heldMap(SEED);
    let loads = 0;
    const readOnly: WorkspaceMapStore = {
      load: async (ws) => ((loads += 1), store.load(ws)),
      save: async () => {
        throw new Error("a listing must never write the map");
      },
    };
    const page: DocListPage = { docs: [{ path: "a.md", byteSize: 1 }, { path: "b.md", byteSize: 1 }], nextCursor: null };
    const decorated = await decorateDocListPage(WS, page, readOnly);
    expect(decorated.docs.map((d) => d.title)).toEqual(["Alpha", "Beta"]);
    expect(loads).toBe(1);
    // The signature takes no document source at all: there is nothing to read through.
    expect(decorateDocListPage.length).toBe(3);
  });
});
