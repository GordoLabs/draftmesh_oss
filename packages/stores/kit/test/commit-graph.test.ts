import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import {
  DocumentMovedError,
  HeadMovedError,
  SourceErasedError,
  isWorkspaceLockBusy,
} from "@draftmesh/engine/version/backend";
import type { CommitInput, FileContent } from "@draftmesh/engine/version/backend";
import { StoreBusyError } from "../src/adapter.js";
import { createKeyedMutex } from "../src/mutex.js";
import { createCommitGraphBackend } from "../src/commit-graph.js";
import type { CommitGraphLayer, CommitGraphOptions } from "../src/commit-graph.js";
import { createMemoryLayer } from "../src/memory-layer.js";
import type { MemoryLayer } from "../src/memory-layer.js";
import { encodeStoredCommit, sha256Hex } from "../src/codec.js";

const AUTHOR = { name: "Ada", email: "ada@example.com" };
const input = (files: Record<string, FileContent>, extra: Partial<CommitInput> = {}): CommitInput => ({
  files,
  message: "m",
  author: AUTHOR,
  ...extra,
});

function setup(over: Partial<CommitGraphOptions> = {}, layer: MemoryLayer = createMemoryLayer()) {
  const backend = createCommitGraphBackend({
    layer,
    lockKey: ulid(),
    mutex: createKeyedMutex(),
    maxBackoffMs: 1,
    log: () => {},
    ...over,
  });
  return { layer, backend };
}

/** The tree at every version by replaying deltas by hand (no checkpoints, no cache). */
async function straightReplay(layer: CommitGraphLayer, ids: string[]): Promise<Array<Record<string, string>>> {
  const tree = new Map<string, string>();
  const out: Array<Record<string, string>> = [];
  for (const id of ids) {
    const c = (await layer.getCommit(id))!;
    for (const [path, entry] of c.changes) {
      if (entry === null) tree.delete(path);
      else tree.set(path, Buffer.from((await layer.getBlob(entry.sha256))!).toString("utf8"));
    }
    out.push(Object.fromEntries(tree));
  }
  return out;
}

describe("createCommitGraphBackend", () => {
  it("1: writes checkpoints on seq 1 and every checkpointEvery-th commit; every version reads as a straight replay", async () => {
    const { layer, backend } = setup({ checkpointEvery: 3, treeCacheSize: 2 });
    const ids: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const files: Record<string, string> = { [`f${i % 3}.md`]: `v${i}\n` };
      ids.push(await backend.commit(input(files, i === 5 ? { deletePaths: ["f1.md"] } : {})));
    }
    const withTree = [];
    for (const id of ids) if ((await layer.getCommit(id))!.tree !== null) withTree.push((await layer.getCommit(id))!.seq);
    expect(withTree).toEqual([1, 3, 6]);

    const expected = await straightReplay(layer, ids);
    // A second backend over the same layer has no tree cache at all.
    const cold = createCommitGraphBackend({ layer, lockKey: ulid(), treeCacheSize: 0 });
    for (const [i, id] of ids.entries()) {
      expect(await cold.snapshot(id)).toEqual(expected[i]);
      expect(await backend.snapshot(id)).toEqual(expected[i]);
    }
    // Reverse order too (the LRU sees misses and hits in another pattern).
    for (let i = ids.length - 1; i >= 0; i--) expect(await backend.snapshot(ids[i]!)).toEqual(expected[i]);
  });

  it("2: a lost race without expectedHead retries; ours lands on top of the other writer's commits", async () => {
    const { layer, backend } = setup();
    const root = await backend.commit(input({ "a.md": "A\n" }));
    layer.injectLostRaces(2);
    const ours = await backend.commit(input({ "b.md": "B\n" }));
    const page = await backend.log();
    expect(page.entries.map((e) => e.authorName)).toEqual(["Ada", "other", "other", "Ada"]);
    expect(page.entries[0]!.id).toBe(ours);
    expect(page.entries[3]!.id).toBe(root);
    expect((await layer.getCommit(ours))!.parent).toBe(page.entries[1]!.id);
    expect((await layer.getCommit(ours))!.seq).toBe(4);
    expect(await backend.snapshot("main")).toEqual({ "a.md": "A\n", "b.md": "B\n" });
  });

  it("3: a lost race with expectedHead refuses with HeadMovedError and publishes nothing of ours", async () => {
    const { layer, backend } = setup();
    const root = await backend.commit(input({ "a.md": "A\n" }));
    layer.injectLostRaces(1);
    const err = await backend.commit(input({ "b.md": "B\n" }, { expectedHead: root })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HeadMovedError);
    const page = await backend.log();
    expect((err as HeadMovedError).actual).toBe(page.entries[0]!.id);
    expect((err as HeadMovedError).expected).toBe(root);
    expect(page.entries.map((e) => e.authorName)).toEqual(["other", "Ada"]);
    expect(await backend.readFile!("main", "b.md")).toBeNull();
  });

  it("4: a lost race where the other writer changed an expected document refuses with DocumentMovedError", async () => {
    const { layer, backend } = setup();
    await backend.commit(input({ "a.md": "A\n", "b.md": "B\n" }));
    layer.injectLostRaces(1, { "a.md": "THEIRS\n" });
    const err = await backend
      .commit(input({ "a.md": "MINE\n" }, { expectedDocuments: { "a.md": sha256Hex(Buffer.from("A\n")), "b.md": sha256Hex(Buffer.from("B\n")) } }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DocumentMovedError);
    expect((err as DocumentMovedError).paths).toEqual(["a.md"]);
    expect(await backend.readFile!("main", "a.md")).toBe("THEIRS\n");
    expect((await backend.log()).entries.map((e) => e.authorName)).toEqual(["other", "Ada"]);
  });

  it("4b: a lost race on an unrelated document still lands, re-checked against the new tip", async () => {
    const { layer, backend } = setup();
    await backend.commit(input({ "a.md": "A\n", "b.md": "B\n" }));
    layer.injectLostRaces(1, { "b.md": "THEIRS\n" });
    await backend.commit(input({ "a.md": "MINE\n" }, { expectedDocuments: { "a.md": sha256Hex(Buffer.from("A\n")) } }));
    expect(await backend.snapshot("main")).toEqual({ "a.md": "MINE\n", "b.md": "THEIRS\n" });
  });

  it("5: exhausted CAS retries reject with StoreBusyError (workspace_lock_busy) and publish nothing of ours", async () => {
    const { layer, backend } = setup({ maxCasRetries: 3 });
    await backend.commit(input({ "a.md": "A\n" }));
    layer.injectLostRaces(100);
    const err = await backend.commit(input({ "b.md": "B\n" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreBusyError);
    expect(isWorkspaceLockBusy(err)).toBe(true);
    const authors = (await backend.log()).entries.map((e) => e.authorName);
    expect(authors).toEqual(["other", "other", "other", "other", "Ada"]); // 1 attempt + 3 retries
  });

  it("6: two backends on one layer and one lock key serialise 40 parallel commits into seqs 1..40", async () => {
    const layer = createMemoryLayer();
    const mutex = createKeyedMutex();
    const lockKey = ulid();
    const a = createCommitGraphBackend({ layer, lockKey, mutex });
    const b = createCommitGraphBackend({ layer, lockKey, mutex });
    const ids = await Promise.all([
      ...Array.from({ length: 20 }, (_, i) => a.commit(input({ [`a/${i}.md`]: `a${i}\n` }))),
      ...Array.from({ length: 20 }, (_, i) => b.commit(input({ [`b/${i}.md`]: `b${i}\n` }))),
    ]);
    expect(new Set(ids).size).toBe(40);
    const seqs = await Promise.all(ids.map(async (id) => (await layer.getCommit(id))!.seq));
    expect([...seqs].sort((x, y) => x - y)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect((await a.log()).entries).toHaveLength(40);
    expect(Object.keys(await b.snapshot("main"))).toHaveLength(40);
    expect(mutex.size()).toBe(0);
  });

  it("7: an afterPublish throw is logged (without file contents) and the commit still lands", async () => {
    const lines: string[] = [];
    const seen: string[] = [];
    const { backend } = setup({
      log: (l) => lines.push(l),
      hooks: {
        async beforePublish(c) {
          seen.push(`before ${c.id}`);
        },
        async afterPublish(c, tip) {
          seen.push(`after ${c.id} ${[...tip.keys()].join(",")}`);
          throw new Error("disk full");
        },
      },
    });
    const id = await backend.commit(input({ "a.md": "SECRET CONTENT\n" }));
    expect(await backend.head()).toBe(id);
    expect(seen).toEqual([`before ${id}`, `after ${id} a.md`]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(id);
    expect(lines[0]).toContain("disk full");
    expect(lines[0]).not.toContain("SECRET");
  });

  it("8: withWriteLock commits twice inside one lock without deadlock; a concurrent commit lands after both", async () => {
    const { backend } = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const held = backend.withWriteLock(async (tx) => {
      await gate;
      const first = await tx.commit(input({ "a.md": "A\n" }));
      const second = await tx.commit(input({ "b.md": "B\n" }));
      expect((await tx.head())!.commitId).toBe(second);
      expect([...(await tx.tipTree()).keys()].sort()).toEqual(["a.md", "b.md"]);
      return [first, second];
    });
    const concurrent = backend.commit(input({ "c.md": "C\n" }));
    release();
    const [[first, second], third] = await Promise.all([held, concurrent]);
    expect((await backend.log()).entries.map((e) => e.id)).toEqual([third, second, first]);
  });

  it("9: headCacheMs reuses a recent head read for reads; commits always read fresh", async () => {
    const inner = createMemoryLayer();
    const freshness: boolean[] = [];
    const layer: MemoryLayer = {
      ...inner,
      readHead: (o) => {
        freshness.push(o.fresh);
        return inner.readHead(o);
      },
    };
    let clock = 1_000_000;
    const { backend } = setup({ headCacheMs: 1000, now: () => clock }, layer);
    await backend.head();
    expect(freshness).toEqual([true]);
    clock += 500;
    await backend.head();
    await backend.log();
    expect(freshness).toEqual([true, false, false]);
    freshness.length = 0;
    await backend.commit(input({ "a.md": "A\n" }));
    expect(freshness).toEqual([true]);
    freshness.length = 0;
    clock += 999;
    await backend.head();
    expect(freshness).toEqual([false]);
    clock += 1;
    await backend.head();
    expect(freshness).toEqual([false, true]);
    freshness.length = 0;
    backend.invalidateHead();
    await backend.head();
    expect(freshness).toEqual([true]);

    // Default 0: every read is fresh, even at the same instant.
    const zero = setup({ now: () => clock }, layer).backend;
    freshness.length = 0;
    await zero.head();
    await zero.head();
    expect(freshness).toEqual([true, true]);
  });

  it("10: a corrupt commit object rejects reads behind it without crashing; head() still answers", async () => {
    const { layer, backend } = setup();
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) ids.push(await backend.commit(input({ "a.md": `v${i}\n` })));
    layer.putRawCommit(ids[1]!, "{not json");
    // A fresh backend (nothing cached) over the corrupted layer.
    const cold = createCommitGraphBackend({ layer, lockKey: ulid(), log: () => {} });
    expect(await cold.head()).toBe(ids[3]);
    await expect(cold.snapshot("main")).rejects.toThrow(`store: corrupt commit ${ids[1]}`);
    await expect(cold.readFile!(ids[1]!, "a.md")).rejects.toThrow("store: corrupt commit");
    await expect(cold.log()).rejects.toThrow("store: corrupt commit");
    // A commit whose JSON names another id is corrupt too.
    const other = JSON.parse(encodeStoredCommit((await layer.getCommit(ids[0]!))!)) as Record<string, unknown>;
    layer.putRawCommit(ids[2]!, JSON.stringify({ ...other }));
    const cold2 = createCommitGraphBackend({ layer, lockKey: ulid(), log: () => {} });
    await expect(cold2.readFile!("main", "a.md")).rejects.toThrow(`store: corrupt commit ${ids[2]}`);
    expect(await cold2.head("HEAD")).toBe(ids[3]);
  });

  it("refuses ids and oids the kit never mints before they reach the layer", async () => {
    const inner = createMemoryLayer();
    const asked: string[] = [];
    const layer: MemoryLayer = {
      ...inner,
      getCommit: (id) => {
        asked.push(id);
        return inner.getCommit(id);
      },
      getBlob: (sha) => {
        asked.push(sha);
        return inner.getBlob(sha);
      },
      hasBlob: (sha) => {
        asked.push(sha);
        return inner.hasBlob(sha);
      },
    };
    const { backend } = setup({}, layer);
    await backend.commit(input({ "a.md": "A\n" }));
    asked.length = 0;
    expect(await backend.head("../../etc/passwd")).toBeNull();
    await expect(backend.readBlob!("../x")).rejects.toMatchObject({ code: "missing" });
    await expect(
      backend.commit(input({}, { staged: { "x.md": { oid: "../../x", bytes: 1, encoding: "text" } } }))
    ).rejects.toThrow("not held");
    expect(asked).toEqual([]);
  });

  it("an orphaned commit from a lost race never resolves", async () => {
    const inner = createMemoryLayer();
    const orphans: string[] = [];
    const layer: MemoryLayer = {
      ...inner,
      publishHead: async (next, expected) => {
        const r = await inner.publishHead(next, expected);
        if (!r.ok) orphans.push(next.commitId);
        return r;
      },
    };
    const { backend } = setup({}, layer);
    const root = await backend.commit(input({ "a.md": "A\n" }));
    inner.injectLostRaces(1);
    await backend.commit(input({ "b.md": "B\n" }));
    expect(orphans).toHaveLength(1);
    expect(await layer.getCommit(orphans[0]!)).not.toBeNull();
    expect(await backend.resolveVersionToken!(orphans[0]!)).toBeNull();
    expect(await backend.head(orphans[0]!)).toBeNull();
    expect(await backend.ancestorWithin!("main", orphans[0]!, 100)).toBe(false);
    expect(await backend.ancestorWithin!("main", root, 100)).toBe(true);
  });

  it("refuses a commit its own codec would refuse, and an unrepresentable time, with nothing published", async () => {
    const { layer, backend } = setup();
    const root = await backend.commit(input({ "a.md": "A\n" }));
    const bad = input({ "a.md": "B\n" }, { author: { name: undefined as unknown as string, email: "x@example.com" } });
    await expect(backend.commit(bad)).rejects.toThrow("version store: the commit is malformed");
    const badCommitter = input({ "a.md": "B\n" }, { committer: { name: "Op", email: 7 as unknown as string } });
    await expect(backend.commit(badCommitter)).rejects.toThrow("version store: the commit is malformed");
    await expect(backend.commit(input({ "a.md": "B\n" }, { author: { ...AUTHOR, timestampMs: Number.NaN } }))).rejects.toThrow(
      RangeError
    );
    expect(await backend.head()).toBe(root);
    const cold = createCommitGraphBackend({ layer, lockKey: ulid() });
    expect(await cold.snapshot("main")).toEqual({ "a.md": "A\n" });
    expect((await cold.log()).entries).toHaveLength(1);
  });

  it("refuses refs other than main for a write, HEAD included", async () => {
    const { backend } = setup();
    await expect(backend.commit(input({ "a.md": "A\n" }, { ref: "HEAD" }))).rejects.toThrow('only "main" exists');
    await expect(backend.commit(input({ "a.md": "A\n" }, { ref: "feature" }))).rejects.toThrow('only "main" exists');
    expect(await backend.head()).toBeNull();
    await backend.commit(input({ "a.md": "A\n" }, { ref: "main" }));
  });

  it("expectedSources: a source that still holds the bytes passes; a gone or different source refuses", async () => {
    const { backend } = setup();
    const v1 = await backend.commit(input({ "a.md": "A1\n" }));
    await backend.commit(input({ "a.md": "A2\n" }));
    // Restore A1 from v1: the source answers with those bytes.
    const restored = await backend.commit(input({ "a.md": "A1\n" }, { kind: "rollback", expectedSources: { "a.md": v1 } }));
    expect(await backend.head()).toBe(restored);
    // Bytes that differ from the source's, and a source no commit has.
    const err = await backend
      .commit(input({ "a.md": "OTHER\n", "b.md": "B\n" }, { expectedSources: { "a.md": v1, "b.md": ulid() } }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceErasedError);
    expect((err as SourceErasedError).paths).toEqual(["a.md", "b.md"]);
    await expect(backend.commit(input({}, { expectedSources: { "a.md": v1 } }))).rejects.toThrow(
      "has an expected source but is not written by this commit"
    );
    expect(await backend.head()).toBe(restored);
  });

  it("beforePublish sees the commit stored and HEAD still at the parent; its throw publishes nothing", async () => {
    const layer = createMemoryLayer();
    const observed: Array<{ stored: boolean; head: string | null; parent: string | null }> = [];
    let fail = false;
    const { backend } = setup(
      {
        hooks: {
          async beforePublish(c) {
            observed.push({
              stored: (await layer.getCommit(c.id)) !== null,
              head: (await layer.readHead({ fresh: true }))?.commitId ?? null,
              parent: c.parent,
            });
            if (fail) throw new Error("intent record failed");
          },
        },
      },
      layer
    );
    const root = await backend.commit(input({ "a.md": "A\n" }));
    expect(observed).toEqual([{ stored: true, head: null, parent: null }]);
    fail = true;
    await expect(backend.commit(input({ "a.md": "B\n" }))).rejects.toThrow("intent record failed");
    expect(observed[1]).toEqual({ stored: true, head: root, parent: root });
    expect(await backend.head()).toBe(root);
    expect((await backend.log()).entries.map((e) => e.id)).toEqual([root]);
  });

  it("under headCacheMs, a newer commit by another backend resolves before the cache expires", async () => {
    const layer = createMemoryLayer();
    // The reader's layer caches HEAD the way a remote layer does: fresh:false answers the last read.
    let cached: Awaited<ReturnType<MemoryLayer["readHead"]>> = null;
    const cachingLayer: MemoryLayer = {
      ...layer,
      readHead: async (o) => (o.fresh ? (cached = await layer.readHead(o)) : cached),
    };
    const mutex = createKeyedMutex();
    const clock = 5_000;
    const reader = createCommitGraphBackend({ layer: cachingLayer, lockKey: "k", mutex, headCacheMs: 1000, now: () => clock });
    const writer = createCommitGraphBackend({ layer, lockKey: "k", mutex });
    await writer.commit(input({ "a.md": "A\n" }));
    expect(await reader.head()).not.toBeNull(); // the reader's head read is now cached
    const newer = await writer.commit(input({ "a.md": "B\n" }));
    expect(await reader.resolveVersionToken!(newer)).toBe(newer);
    expect(await reader.readFile!(newer, "a.md")).toBe("B\n");
  });

  it("invalidateHead forgets history when the location was replaced under the backend", async () => {
    const inner = createMemoryLayer();
    let current: MemoryLayer = inner;
    const layer: CommitGraphLayer = {
      putBlob: (s, b) => current.putBlob(s, b),
      getBlob: (s) => current.getBlob(s),
      hasBlob: (s) => current.hasBlob(s),
      putCommit: (c) => current.putCommit(c),
      getCommit: (id) => current.getCommit(id),
      readHead: (o) => current.readHead(o),
      publishHead: (n, e) => current.publishHead(n, e),
    };
    const backend = createCommitGraphBackend({ layer, lockKey: ulid(), mutex: createKeyedMutex() });
    await backend.commit(input({ "a.md": "OLD\n" }));
    await backend.commit(input({ "a.md": "OLD2\n" }));
    // The location is wiped and re-initialised by someone else.
    current = createMemoryLayer();
    const other = createCommitGraphBackend({ layer: current, lockKey: ulid() });
    const fresh1 = await other.commit(input({ "n.md": "NEW\n" }));
    backend.invalidateHead();
    expect(await backend.head()).toBe(fresh1);
    expect(await backend.resolveVersionToken!(fresh1)).toBe(fresh1);
    expect(await backend.snapshot("main")).toEqual({ "n.md": "NEW\n" });
    const next = await backend.commit(input({ "n.md": "NEW2\n" }));
    expect((await backend.log()).entries.map((e) => e.id)).toEqual([next, fresh1]);
  });
});
