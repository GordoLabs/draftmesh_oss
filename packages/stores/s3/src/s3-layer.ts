// ---------------------------------------------------------------------------
// The S3 store's CommitGraphLayer (p3-interfaces §6): the kit's commit graph
// persisted in one bucket under one prefix.
//
//   <p>/blobs/<sha256>        content-addressed, create-only (If-None-Match "*")
//   <p>/commits/<id>.json     immutable, create-only
//   <p>/HEAD                  {"v":1,"commitId":…,"seq":…}, moved only by a
//                             conditional put (If-Match its ETag; first commit
//                             If-None-Match "*")
//   <p>/tree/<path>           readable copies (mirror only; never read back)
//
// Two processes on one prefix stay safe because HEAD only ever moves by
// compare-and-set on its ETag: a lost race is reported to the kit, which
// re-reads and retries (or answers head_moved when the caller pinned a head).
// ---------------------------------------------------------------------------

import { COMMIT_ID, SHA256_HEX, decodeStoredCommit, encodeStoredCommit, sha256Hex } from "@draftmesh/store-kit/codec";
import type { StoredCommit, TreeEntry } from "@draftmesh/store-kit/codec";
import type { CommitGraphLayer, HeadRecord, PublishResult } from "@draftmesh/store-kit/commit-graph";
import type { S3ObjectClient } from "./object-client.js";

/** `prefix === "" ? x : prefix + "/" + x`. */
export function s3Key(prefix: string, x: string): string {
  return prefix === "" ? x : `${prefix}/${x}`;
}

export interface S3Layer extends CommitGraphLayer {
  /** The mirror hook: write/delete `<p>/tree/<path>` for each change of a published commit. Best effort. */
  mirrorCommit(commit: StoredCommit, tip: ReadonlyMap<string, TreeEntry>): Promise<void>;
}

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** How many times the mirror re-reads HEAD and repairs paths a newer commit changed meanwhile. */
const MIRROR_ROUNDS = 4;

const corruptBlob = (sha: string): Error => new Error(`store: corrupt blob ${sha}`);
const corruptCommit = (id: string): Error => new Error(`store: corrupt commit ${id}`);
const corruptHead = (): Error => new Error("store: corrupt HEAD");

function parseHead(body: Uint8Array, etag: string): HeadRecord {
  let o: unknown;
  try {
    o = JSON.parse(strictUtf8.decode(body));
  } catch {
    throw corruptHead();
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw corruptHead();
  const r = o as Record<string, unknown>;
  if (r.v !== 1) throw corruptHead();
  if (typeof r.commitId !== "string" || !COMMIT_ID.test(r.commitId)) throw corruptHead();
  if (typeof r.seq !== "number" || !Number.isSafeInteger(r.seq) || r.seq < 1) throw corruptHead();
  return { commitId: r.commitId, seq: r.seq, token: etag };
}

/** A mirror key is only ever built from a path of plain segments. */
function mirrorablePath(path: string): boolean {
  if (path === "" || path.startsWith("/") || path.includes("\\")) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

export function createS3Layer(opts: {
  client: S3ObjectClient;
  prefix: string;
  log?: (line: string) => void;
}): S3Layer {
  const { client, prefix } = opts;
  const log = opts.log ?? ((line: string) => console.warn(line));
  const k = (x: string): string => s3Key(prefix, x);
  const headKey = k("HEAD");
  /** The last HEAD read or published (undefined = never read). Served to non-fresh reads. */
  let cached: HeadRecord | null | undefined;
  const copy = (h: HeadRecord | null): HeadRecord | null => (h === null ? null : { ...h });

  async function readHeadNow(): Promise<HeadRecord | null> {
    const got = await client.get(headKey);
    const head = got === null ? null : parseHead(got.body, got.etag);
    cached = head;
    return copy(head);
  }

  async function getBlob(sha: string): Promise<Uint8Array | null> {
    if (!SHA256_HEX.test(sha)) return null;
    const got = await client.get(k(`blobs/${sha}`));
    if (got === null) return null;
    if (sha256Hex(got.body) !== sha) throw corruptBlob(sha);
    return got.body;
  }

  const layer: S3Layer = {
    async putBlob(sha, bytes) {
      if (!SHA256_HEX.test(sha) || sha256Hex(bytes) !== sha) throw new Error("store: blob bytes do not match their address");
      // precondition_failed = the blob is already there (content-addressed): nothing to do.
      await client.put(k(`blobs/${sha}`), bytes, { ifNoneMatch: "*" });
    },

    getBlob,

    async hasBlob(sha) {
      if (!SHA256_HEX.test(sha)) return false;
      return (await client.head(k(`blobs/${sha}`))) !== null;
    },

    async putCommit(commit) {
      if (!COMMIT_ID.test(commit.id)) throw new Error("store: invalid commit id");
      const key = k(`commits/${commit.id}.json`);
      const bytes = utf8.encode(encodeStoredCommit(commit));
      for (let attempt = 0; attempt < 2; attempt++) {
        const put = await client.put(key, bytes, { ifNoneMatch: "*" });
        if (put.ok) return;
        const held = await client.get(key);
        if (held === null) continue; // removed between the two calls: try the create again
        if (Buffer.from(held.body).equals(Buffer.from(bytes))) return;
        throw new Error("store: commit id collision");
      }
      throw new Error("store: commit id collision");
    },

    async getCommit(id) {
      if (!COMMIT_ID.test(id)) return null;
      const got = await client.get(k(`commits/${id}.json`));
      if (got === null) return null;
      let text: string;
      try {
        text = strictUtf8.decode(got.body);
      } catch {
        throw corruptCommit(id);
      }
      return decodeStoredCommit(text, id);
    },

    async readHead({ fresh }) {
      if (!fresh && cached !== undefined) return copy(cached);
      return readHeadNow();
    },

    async publishHead(next, expected): Promise<PublishResult> {
      const body = utf8.encode(JSON.stringify({ v: 1, commitId: next.commitId, seq: next.seq }));
      const put = await client.put(
        headKey,
        body,
        expected === null ? { ifNoneMatch: "*" } : { ifMatch: expected.token ?? "" }
      );
      if (put.ok) {
        const head: HeadRecord = { commitId: next.commitId, seq: next.seq, token: put.etag };
        cached = head;
        return { ok: true, head: { ...head } };
      }
      const current = await readHeadNow();
      // A put whose first attempt landed but whose answer was lost is retried by the client and then
      // reads as a lost race. HEAD naming this commit — or a commit built on it, if another writer
      // published on top in between — means the publish succeeded: walk the parents down to its seq.
      if (current !== null && (await descendsFrom(current, next))) return { ok: true, head: current };
      return { ok: false, current };
    },

    async mirrorCommit(commit) {
      // Mirror this commit's changes. Another process may publish (and mirror) a newer commit on top while
      // these puts are in flight, and a late put would then leave a superseded copy: so re-read HEAD, and
      // re-mirror any of these paths a newer commit changed from that commit's entry, until HEAD holds still.
      let entries: Array<[string, TreeEntry | null]> = [];
      for (const [path, entry] of commit.changes) {
        if (mirrorablePath(path)) entries.push([path, entry]);
        else log(`store: s3 mirror skipped a path it cannot map to a key (commit ${commit.id})`);
      }
      let from: { commitId: string; seq: number } = { commitId: commit.id, seq: commit.seq };
      const paths = entries.map(([path]) => path);
      for (let round = 0; round < MIRROR_ROUNDS && entries.length > 0; round++) {
        for (const [path, entry] of entries) await mirrorPath(commit.id, path, entry);
        const head = await readHeadNow();
        if (head === null || head.commitId === from.commitId || head.seq <= from.seq) return;
        // The newest change to each of our paths among the commits above `from`.
        const newest = new Map<string, TreeEntry | null>();
        let cur: string | null = head.commitId;
        while (cur !== null) {
          const c = await layer.getCommit(cur);
          if (c === null || c.seq <= from.seq) break;
          for (const [path, entry] of c.changes) if (paths.includes(path) && !newest.has(path)) newest.set(path, entry);
          cur = c.parent;
        }
        entries = [...newest];
        from = { commitId: head.commitId, seq: head.seq };
      }
    },
  };

  /** True when `head` is `target` or a descendant of it on the parent chain. */
  async function descendsFrom(head: HeadRecord, target: { commitId: string; seq: number }): Promise<boolean> {
    let cur: string | null = head.commitId;
    let seq = head.seq;
    while (cur !== null && seq >= target.seq) {
      if (cur === target.commitId) return seq === target.seq;
      const c = await layer.getCommit(cur);
      if (c === null) return false;
      cur = c.parent;
      seq = c.seq - 1;
    }
    return false;
  }

  async function mirrorPath(commitId: string, path: string, entry: TreeEntry | null): Promise<void> {
    const key = k(`tree/${path}`);
    if (entry === null) {
      await client.delete(key);
      return;
    }
    const bytes = await getBlob(entry.sha256);
    if (bytes === null) {
      log(`store: s3 mirror could not read blob ${entry.sha256} (commit ${commitId})`);
      return;
    }
    await client.put(key, bytes, null);
  }

  return layer;
}
