// ---------------------------------------------------------------------------
// An in-memory `VersionBackend` (#1407 wave E unit 2), packaged as
// `@draftmesh/store-memory`. It is the test backend (the version-store
// fixture's memory mode) AND the `temp:` store a self-hosted instance composes
// for throwaway, non-durable workspaces: nothing it holds survives the process.
//
// It is `PostgresVersionBackend` (apps/server/src/store/postgres-version-backend.ts)
// with the rows held in arrays instead of tables: the same surface (the same
// optional methods present, the same ones absent), the same ids (ULIDs ordered by a gapless per-workspace seq), the
// same content addresses (sha256 of the plaintext), the same "as of" rule
// (§3.2: a document is live at seq S iff created_seq <= S < deleted_seq, at its
// newest version with commit_seq <= S) and the same write rules (unchanged
// bytes write no version, a path both written and deleted is an overwrite,
// `expectedHead` and `expectedDocuments` are checked before anything lands).
// NOT part of the contract: the ORDER paths come back in (snapshot keys,
// blobEntries, the order `include` is asked). This backend sorts by UTF-16
// code unit; Postgres sorts `document.path` by the database's collation
// (en_US.utf8 in the test image), so mixed-case or punctuated paths can come
// back in a different order. A test must not pin key order, nor a message
// that names "the first" of several spellings.
// `test/helpers/version-backend-contract.ts` is the executable statement of
// "the same": `test/helpers/version-store-fixture.test.ts` runs it against
// this backend AND against the Postgres one.
//
// What it deliberately does not have: a commit hook (the hook runs on a
// Postgres transaction, so a test that needs the marker index uses the
// fixture's Postgres mode), and encryption (sealed blobs are the sealed
// store's concern, tested there). Blobs are held per tenant, so a staged
// address from another tenant is "not held" exactly as it is over Postgres.
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { ulid } from "ulid";
import {
  DocumentMovedError,
  InvalidCursorError,
  SourceErasedError,
  decodeTombstoneCursor,
  encodeTombstoneCursor,
} from "@draftmesh/engine/version/backend";
import { lifeReadable, pathWallFrom, renameAncestry } from "@draftmesh/engine/version/life-readability";
import type { LifeRow, LifeRowSource, PathWall } from "@draftmesh/engine/version/life-readability";
import { purgeCandidateFrom } from "@draftmesh/engine/version/purge-candidate";
import type { LifeVersionStats } from "@draftmesh/engine/version/purge-candidate";
import type {
  CommitInput,
  FileContent,
  LogPage,
  PurgeCandidateResult,
  SnapshotOptions,
  StagedBlob,
  StoredEncoding,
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
import { HeadMovedError, VersionNotFoundError } from "@draftmesh/engine/version/backend";

const MAIN = "main";
const HEAD_ALIAS = "HEAD";
/** The only two shapes a version token can take: a commit ULID, or a legacy git oid (D11). */
const COMMIT_TOKEN = /^(?:[0-9A-Za-z]{26}|[0-9a-f]{40})$/;

/** The surface `PostgresVersionBackend` exposes beyond `VersionBackend`, minus the hook. */
export type MemoryVersionBackend = VersionBackend &
  DocVersionIndex &
  Required<
    Pick<
      VersionBackend,
      | "stageBlob"
      | "ancestorWithin"
      | "resolveVersionToken"
      | "pathOidAt"
      | "readFile"
      | "blobOids"
      | "readBlob"
      | "blobEntries"
      | "tombstones"
      | "unreadableVersions"
      | "unreadablePathsAt"
      | "pathWall"
      | "renamedFrom"
      | "purgeCandidate"
    >
  > & {
    readonly tenantId: string;
    readonly workspaceId: string;
    /** Always null: a commit hook runs on a Postgres transaction (use the fixture's Postgres mode). */
    readonly commitHook: null;
  };

interface CommitRow {
  id: string;
  seq: number;
  parentId: string | null;
  authorName: string;
  authorEmail: string;
  committerName: string | null;
  committerEmail: string | null;
  kind: WorkspaceCommitKind;
  message: string;
  createdAt: string;
}

interface VersionRow {
  commitId: string;
  seq: number;
  sha256: string;
  byteSize: number;
  encoding: StoredEncoding;
}

interface DocumentRow {
  id: string;
  path: string;
  createdSeq: number;
  deletedSeq: number | null;
  deletedCommitId: string | null;
  /** Oldest first; `seq` strictly increasing. */
  versions: VersionRow[];
}

interface WorkspaceRows {
  /** commits[i].seq === i + 1. */
  commits: CommitRow[];
  documents: DocumentRow[];
  /** D11: legacy git oid → commit id. */
  aliases: Map<string, string>;
}

export interface MemoryVersionStoreOptions {
  /** `created_at` when a commit carries no `timestampMs` (the Postgres backend's `now` seam). */
  now?: () => number;
}

/**
 * One in-memory "database": every workspace's rows and every tenant's blobs.
 * Backends from the same store share blobs per tenant, exactly as
 * `PostgresVersionBackend`s over one sealed store do.
 */
export interface MemoryVersionStore {
  /** The backend for one workspace (cached: the same object per tenant/workspace pair). */
  backendFor(tenantId: string, workspaceId: string): MemoryVersionBackend;
  /** Record a legacy git oid as an alias of `commitId` (the `version_alias` row, D11). */
  addAlias(tenantId: string, workspaceId: string, legacyOid: string, commitId: string): void;
  /** Number of distinct blobs held for `tenantId` (the object count a sealed store would hold). */
  blobCount(tenantId: string): number;
}

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function requirePath(path: string): void {
  if (path === "" || path.startsWith("/") || path.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new Error(`version store: invalid path "${path}"`);
  }
}

function encodingOf(content: FileContent, bytes: Buffer): StoredEncoding {
  if (typeof content === "string") return "text";
  return typeof toFileContent(bytes) === "string" ? "text" : "binary";
}

export function createMemoryVersionStore(opts: MemoryVersionStoreOptions = {}): MemoryVersionStore {
  const now = opts.now ?? (() => Date.now());
  const workspaces = new Map<string, WorkspaceRows>();
  const tenantBlobs = new Map<string, Map<string, Buffer>>();
  const backends = new Map<string, MemoryVersionBackend>();

  const rowsFor = (tenantId: string, workspaceId: string): WorkspaceRows => {
    const key = `${tenantId}/${workspaceId}`;
    let rows = workspaces.get(key);
    if (rows === undefined) {
      rows = { commits: [], documents: [], aliases: new Map() };
      workspaces.set(key, rows);
    }
    return rows;
  };
  const blobsFor = (tenantId: string): Map<string, Buffer> => {
    let blobs = tenantBlobs.get(tenantId);
    if (blobs === undefined) {
      blobs = new Map();
      tenantBlobs.set(tenantId, blobs);
    }
    return blobs;
  };

  function create(tenantId: string, workspaceId: string): MemoryVersionBackend {
    const rows = rowsFor(tenantId, workspaceId);
    const blobs = blobsFor(tenantId);

    const writeBlob = (bytes: Buffer): { sha256: string; byteSize: number } => {
      const sha256 = sha256Hex(bytes);
      if (!blobs.has(sha256)) blobs.set(sha256, Buffer.from(bytes));
      return { sha256, byteSize: bytes.byteLength };
    };
    const readSealed = (sha256: string): FileContent => {
      const stored = blobs.get(sha256);
      if (stored === undefined) {
        throw Object.assign(new Error(`version store: no blob ${sha256} for this tenant`), { code: "missing" });
      }
      return toFileContent(Buffer.from(stored));
    };

    // ---- ref resolution ---------------------------------------------------
    const headRow = (): CommitRow | null => rows.commits[rows.commits.length - 1] ?? null;
    const commitByToken = (token: string): CommitRow | null => {
      if (!COMMIT_TOKEN.test(token)) return null;
      const own = rows.commits.find((c) => c.id === token);
      if (own !== undefined) return own;
      const aliased = rows.aliases.get(token);
      return aliased === undefined ? null : (rows.commits.find((c) => c.id === aliased) ?? null);
    };
    const resolveOrNull = (ref: string | undefined): CommitRow | null =>
      ref === undefined || ref === MAIN || ref === HEAD_ALIAS ? headRow() : commitByToken(ref);
    const resolve = (ref: string): CommitRow => {
      const found = resolveOrNull(ref);
      if (found === null) throw new VersionNotFoundError(ref);
      return found;
    };

    // ---- the as-of rule (§3.2) ---------------------------------------------
    const versionAsOf = (doc: DocumentRow, seq: number): VersionRow | null => {
      if (doc.createdSeq > seq || (doc.deletedSeq !== null && doc.deletedSeq <= seq)) return null;
      for (let i = doc.versions.length - 1; i >= 0; i--) {
        if (doc.versions[i]!.seq <= seq) return doc.versions[i]!;
      }
      return null;
    };
    const asOfTree = (seq: number): Array<{ path: string; version: VersionRow }> => {
      const out: Array<{ path: string; version: VersionRow }> = [];
      for (const doc of rows.documents) {
        const version = versionAsOf(doc, seq);
        if (version !== null) out.push({ path: doc.path, version });
      }
      out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return out;
    };
    const asOfPath = (seq: number, path: string): VersionRow | null => {
      for (const doc of rows.documents) {
        if (doc.path !== path) continue;
        const version = versionAsOf(doc, seq);
        if (version !== null) return version;
      }
      return null;
    };
    const liveDocument = (path: string): DocumentRow | undefined =>
      rows.documents.find((d) => d.path === path && d.deletedSeq === null);

    const toEntry = (row: CommitRow): VersionEntry => ({
      id: row.id,
      message: row.message,
      createdAt: row.createdAt,
      authorName: row.authorName,
      authorEmail: row.authorEmail,
      committerName: row.committerName ?? row.authorName,
      committerEmail: row.committerEmail ?? row.authorEmail,
      kind: row.kind,
    });

    // ---- reads --------------------------------------------------------------
    async function head(ref?: string): Promise<string | null> {
      return resolveOrNull(ref)?.id ?? null;
    }

    async function log(logOpts?: { limit?: number; cursor?: string | null; ref?: string }): Promise<LogPage> {
      const limit = logOpts?.limit;
      const cursor = logOpts?.cursor ?? null;
      let fromSeq: number;
      if (cursor !== null) {
        const at = commitByToken(cursor);
        if (at === null) throw new InvalidCursorError(cursor);
        fromSeq = at.seq - 1;
        if (fromSeq < 1) return { entries: [], nextCursor: null };
      } else {
        const start = resolveOrNull(logOpts?.ref);
        if (start === null) return { entries: [], nextCursor: null };
        fromSeq = start.seq;
      }
      let page = rows.commits.slice(0, fromSeq).reverse();
      let nextCursor: string | null = null;
      if (limit !== undefined && page.length > limit) {
        page = page.slice(0, limit);
        nextCursor = page[page.length - 1]?.id ?? null;
      }
      return { entries: page.map(toEntry), nextCursor };
    }

    async function resolveVersionToken(token: string): Promise<string | null> {
      return commitByToken(token)?.id ?? null;
    }

    async function ancestorWithin(tip: string, candidate: string, limit: number): Promise<boolean> {
      const t = resolveOrNull(tip);
      const c = resolveOrNull(candidate);
      if (t === null || c === null) return false;
      return c.seq <= t.seq && t.seq - c.seq < limit;
    }

    async function diff(
      refA: string,
      refB: string
    ): Promise<{ path: string; status: "added" | "modified" | "deleted" }[]> {
      const a = resolve(refA);
      const b = resolve(refB);
      if (a.id === b.id) return [];
      const byPathA = new Map(asOfTree(a.seq).map((r) => [r.path, r.version.sha256]));
      const byPathB = new Map(asOfTree(b.seq).map((r) => [r.path, r.version.sha256]));
      const out: { path: string; status: "added" | "modified" | "deleted" }[] = [];
      for (const [path, sha] of byPathB) {
        const before = byPathA.get(path);
        if (before === undefined) out.push({ path, status: "added" });
        else if (before !== sha) out.push({ path, status: "modified" });
      }
      for (const path of byPathA.keys()) {
        if (!byPathB.has(path)) out.push({ path, status: "deleted" });
      }
      out.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
      return out;
    }

    async function pathOidAt(ref: string, path: string): Promise<string | null> {
      return asOfPath(resolve(ref).seq, path)?.sha256 ?? null;
    }

    async function readFile(ref: string, path: string): Promise<FileContent | null> {
      const version = asOfPath(resolve(ref).seq, path);
      return version === null ? null : readSealed(version.sha256);
    }

    async function blobOids(ref: string, snapOpts?: SnapshotOptions): Promise<Map<string, string>> {
      const at = resolve(ref);
      const include = snapOpts?.include;
      const out = new Map<string, string>();
      for (const row of asOfTree(at.seq)) {
        if (include !== undefined && !include(row.path)) continue;
        out.set(row.path, row.version.sha256);
      }
      return out;
    }

    async function blobEntries(
      ref: string,
      snapOpts?: SnapshotOptions
    ): Promise<Map<string, { oid: string; bytes: number }>> {
      const at = resolve(ref);
      const include = snapOpts?.include;
      const out = new Map<string, { oid: string; bytes: number }>();
      for (const row of asOfTree(at.seq)) {
        if (include !== undefined && !include(row.path)) continue;
        out.set(row.path, { oid: row.version.sha256, bytes: row.version.byteSize });
      }
      return out;
    }

    async function readBlob(oid: string): Promise<FileContent> {
      return readSealed(oid);
    }

    async function snapshot(ref: string, snapOpts?: SnapshotOptions): Promise<Record<string, FileContent>> {
      const out: Record<string, FileContent> = {};
      for (const [path, sha] of await blobOids(ref, snapOpts)) out[path] = readSealed(sha);
      return out;
    }

    async function parentOf(ref?: string): Promise<string | null> {
      return resolveOrNull(ref)?.parentId ?? null;
    }

    async function versionsOf(query: DocVersionIndexQuery): Promise<DocVersionIndexPage | null> {
      const from = resolveOrNull(query.from);
      if (from === null) return null;
      const bound = query.inclusive ? from.seq : from.seq - 1;
      const want = Number.isFinite(query.limit) ? Math.max(0, Math.trunc(query.limit)) : null;
      const touched: Array<{ commitId: string; seq: number }> = [];
      for (const doc of rows.documents) {
        if (doc.path !== query.path) continue;
        for (const v of doc.versions) if (v.seq <= bound) touched.push({ commitId: v.commitId, seq: v.seq });
        if (doc.deletedSeq !== null && doc.deletedSeq <= bound) {
          touched.push({ commitId: doc.deletedCommitId!, seq: doc.deletedSeq });
        }
      }
      touched.sort((x, y) => y.seq - x.seq);
      const seen = new Set<string>();
      const hits: DocVersionIndexHit[] = [];
      for (const t of touched) {
        if (seen.has(t.commitId)) continue;
        seen.add(t.commitId);
        hits.push({ id: t.commitId, parentId: rows.commits[t.seq - 1]!.parentId });
      }
      if (want !== null && hits.length > want) return { versions: hits.slice(0, want), exhausted: false };
      return { versions: hits, exhausted: true };
    }

    // ---- #1648: what a delete removed and nothing brought back ---------------
    // The Postgres backend's rule over arrays: per path, its NEWEST
    // `delete`-kind tombstone, listed when no row of the path is live and no
    // later row of the path was a restore of it (created by a `rollback`-kind
    // commit whose first bytes are the deleted bytes); newest delete first,
    // ties by row id in code-unit order (Postgres: COLLATE "C").
    async function tombstones(query: TombstoneQuery): Promise<TombstonePage> {
      const limit = Math.max(1, Math.trunc(Number.isFinite(query.limit) ? query.limit : 1));
      const cursor = query.cursor ?? null;
      const after = cursor === null ? null : decodeTombstoneCursor(cursor);
      if (cursor !== null && after === null) throw new InvalidCursorError(cursor);
      const newest = new Map<string, DocumentRow>();
      for (const doc of rows.documents) {
        if (doc.deletedSeq === null) continue;
        if (query.path !== undefined && doc.path !== query.path) continue;
        if (rows.commits[doc.deletedSeq - 1]!.kind !== "delete") continue;
        const held = newest.get(doc.path);
        if (held === undefined || held.deletedSeq! < doc.deletedSeq) newest.set(doc.path, doc);
      }
      const candidates = [...newest.values()].filter((doc) => {
        const deletedSeq = doc.deletedSeq!;
        if (after !== null && !(deletedSeq < after.seq || (deletedSeq === after.seq && doc.id < after.documentId))) {
          return false;
        }
        const samePath = rows.documents.filter((other) => other.path === doc.path);
        if (samePath.some((other) => other.deletedSeq === null)) return false;
        const deletedSha = doc.versions[doc.versions.length - 1]!.sha256;
        const restored = samePath.some(
          (later) =>
            later.createdSeq > deletedSeq &&
            rows.commits[later.createdSeq - 1]!.kind === "rollback" &&
            later.versions[0]?.sha256 === deletedSha
        );
        return !restored;
      });
      candidates.sort((x, y) => y.deletedSeq! - x.deletedSeq! || (x.id < y.id ? 1 : x.id > y.id ? -1 : 0));
      const page = candidates.slice(0, limit);
      const out: Tombstone[] = page.map((doc) => {
        const commit = rows.commits[doc.deletedSeq! - 1]!;
        const last = doc.versions[doc.versions.length - 1]!;
        return {
          path: doc.path,
          deleteVersionId: commit.id,
          deletedAt: commit.createdAt,
          deletedBy: { name: commit.authorName, email: commit.authorEmail },
          lastVersionId: last.commitId,
          contentId: last.sha256,
          bytes: last.byteSize,
          encoding: last.encoding,
          endsLatestLife: !rows.documents.some((other) => other.path === doc.path && other.createdSeq > doc.deletedSeq!),
        };
      });
      const lastRow = page[page.length - 1];
      return {
        tombstones: out,
        nextCursor:
          candidates.length > limit && lastRow !== undefined ? encodeTombstoneCursor(lastRow.deletedSeq!, lastRow.id) : null,
      };
    }

    // ---- #1648: readable lives (the Postgres rule over arrays) ---------------
    function lifeRow(doc: DocumentRow): LifeRow {
      return {
        id: doc.id,
        path: doc.path,
        createdSeq: doc.createdSeq,
        deletedSeq: doc.deletedSeq,
        createdKind: rows.commits[doc.createdSeq - 1]!.kind,
        createdCommitId: rows.commits[doc.createdSeq - 1]!.id,
        endKind: doc.deletedSeq === null ? null : rows.commits[doc.deletedSeq - 1]!.kind,
        deletedCommitId: doc.deletedCommitId,
        firstSha: doc.versions[0]?.sha256 ?? "",
        lastSha: doc.versions[doc.versions.length - 1]?.sha256 ?? "",
        endedAt: doc.deletedSeq === null ? null : rows.commits[doc.deletedSeq - 1]!.createdAt,
      };
    }
    const lifeSource: LifeRowSource = {
      rowsOfPath: async (path) => rows.documents.filter((d) => d.path === path).map(lifeRow),
      rowsCreatedBy: async (commitId) =>
        rows.documents.filter((d) => rows.commits[d.createdSeq - 1]!.id === commitId).map(lifeRow),
      rowsEndedBy: async (commitId) => rows.documents.filter((d) => d.deletedCommitId === commitId).map(lifeRow),
    };

    async function pathWall(path: string, tokens: readonly string[]): Promise<PathWall> {
      const memo = new Map<string, Promise<boolean>>();
      const docs = rows.documents.filter((d) => d.path === path);
      const lives = [];
      for (const doc of docs) {
        const row = lifeRow(doc);
        lives.push({ row, readable: await lifeReadable(row, lifeSource, memo) });
      }
      const versions = docs.flatMap((d) => d.versions.map((v) => ({ documentId: d.id, commitId: v.commitId })));
      const tokenSeqs = new Map<string, number | null>();
      for (const token of new Set(tokens)) tokenSeqs.set(token, commitByToken(token)?.seq ?? null);
      return pathWallFrom(lives, versions, tokenSeqs);
    }

    async function unreadableVersions(path: string, versionIds: readonly string[]): Promise<Set<string>> {
      const wall = await pathWall(path, versionIds);
      return new Set([...wall.tokens].filter(([, status]) => status === "walled").map(([token]) => token));
    }

    async function renamedFrom(path: string): Promise<Array<{ path: string; endedAt: string }>> {
      const live = rows.documents.find((d) => d.path === path && d.deletedSeq === null);
      if (live === undefined) return [];
      return (await renameAncestry(lifeRow(live), lifeSource)).map((r) => ({ path: r.path, endedAt: r.endedAt ?? "" }));
    }

    async function unreadablePathsAt(versionId: string): Promise<Set<string>> {
      const at = resolve(versionId);
      const out = new Set<string>();
      const memo = new Map<string, Promise<boolean>>();
      for (const doc of rows.documents) {
        if (doc.createdSeq <= at.seq && doc.deletedSeq !== null && doc.deletedSeq > at.seq) {
          if (!(await lifeReadable(lifeRow(doc), lifeSource, memo))) out.add(doc.path);
        }
      }
      return out;
    }

    // ---- #1708: the purge set (the engine's decision over arrays) ------------
    // No takedowns here, so the lives a purge may take are all of them.
    async function purgeCandidate(path: string, deleteVersionId: string): Promise<PurgeCandidateResult> {
      return purgeCandidateFrom(path, deleteVersionId, {
        tombstone: async (p) => (await tombstones({ path: p, limit: 1 })).tombstones[0],
        all: lifeSource,
        purgeable: lifeSource,
        stats: async (ids) => {
          const out = new Map<string, LifeVersionStats>();
          for (const doc of rows.documents) {
            const first = doc.versions[0];
            const last = doc.versions[doc.versions.length - 1];
            if (!ids.includes(doc.id) || first === undefined || last === undefined) continue;
            out.set(doc.id, {
              versions: doc.versions.length,
              bytes: doc.versions.reduce((sum, v) => sum + v.byteSize, 0),
              firstVersionAt: rows.commits[first.seq - 1]!.createdAt,
              lastVersionAt: rows.commits[last.seq - 1]!.createdAt,
            });
          }
          return out;
        },
      });
    }

    // ---- the write (D4) -----------------------------------------------------
    async function stageBlob(content: FileContent): Promise<StagedBlob> {
      const bytes = contentBytes(content);
      const stored = writeBlob(bytes);
      return { oid: stored.sha256, bytes: stored.byteSize, encoding: encodingOf(content, bytes) };
    }

    async function commit(input: CommitInput): Promise<string> {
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

      const missing = stagedPaths.filter((path) => !blobs.has(staged[path]!.oid));
      if (missing.length > 0) {
        throw new Error(
          `version store: ${missing.length === 1 ? "a staged blob is" : `${missing.length} staged blobs are`} not held for this tenant`
        );
      }

      // Blobs first (an unreferenced blob after a refusal, like a crash's).
      type Written = { path: string; sha256: string; byteSize: number; encoding: StoredEncoding };
      const written: Written[] = [
        ...paths.map((path) => {
          const content = input.files[path]!;
          const bytes = contentBytes(content);
          const stored = writeBlob(bytes);
          return { path, sha256: stored.sha256, byteSize: stored.byteSize, encoding: encodingOf(content, bytes) };
        }),
        ...stagedPaths.map((path) => {
          const blob = staged[path]!;
          return { path, sha256: blob.oid, byteSize: blob.bytes, encoding: blob.encoding };
        }),
      ];

      // The critical section is synchronous from here on: nothing can
      // interleave, which is what the workspace lock buys over Postgres.
      const tip = headRow();
      if (input.expectedHead !== undefined && (tip?.id ?? null) !== input.expectedHead) {
        throw new HeadMovedError(input.expectedHead, tip?.id ?? null);
      }
      const headSha = (path: string): string | null => {
        const doc = liveDocument(path);
        return doc === undefined ? null : (doc.versions[doc.versions.length - 1]?.sha256 ?? null);
      };
      const moved = Object.entries(input.expectedDocuments ?? {})
        .filter(([path, want]) => headSha(path) !== want)
        .map(([path]) => path);
      if (moved.length > 0) throw new DocumentMovedError(moved);

      // Issue #1708: the SOURCE compare-and-set (`CommitInput.expectedSources`).
      // This backend never erases a row, so it can only refuse a source that
      // was never there; the rule is the Postgres backend's all the same.
      const sources = input.expectedSources ?? {};
      for (const path of Object.keys(sources)) {
        if (!Object.hasOwn(input.files, path)) {
          throw new Error(`version store: "${path}" has an expected source but is not written by this commit`);
        }
      }
      const gone = written
        .filter((w) => Object.hasOwn(sources, w.path))
        .filter((w) => {
          const at = resolveOrNull(sources[w.path]!);
          return at === null || asOfPath(at.seq, w.path)?.sha256 !== w.sha256;
        })
        .map((w) => w.path);
      if (gone.length > 0) throw new SourceErasedError(gone.sort());

      const seq = (tip?.seq ?? 0) + 1;
      const commitId = ulid();
      const createdAt = new Date(input.author.timestampMs ?? now()).toISOString();
      rows.commits.push({
        id: commitId,
        seq,
        parentId: tip?.id ?? null,
        authorName: input.author.name,
        authorEmail: input.author.email,
        committerName: input.committer?.name ?? null,
        committerEmail: input.committer?.email ?? null,
        kind: input.kind ?? "save",
        message: input.message,
        createdAt,
      });

      for (const path of deletePaths) {
        const doc = liveDocument(path);
        if (doc === undefined) continue;
        doc.deletedSeq = seq;
        doc.deletedCommitId = commitId;
      }
      for (const w of written) {
        let doc = liveDocument(w.path);
        if (doc !== undefined && doc.versions[doc.versions.length - 1]?.sha256 === w.sha256) continue;
        if (doc === undefined) {
          doc = { id: ulid(), path: w.path, createdSeq: seq, deletedSeq: null, deletedCommitId: null, versions: [] };
          rows.documents.push(doc);
        }
        doc.versions.push({ commitId, seq, sha256: w.sha256, byteSize: w.byteSize, encoding: w.encoding });
      }
      return commitId;
    }

    return {
      tenantId,
      workspaceId,
      commitHook: null,
      resolveVersionToken,
      commit,
      stageBlob,
      head,
      log,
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
      unreadableVersions,
      unreadablePathsAt,
      pathWall,
      renamedFrom,
      purgeCandidate,
    };
  }

  return {
    backendFor(tenantId, workspaceId) {
      const key = `${tenantId}/${workspaceId}`;
      let backend = backends.get(key);
      if (backend === undefined) {
        backend = create(tenantId, workspaceId);
        backends.set(key, backend);
      }
      return backend;
    },
    addAlias(tenantId, workspaceId, legacyOid, commitId) {
      rowsFor(tenantId, workspaceId).aliases.set(legacyOid, commitId);
    },
    blobCount(tenantId) {
      return tenantBlobs.get(tenantId)?.size ?? 0;
    },
  };
}
