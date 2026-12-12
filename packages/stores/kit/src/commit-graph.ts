// ---------------------------------------------------------------------------
// The commit-graph VersionBackend (p3-interfaces §4.3): the in-memory
// backend's semantics (`@draftmesh/store-memory`) over a pluggable persistence
// layer — content-addressed blobs, immutable commit objects carrying per-commit
// deltas plus a full-tree checkpoint every `checkpointEvery` commits, and a
// HEAD moved by compare-and-set. The fs and s3 stores are each a layer plus
// hooks.
//
// History is linear: a commit is published only by moving HEAD from its parent
// to it, so every commit reachable from HEAD has a unique seq and an ancestor
// test is a seq comparison. A commit object that lost its race is never
// reachable from HEAD; ids are resolved only when HEAD reaches them, so such an
// orphan is invisible (it is harmless garbage in the layer).
//
// Layer keys: a layer may build object keys from commit ids and blob shas. The
// kit hands it only ids matching COMMIT_ID and shas matching SHA256_HEX —
// never a caller's raw token and never a document path.
// ---------------------------------------------------------------------------

import { monotonicFactory } from "ulid";
import {
  DocumentMovedError,
  HeadMovedError,
  InvalidCursorError,
  SourceErasedError,
  VersionNotFoundError,
  decodeTombstoneCursor,
  encodeTombstoneCursor,
} from "@draftmesh/engine/version/backend";
import type {
  CommitInput,
  FileContent,
  LogPage,
  SnapshotOptions,
  StagedBlob,
  StoredEncoding as EngineEncoding,
  Tombstone,
  TombstonePage,
  TombstoneQuery,
  VersionBackend,
  VersionEntry,
  WorkspaceCommitKind,
} from "@draftmesh/engine/version/backend";
import { contentBytes, toFileContent } from "@draftmesh/engine/version/file-content";
import type {
  DocVersionIndex,
  DocVersionIndexHit,
  DocVersionIndexPage,
  DocVersionIndexQuery,
} from "@draftmesh/engine/history/version-index";
import { StoreBusyError } from "./adapter.js";
import { processWriteMutex } from "./mutex.js";
import type { KeyedMutex } from "./mutex.js";
import {
  COMMIT_ID,
  SHA256_HEX,
  codeUnitCompare,
  decodeStoredCommit,
  decodeTreeManifest,
  encodeStoredCommit,
  encodeTreeManifest,
  requirePath,
  sha256Hex,
} from "./codec.js";
import type { StoredCommit, StoredEncoding, TreeEntry } from "./codec.js";

export interface HeadRecord {
  commitId: string;
  seq: number;
  /** Layer-private CAS token (S3 ETag, fs log offset). Opaque to the kit. */
  token: string | null;
}
export type PublishResult = { ok: true; head: HeadRecord } | { ok: false; current: HeadRecord | null };

/** Persistence a commit-graph store plugs in. Blobs and commits are immutable and content/ id addressed. */
export interface CommitGraphLayer {
  putBlob(sha256: string, bytes: Uint8Array): Promise<void>; // idempotent
  getBlob(sha256: string): Promise<Uint8Array | null>;
  hasBlob(sha256: string): Promise<boolean>;
  putCommit(commit: StoredCommit): Promise<void>; // idempotent for identical content
  getCommit(id: string): Promise<StoredCommit | null>;
  /** fresh: bypass any layer read cache. null = no commit yet. */
  readHead(opts: { fresh: boolean }): Promise<HeadRecord | null>;
  /** Atomically move HEAD from `expected` (null = must not exist) to `next`. Lost race → ok:false. */
  publishHead(next: { commitId: string; seq: number }, expected: HeadRecord | null): Promise<PublishResult>;
}

export interface CommitGraphHooks {
  /** In the critical section, after blobs + commit are stored, before publishHead (fs: intent record). */
  beforePublish?(commit: StoredCommit, tip: ReadonlyMap<string, TreeEntry>): Promise<void>;
  /** After publishHead succeeded, still in the critical section (fs: write working tree; s3: mirror).
   *  A throw is logged and swallowed: the commit is already durable. */
  afterPublish?(commit: StoredCommit, tip: ReadonlyMap<string, TreeEntry>): Promise<void>;
}

export interface CommitGraphOptions {
  layer: CommitGraphLayer;
  /** Location identity for the process write mutex (fs: realpath of root; s3: bucket/prefix). */
  lockKey: string;
  mutex?: KeyedMutex; // default processWriteMutex
  hooks?: CommitGraphHooks;
  log?: (line: string) => void;
  now?(): number;
  newId?(): string; // default ulid monotonicFactory()
  maxCasRetries?: number; // default 8, jittered backoff 10–200 ms; exhaustion → StoreBusyError
  /** Upper bound of the jittered CAS backoff (default 200 ms; tests pass a tiny one). Additive. */
  maxBackoffMs?: number;
  checkpointEvery?: number; // default 64
  /** Reads of main/HEAD may reuse a head read this recently. Default 0; s3 passes 1000. Commits always read fresh. */
  headCacheMs?: number;
  treeCacheSize?: number; // LRU of materialised trees, default 16
}

export interface CommitGraphTx {
  /** Commit inside an already-held write lock (no re-locking). Same semantics as backend.commit. */
  commit(input: CommitInput): Promise<string>;
  head(): Promise<HeadRecord | null>; // fresh
  tipTree(): Promise<ReadonlyMap<string, TreeEntry>>;
}

export interface CommitGraphBackend extends VersionBackend, DocVersionIndex {
  /** Hold this location's write lock for fn (fs: adopt outside edits, then commit). */
  withWriteLock<T>(fn: (tx: CommitGraphTx) => Promise<T>): Promise<T>;
  /** Forget the cached head (watchers, tests). */
  invalidateHead(): void;
}

type Tree = ReadonlyMap<string, TreeEntry>;

const MAIN = "main";
const HEAD_ALIAS = "HEAD";
const EMPTY_TREE: Tree = new Map();
const COMMIT_CACHE_SIZE = 8192;
const SNAPSHOT_READ_CONCURRENCY = 16;

const toEngineEncoding = (enc: StoredEncoding): EngineEncoding => (enc === "utf8" ? "text" : "binary");
const fromEngineEncoding = (enc: EngineEncoding): StoredEncoding => (enc === "text" ? "utf8" : "binary");

/** The memory backend's `encodingOf`: a string is text; bytes are text iff they are lossless UTF-8. */
function encodingOf(content: FileContent, bytes: Buffer): StoredEncoding {
  if (typeof content === "string") return "utf8";
  return typeof toFileContent(bytes) === "string" ? "utf8" : "binary";
}

const corruptCommit = (id: string): Error => new Error(`store: corrupt commit ${COMMIT_ID.test(id) ? id : "?"}`);

function missingBlob(oid: string): Error {
  const named = SHA256_HEX.test(oid) ? oid : "(malformed address)";
  return Object.assign(new Error(`version store: no blob ${named} for this workspace`), { code: "missing" });
}

/** A Map used as an LRU (insertion order = recency). */
class Lru<V> {
  private readonly map = new Map<string, V>();
  constructor(private readonly cap: number) {}
  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  set(key: string, v: V): void {
    if (this.cap <= 0) return;
    this.map.delete(key);
    this.map.set(key, v);
    while (this.map.size > this.cap) {
      const oldest = this.map.keys().next();
      if (oldest.done === true) break;
      this.map.delete(oldest.value);
    }
  }
}

/** One life of a path (the memory backend's document row), derived from the commit chain. */
interface Life {
  id: string;
  path: string;
  createdSeq: number;
  deletedSeq: number | null;
  deletedCommitId: string | null;
  /** Oldest first. */
  versions: Array<{ commitId: string; seq: number; entry: TreeEntry }>;
}

export function createCommitGraphBackend(opts: CommitGraphOptions): CommitGraphBackend {
  const { layer, lockKey } = opts;
  const mutex = opts.mutex ?? processWriteMutex;
  const hooks = opts.hooks ?? {};
  const logLine = opts.log ?? ((line: string) => console.warn(line));
  const now = opts.now ?? (() => Date.now());
  const newId = opts.newId ?? monotonicFactory();
  const maxCasRetries = Math.max(0, Math.trunc(opts.maxCasRetries ?? 8));
  const maxBackoffMs = Math.max(0, opts.maxBackoffMs ?? 200);
  const minBackoffMs = Math.min(10, maxBackoffMs);
  const checkpointEvery = Math.max(1, Math.trunc(opts.checkpointEvery ?? 64));
  const headCacheMs = opts.headCacheMs ?? 0;

  const commits = new Lru<StoredCommit>(COMMIT_CACHE_SIZE);
  const trees = new Lru<Tree>(Math.max(0, Math.trunc(opts.treeCacheSize ?? 16)));
  let tip: { id: string; tree: Tree } | null = null;
  /** seq → id of commits known reachable from HEAD (history is linear and append-only). */
  const reachableBySeq = new Map<number, string>();
  /** The highest seq HEAD has been seen at (HEAD never moves backwards unless the location was replaced). */
  let topSeq = 0;
  let lastHeadReadAt = Number.NEGATIVE_INFINITY;
  function forgetHistory(): void {
    reachableBySeq.clear();
    topSeq = 0;
    tip = null;
    lives = null;
  }
  let lives: { tipId: string; chain: StoredCommit[]; lives: Life[] } | null = null;

  // ---- objects ---------------------------------------------------------------
  async function getCommit(id: string): Promise<StoredCommit | null> {
    if (!COMMIT_ID.test(id)) return null;
    const cached = commits.get(id);
    if (cached !== undefined) return cached;
    const c = await layer.getCommit(id);
    if (c === null) return null;
    if (c.id !== id) throw corruptCommit(id);
    commits.set(id, c);
    return c;
  }

  /** The commit a reachable commit names as its parent: it must exist and sit one seq lower. */
  async function parentOfCommit(c: StoredCommit): Promise<StoredCommit | null> {
    if (c.parent === null) return null;
    const p = await getCommit(c.parent);
    if (p === null || p.seq !== c.seq - 1) throw corruptCommit(c.id);
    return p;
  }

  async function readBytes(oid: string): Promise<Uint8Array> {
    if (!SHA256_HEX.test(oid)) throw missingBlob(oid);
    const bytes = await layer.getBlob(oid);
    if (bytes === null) throw missingBlob(oid);
    return bytes;
  }

  // ---- HEAD ------------------------------------------------------------------
  async function readHeadForRead(): Promise<HeadRecord | null> {
    const t = now();
    const fresh = headCacheMs <= 0 || !(t - lastHeadReadAt < headCacheMs);
    const head = await layer.readHead({ fresh });
    if (fresh) lastHeadReadAt = t;
    return head;
  }

  async function commitOfHead(head: HeadRecord | null): Promise<StoredCommit | null> {
    if (head === null) return null;
    const c = await getCommit(head.commitId);
    if (c === null || c.seq !== head.seq) throw corruptCommit(head.commitId);
    if (reachableBySeq.get(c.seq) !== c.id) {
      // HEAD names a commit this backend has not seen at its seq. Normally it is
      // simply newer; if the seq was already known by another id, or HEAD went
      // backwards, the location was replaced under us: forget what we knew.
      if (reachableBySeq.has(c.seq) || c.seq < topSeq) forgetHistory();
      reachableBySeq.set(c.seq, c.id);
      topSeq = Math.max(topSeq, c.seq);
    }
    return c;
  }

  // ---- ref resolution ----------------------------------------------------------
  /** An own commit id reachable from HEAD, else null (anything else never reaches the layer). */
  async function resolveToken(token: string): Promise<StoredCommit | null> {
    if (typeof token !== "string" || !COMMIT_ID.test(token)) return null;
    const c = await getCommit(token);
    if (c === null) return null;
    const known = reachableBySeq.get(c.seq);
    if (known !== undefined) return known === c.id ? c : null;
    let headRecord = await readHeadForRead();
    if (headRecord !== null && headRecord.seq < c.seq && headCacheMs > 0) {
      // A reused head read older than the commit asked for: look again before saying no.
      headRecord = await layer.readHead({ fresh: true });
      lastHeadReadAt = now();
    }
    let cur = await commitOfHead(headRecord);
    while (cur !== null && cur.seq > c.seq) {
      cur = await parentOfCommit(cur);
      if (cur !== null) reachableBySeq.set(cur.seq, cur.id);
    }
    return cur !== null && cur.id === c.id ? c : null;
  }

  async function resolveOrNull(ref: string | undefined): Promise<StoredCommit | null> {
    if (ref === undefined || ref === MAIN || ref === HEAD_ALIAS) return commitOfHead(await readHeadForRead());
    return resolveToken(ref);
  }

  async function resolve(ref: string): Promise<StoredCommit> {
    const c = await resolveOrNull(ref);
    if (c === null) throw new VersionNotFoundError(ref);
    return c;
  }

  // ---- trees -------------------------------------------------------------------
  const cachedTree = (id: string): Tree | undefined => (tip !== null && tip.id === id ? tip.tree : trees.get(id));

  async function loadManifest(c: StoredCommit, sha: string): Promise<Tree> {
    const bytes = await layer.getBlob(sha);
    if (bytes === null) throw corruptCommit(c.id);
    return new Map(decodeTreeManifest(bytes, sha).entries);
  }

  function applyChanges(into: Map<string, TreeEntry>, c: StoredCommit): void {
    for (const [path, entry] of c.changes) {
      if (entry === null) into.delete(path);
      else into.set(path, entry);
    }
  }

  /** The full tree at a reachable commit: nearest checkpoint (or cached tree) plus the deltas after it. */
  async function treeAt(c: StoredCommit): Promise<Tree> {
    const hit = cachedTree(c.id);
    if (hit !== undefined) return hit;
    const replay: StoredCommit[] = [];
    let base: Tree;
    let cur: StoredCommit = c;
    for (;;) {
      const cached = cur === c ? undefined : cachedTree(cur.id);
      if (cached !== undefined) {
        base = cached;
        break;
      }
      if (cur.tree !== null) {
        base = await loadManifest(cur, cur.tree);
        break;
      }
      replay.push(cur);
      const parent = await parentOfCommit(cur);
      if (parent === null) {
        base = EMPTY_TREE;
        break;
      }
      cur = parent;
    }
    const out = new Map(base);
    for (let i = replay.length - 1; i >= 0; i--) applyChanges(out, replay[i]!);
    trees.set(c.id, out);
    return out;
  }

  async function headTree(head: StoredCommit | null): Promise<Tree> {
    if (head === null) return EMPTY_TREE;
    const t = await treeAt(head);
    tip = { id: head.id, tree: t };
    return t;
  }

  // ---- reads -------------------------------------------------------------------
  const toEntry = (c: StoredCommit): VersionEntry => ({
    id: c.id,
    message: c.message,
    createdAt: new Date(c.createdAt).toISOString(),
    authorName: c.author.name,
    authorEmail: c.author.email,
    committerName: c.committer?.name ?? c.author.name,
    committerEmail: c.committer?.email ?? c.author.email,
    kind: c.kind ?? "save",
  });

  async function head(ref?: string): Promise<string | null> {
    if (ref === undefined || ref === MAIN || ref === HEAD_ALIAS) return (await readHeadForRead())?.commitId ?? null;
    return (await resolveToken(ref))?.id ?? null;
  }

  async function log(logOpts?: { limit?: number; cursor?: string | null; ref?: string }): Promise<LogPage> {
    const cursor = logOpts?.cursor ?? null;
    let start: StoredCommit | null;
    if (cursor !== null) {
      const at = await resolveToken(cursor);
      if (at === null) throw new InvalidCursorError(cursor);
      start = await parentOfCommit(at);
    } else {
      start = await resolveOrNull(logOpts?.ref);
    }
    const limit = logOpts?.limit;
    const max = limit === undefined ? Number.POSITIVE_INFINITY : Math.trunc(limit);
    if (start === null || !(max > 0)) return { entries: [], nextCursor: null };
    const entries: VersionEntry[] = [];
    let cur: StoredCommit | null = start;
    for (;;) {
      entries.push(toEntry(cur));
      if (entries.length >= max || cur.parent === null) break;
      cur = await parentOfCommit(cur);
      if (cur === null) break;
    }
    const last: StoredCommit = cur!;
    const nextCursor = entries.length >= max && last.parent !== null ? last.id : null;
    return { entries, nextCursor };
  }

  async function resolveVersionToken(token: string): Promise<string | null> {
    return (await resolveToken(token))?.id ?? null;
  }

  async function ancestorWithin(tipRef: string, candidate: string, limit: number): Promise<boolean> {
    const t = await resolveOrNull(tipRef);
    const c = await resolveOrNull(candidate);
    if (t === null || c === null) return false;
    // Both are reachable from HEAD and history is linear: c is an ancestor-or-self of t iff c.seq <= t.seq.
    return c.seq <= t.seq && t.seq - c.seq < limit;
  }

  async function diff(
    refA: string,
    refB: string
  ): Promise<{ path: string; status: "added" | "modified" | "deleted" }[]> {
    const a = await resolve(refA);
    const b = await resolve(refB);
    if (a.id === b.id) return [];
    const treeA = await treeAt(a);
    const treeB = await treeAt(b);
    const out: { path: string; status: "added" | "modified" | "deleted" }[] = [];
    for (const [path, entry] of treeB) {
      const before = treeA.get(path);
      if (before === undefined) out.push({ path, status: "added" });
      else if (before.sha256 !== entry.sha256) out.push({ path, status: "modified" });
    }
    for (const path of treeA.keys()) if (!treeB.has(path)) out.push({ path, status: "deleted" });
    out.sort((x, y) => codeUnitCompare(x.path, y.path));
    return out;
  }

  async function sortedTree(ref: string, snapOpts?: SnapshotOptions): Promise<Array<[string, TreeEntry]>> {
    const t = await treeAt(await resolve(ref));
    const include = snapOpts?.include;
    const rows = [...t].filter(([path]) => include === undefined || include(path));
    rows.sort((x, y) => codeUnitCompare(x[0], y[0]));
    return rows;
  }

  async function pathOidAt(ref: string, path: string): Promise<string | null> {
    return (await treeAt(await resolve(ref))).get(path)?.sha256 ?? null;
  }

  async function readFile(ref: string, path: string): Promise<FileContent | null> {
    const entry = (await treeAt(await resolve(ref))).get(path);
    return entry === undefined ? null : toFileContent(Buffer.from(await readBytes(entry.sha256)));
  }

  async function blobOids(ref: string, snapOpts?: SnapshotOptions): Promise<Map<string, string>> {
    return new Map((await sortedTree(ref, snapOpts)).map(([path, e]): [string, string] => [path, e.sha256]));
  }

  async function blobEntries(ref: string, snapOpts?: SnapshotOptions): Promise<Map<string, { oid: string; bytes: number }>> {
    return new Map(
      (await sortedTree(ref, snapOpts)).map(([path, e]): [string, { oid: string; bytes: number }] => [
        path,
        { oid: e.sha256, bytes: e.bytes },
      ])
    );
  }

  async function readBlob(oid: string): Promise<FileContent> {
    return toFileContent(Buffer.from(await readBytes(oid)));
  }

  async function snapshot(ref: string, snapOpts?: SnapshotOptions): Promise<Record<string, FileContent>> {
    const rows = await sortedTree(ref, snapOpts);
    const contents: FileContent[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i += SNAPSHOT_READ_CONCURRENCY) {
      const chunk = rows.slice(i, i + SNAPSHOT_READ_CONCURRENCY);
      const read = await Promise.all(chunk.map(([, e]) => readBlob(e.sha256)));
      read.forEach((content, j) => {
        contents[i + j] = content;
      });
    }
    const out: Record<string, FileContent> = {};
    rows.forEach(([path], i) => {
      out[path] = contents[i]!;
    });
    return out;
  }

  async function parentOf(ref?: string): Promise<string | null> {
    return (await resolveOrNull(ref))?.parent ?? null;
  }

  // ---- the per-document version index (exact: a parent walk over the deltas) ---
  async function versionsOf(query: DocVersionIndexQuery): Promise<DocVersionIndexPage | null> {
    const from = await resolveOrNull(query.from);
    if (from === null) return null;
    const want = Number.isFinite(query.limit) ? Math.max(0, Math.trunc(query.limit)) : null;
    const hits: DocVersionIndexHit[] = [];
    let cur: StoredCommit | null = query.inclusive ? from : await parentOfCommit(from);
    while (cur !== null) {
      if (cur.changes.some(([path]) => path === query.path)) {
        hits.push({ id: cur.id, parentId: cur.parent });
        if (want !== null && hits.length > want) return { versions: hits.slice(0, want), exhausted: false };
      }
      cur = await parentOfCommit(cur);
    }
    return { versions: hits, exhausted: true };
  }

  // ---- tombstones: the memory backend's rule over lives derived from the chain ---
  /** Every commit root..HEAD (oldest first) and the lives they make; extended incrementally as HEAD moves. */
  async function livesAtHead(): Promise<{ chain: StoredCommit[]; lives: Life[] }> {
    const headCommit = await commitOfHead(await readHeadForRead());
    if (headCommit === null) return { chain: [], lives: [] };
    if (lives !== null && lives.tipId === headCommit.id) return lives;
    const known = lives;
    const newer: StoredCommit[] = [];
    let cur: StoredCommit | null = headCommit;
    let reuse = false;
    while (cur !== null) {
      if (known !== null && cur.seq === known.chain.length) {
        reuse = cur.id === known.tipId;
        if (reuse) break;
      }
      newer.push(cur);
      cur = await parentOfCommit(cur);
    }
    newer.reverse();
    let chain: StoredCommit[];
    let all: Life[];
    if (reuse && known !== null) {
      chain = [...known.chain, ...newer];
      all = known.lives.map((l) => ({ ...l, versions: [...l.versions] }));
    } else {
      chain = newer;
      all = [];
    }
    const live = new Map<string, Life>();
    for (const l of all) if (l.deletedSeq === null) live.set(l.path, l);
    for (const c of newer) {
      for (const [path, entry] of c.changes) {
        const current = live.get(path);
        if (entry === null) {
          if (current === undefined) continue;
          current.deletedSeq = c.seq;
          current.deletedCommitId = c.id;
          live.delete(path);
          continue;
        }
        let l = current;
        if (l === undefined) {
          l = {
            id: sha256Hex(Buffer.from(`${c.id}\u0000${path}`, "utf8")).slice(0, 26),
            path,
            createdSeq: c.seq,
            deletedSeq: null,
            deletedCommitId: null,
            versions: [],
          };
          all.push(l);
          live.set(path, l);
        }
        l.versions.push({ commitId: c.id, seq: c.seq, entry });
      }
    }
    lives = { tipId: headCommit.id, chain, lives: all };
    return lives;
  }

  async function tombstones(query: TombstoneQuery): Promise<TombstonePage> {
    const limit = Math.max(1, Math.trunc(Number.isFinite(query.limit) ? query.limit : 1));
    const cursor = query.cursor ?? null;
    const after = cursor === null ? null : decodeTombstoneCursor(cursor);
    if (cursor !== null && after === null) throw new InvalidCursorError(cursor);
    const { chain, lives: docs } = await livesAtHead();
    const kindAt = (seq: number): WorkspaceCommitKind => chain[seq - 1]!.kind ?? "save";
    const newest = new Map<string, Life>();
    for (const doc of docs) {
      if (doc.deletedSeq === null) continue;
      if (query.path !== undefined && doc.path !== query.path) continue;
      if (kindAt(doc.deletedSeq) !== "delete") continue;
      const held = newest.get(doc.path);
      if (held === undefined || held.deletedSeq! < doc.deletedSeq) newest.set(doc.path, doc);
    }
    const candidates = [...newest.values()].filter((doc) => {
      const deletedSeq = doc.deletedSeq!;
      if (after !== null && !(deletedSeq < after.seq || (deletedSeq === after.seq && doc.id < after.documentId))) {
        return false;
      }
      const samePath = docs.filter((other) => other.path === doc.path);
      if (samePath.some((other) => other.deletedSeq === null)) return false;
      const deletedSha = doc.versions[doc.versions.length - 1]!.entry.sha256;
      const restored = samePath.some(
        (later) =>
          later.createdSeq > deletedSeq &&
          kindAt(later.createdSeq) === "rollback" &&
          later.versions[0]?.entry.sha256 === deletedSha
      );
      return !restored;
    });
    candidates.sort((x, y) => y.deletedSeq! - x.deletedSeq! || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
    const page = candidates.slice(0, limit);
    const out: Tombstone[] = page.map((doc) => {
      const c = chain[doc.deletedSeq! - 1]!;
      const last = doc.versions[doc.versions.length - 1]!;
      return {
        path: doc.path,
        deleteVersionId: c.id,
        deletedAt: new Date(c.createdAt).toISOString(),
        deletedBy: { name: c.author.name, email: c.author.email },
        lastVersionId: last.commitId,
        contentId: last.entry.sha256,
        bytes: last.entry.bytes,
        encoding: toEngineEncoding(last.entry.enc),
        endsLatestLife: !docs.some((other) => other.path === doc.path && other.createdSeq > doc.deletedSeq!),
      };
    });
    const lastRow = page[page.length - 1];
    return {
      tombstones: out,
      nextCursor:
        candidates.length > limit && lastRow !== undefined ? encodeTombstoneCursor(lastRow.deletedSeq!, lastRow.id) : null,
    };
  }

  // ---- the write -------------------------------------------------------------------
  async function stageBlob(content: FileContent): Promise<StagedBlob> {
    const bytes = contentBytes(content);
    const oid = sha256Hex(bytes);
    await layer.putBlob(oid, bytes);
    return { oid, bytes: bytes.byteLength, encoding: toEngineEncoding(encodingOf(content, bytes)) };
  }

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const backoff = () => sleep(minBackoffMs + Math.random() * (maxBackoffMs - minBackoffMs));

  async function commitLocked(input: CommitInput): Promise<string> {
    if (input.ref !== undefined && input.ref !== MAIN) {
      throw new Error(`version store: only "${MAIN}" exists; cannot commit to ref "${input.ref}"`);
    }
    const paths = Object.keys(input.files);
    for (const path of paths) requirePath(path);
    const staged = input.staged ?? {};
    const stagedPaths = Object.keys(staged);
    for (const path of stagedPaths) {
      requirePath(path);
      if (Object.hasOwn(input.files, path)) {
        throw new Error(`version store: "${path}" is both written and staged in one commit`);
      }
      const blob = staged[path]!;
      if (
        typeof blob.oid !== "string" ||
        !Number.isSafeInteger(blob.bytes) ||
        blob.bytes < 0 ||
        (blob.encoding !== "text" && blob.encoding !== "binary")
      ) {
        throw new Error(`version store: the staged blob for "${path}" is malformed`);
      }
    }
    const deletePaths = [...new Set(input.deletePaths ?? [])].filter(
      (p) => !Object.hasOwn(input.files, p) && !Object.hasOwn(staged, p)
    );
    for (const path of deletePaths) requirePath(path);
    const expectedDocuments = Object.entries(input.expectedDocuments ?? {});

    const missing: string[] = [];
    for (const path of stagedPaths) {
      const oid = staged[path]!.oid;
      if (!SHA256_HEX.test(oid) || !(await layer.hasBlob(oid))) missing.push(path);
    }
    if (missing.length > 0) {
      throw new Error(
        `version store: ${missing.length === 1 ? "a staged blob is" : `${missing.length} staged blobs are`} not held for this workspace`
      );
    }

    const sources = input.expectedSources ?? {};
    for (const path of Object.keys(sources)) {
      if (!Object.hasOwn(input.files, path)) {
        throw new Error(`version store: "${path}" has an expected source but is not written by this commit`);
      }
    }

    const createdAtMs = Math.trunc(input.author.timestampMs ?? now());
    new Date(createdAtMs).toISOString(); // throws RangeError on an unrepresentable time, as the memory backend does

    // Blobs first, once (content-addressed: an unreferenced blob after a refusal is harmless).
    type Written = { path: string; entry: TreeEntry };
    const written: Written[] = [];
    for (const path of paths) {
      const content = input.files[path]!;
      const bytes = contentBytes(content);
      const sha256 = sha256Hex(bytes);
      await layer.putBlob(sha256, bytes);
      written.push({ path, entry: { sha256, bytes: bytes.byteLength, enc: encodingOf(content, bytes) } });
    }
    for (const path of stagedPaths) {
      const blob = staged[path]!;
      written.push({ path, entry: { sha256: blob.oid, bytes: blob.bytes, enc: fromEngineEncoding(blob.encoding) } });
    }

    for (let attempt = 0; ; attempt++) {
      const cur = await layer.readHead({ fresh: true });
      lastHeadReadAt = now();
      const curCommit = await commitOfHead(cur);
      const before = await headTree(curCommit);
      const curId = cur?.commitId ?? null;

      if (input.expectedHead !== undefined && curId !== input.expectedHead) {
        throw new HeadMovedError(input.expectedHead, curId);
      }
      const moved = expectedDocuments
        .filter(([path, want]) => (before.get(path)?.sha256 ?? null) !== want)
        .map(([path]) => path)
        .sort(codeUnitCompare);
      if (moved.length > 0) throw new DocumentMovedError(moved);

      const gone: string[] = [];
      for (const w of written) {
        if (!Object.hasOwn(sources, w.path)) continue;
        const at = await resolveOrNull(sources[w.path]!);
        const sha = at === null ? undefined : (await treeAt(at)).get(w.path)?.sha256;
        if (sha !== w.entry.sha256) gone.push(w.path);
      }
      if (gone.length > 0) throw new SourceErasedError(gone.sort(codeUnitCompare));

      const next = new Map(before);
      const changes: Array<[string, TreeEntry | null]> = [];
      for (const path of deletePaths) {
        if (!before.has(path)) continue;
        next.delete(path);
        changes.push([path, null]);
      }
      for (const w of written) {
        if (before.get(w.path)?.sha256 === w.entry.sha256) continue;
        next.set(w.path, w.entry);
        changes.push([w.path, w.entry]);
      }
      changes.sort((x, y) => codeUnitCompare(x[0], y[0]));

      const seq = (cur?.seq ?? 0) + 1;
      let treeSha: string | null = null;
      if (seq === 1 || seq % checkpointEvery === 0) {
        const entries = [...next].sort((x, y) => codeUnitCompare(x[0], y[0]));
        const manifest = encodeTreeManifest({ v: 1, entries });
        treeSha = sha256Hex(manifest);
        await layer.putBlob(treeSha, manifest);
      }
      const commit: StoredCommit = {
        v: 1,
        id: newId(),
        parent: curId,
        seq,
        createdAt: createdAtMs,
        author: { name: input.author.name, email: input.author.email },
        committer: input.committer === undefined ? null : { name: input.committer.name, email: input.committer.email },
        message: input.message,
        kind: input.kind ?? null,
        changes,
        tree: treeSha,
      };
      try {
        decodeStoredCommit(encodeStoredCommit(commit), commit.id);
      } catch {
        // Never publish an object the codec would refuse on the next read (e.g. a non-string author).
        throw new Error("version store: the commit is malformed (author, committer and message must be strings)");
      }
      await layer.putCommit(commit);
      await hooks.beforePublish?.(commit, next);

      const published = await layer.publishHead({ commitId: commit.id, seq }, cur);
      if (published.ok) {
        commits.set(commit.id, commit);
        reachableBySeq.set(seq, commit.id);
        topSeq = Math.max(topSeq, seq);
        trees.set(commit.id, next);
        tip = { id: commit.id, tree: next };
        lastHeadReadAt = now();
        if (hooks.afterPublish !== undefined) {
          try {
            await hooks.afterPublish(commit, next);
          } catch (err) {
            const why = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 300) : typeof err;
            logLine(`store: afterPublish hook failed for commit ${commit.id} (the commit is durable): ${why}`);
          }
        }
        return commit.id;
      }
      if (input.expectedHead !== undefined) {
        throw new HeadMovedError(input.expectedHead, published.current?.commitId ?? null);
      }
      if (attempt >= maxCasRetries) throw new StoreBusyError();
      await backoff();
    }
  }

  const tx: CommitGraphTx = {
    commit: commitLocked,
    async head() {
      const h = await layer.readHead({ fresh: true });
      lastHeadReadAt = now();
      return h;
    },
    async tipTree() {
      const h = await layer.readHead({ fresh: true });
      lastHeadReadAt = now();
      return headTree(await commitOfHead(h));
    },
  };

  function withWriteLock<T>(fn: (tx: CommitGraphTx) => Promise<T>): Promise<T> {
    return mutex.run(lockKey, () => fn(tx));
  }

  return {
    commit: (input) => withWriteLock((t) => t.commit(input)),
    withWriteLock,
    invalidateHead() {
      lastHeadReadAt = Number.NEGATIVE_INFINITY;
      forgetHistory();
    },
    stageBlob,
    head,
    log,
    resolveVersionToken,
    ancestorWithin,
    diff,
    pathOidAt,
    readFile,
    blobOids,
    blobEntries,
    readBlob,
    snapshot,
    parentOf,
    versionsOf,
    tombstones,
  };
}
