// ---------------------------------------------------------------------------
// An in-memory CommitGraphLayer: the kit's own test layer and the test double
// fs/s3 build on. Commits are held as their canonical JSON and decoded on every
// read, so the codec's validation (and a corrupt object) is exercised exactly
// as a disk or bucket layer would exercise it.
// ---------------------------------------------------------------------------

import { monotonicFactory } from "ulid";
import { codeUnitCompare, decodeStoredCommit, encodeStoredCommit, sha256Hex } from "./codec.js";
import type { StoredCommit, TreeEntry } from "./codec.js";
import type { CommitGraphLayer, HeadRecord, PublishResult } from "./commit-graph.js";

/** In-memory layer for kit tests and for fs/s3 test doubles. */
export interface MemoryLayer extends CommitGraphLayer {
  /**
   * The next n publishHead calls report a lost race after another writer moved
   * HEAD by one commit (author "other"). Without `files` that commit is empty;
   * with `files` it writes them (path → UTF-8 text) so a test can make the other
   * writer touch a document this writer expected.
   */
  injectLostRaces(n: number, files?: Record<string, string>): void;
  blobCount(): number;
  /** Test seam: replace a commit's stored JSON verbatim (corruption tests). */
  putRawCommit(id: string, json: string): void;
}

export const OTHER_WRITER = { name: "other", email: "other@example.com" } as const;

export function createMemoryLayer(): MemoryLayer {
  const blobs = new Map<string, Uint8Array>();
  const commits = new Map<string, string>();
  const newId = monotonicFactory();
  let head: HeadRecord | null = null;
  let version = 0;
  let races: Array<Record<string, string> | undefined> = [];

  const copyHead = (h: HeadRecord | null): HeadRecord | null => (h === null ? null : { ...h });
  const move = (commitId: string, seq: number): HeadRecord => {
    head = { commitId, seq, token: String(++version) };
    return { ...head };
  };

  function otherWriterCommit(files: Record<string, string> | undefined): void {
    const changes: Array<[string, TreeEntry]> = Object.keys(files ?? {})
      .sort(codeUnitCompare)
      .map((path): [string, TreeEntry] => {
        const bytes = Buffer.from(files![path]!, "utf8");
        const sha256 = sha256Hex(bytes);
        if (!blobs.has(sha256)) blobs.set(sha256, new Uint8Array(bytes));
        return [path, { sha256, bytes: bytes.byteLength, enc: "utf8" }];
      });
    const commit: StoredCommit = {
      v: 1,
      id: newId(),
      parent: head?.commitId ?? null,
      seq: (head?.seq ?? 0) + 1,
      createdAt: Date.now(),
      author: { ...OTHER_WRITER },
      committer: null,
      message: "a concurrent write",
      kind: null,
      changes,
      // No checkpoint: the kit treats a root without one as an empty base tree.
      tree: null,
    };
    commits.set(commit.id, encodeStoredCommit(commit));
    move(commit.id, commit.seq);
  }

  return {
    async putBlob(sha256, bytes) {
      if (sha256Hex(bytes) !== sha256) throw new Error("memory layer: blob bytes do not match their address");
      if (!blobs.has(sha256)) blobs.set(sha256, new Uint8Array(bytes));
    },
    async getBlob(sha256) {
      const b = blobs.get(sha256);
      return b === undefined ? null : new Uint8Array(b);
    },
    async hasBlob(sha256) {
      return blobs.has(sha256);
    },
    async putCommit(commit) {
      const json = encodeStoredCommit(commit);
      const held = commits.get(commit.id);
      if (held !== undefined && held !== json) throw new Error(`memory layer: commit ${commit.id} already holds other content`);
      commits.set(commit.id, json);
    },
    async getCommit(id) {
      const json = commits.get(id);
      return json === undefined ? null : decodeStoredCommit(json, id);
    },
    async readHead() {
      return copyHead(head);
    },
    async publishHead(next, expected): Promise<PublishResult> {
      if (races.length > 0) {
        const files = races.shift();
        otherWriterCommit(files);
        return { ok: false, current: copyHead(head) };
      }
      if ((expected?.commitId ?? null) !== (head?.commitId ?? null)) return { ok: false, current: copyHead(head) };
      return { ok: true, head: move(next.commitId, next.seq) };
    },
    injectLostRaces(n, files) {
      races = [...races, ...Array.from({ length: Math.max(0, Math.trunc(n)) }, () => files)];
    },
    blobCount() {
      return blobs.size;
    },
    putRawCommit(id, json) {
      commits.set(id, json);
    },
  };
}
