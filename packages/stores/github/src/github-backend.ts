// ---------------------------------------------------------------------------
// A `VersionBackend` over one directory of one GitHub branch
// (`github://owner/repo[/dir][#branch]`).
//
// Every DraftMesh commit is a real git commit on the branch; the ref moves
// only fast-forward (`updateRef` with force:false), which is the
// compare-and-set. The workspace's history is the branch's FIRST-PARENT
// history restricted to the workspace directory: a commit is IN the
// workspace iff its `dir` subtree differs from its first parent's (absence
// counts as a value) or its message carries `DraftMesh-Dir: <dir>` naming
// this directory ("/" encodes the repo root). Pushes from other git clients
// that touch the directory therefore show up as versions, with their git
// author. Everything outside the directory — and every symlink, submodule
// and dot-path inside it — is carried over byte for byte: a commit edits the
// tip's root tree with one `createTree(base_tree)`.
//
// Version ids are commit SHAs. A token resolves only when it lies on this
// workspace's chain from the branch tip (walked through memoised `wsHead`),
// so another workspace's commit in the same repository is a typed miss, and
// a caller-supplied sha is never fetched before the walk proved it ours.
// Commits, trees and blobs are immutable, so every read is cached by sha;
// the branch tip is the one mutable fact (cached 2 s for reads, read fresh
// by every commit).
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { isRefusedSyncLocation } from "@draftmesh/contracts/paths";
import {
  DocumentMovedError,
  HeadMovedError,
  InvalidCursorError,
  SourceErasedError,
  VersionNotFoundError,
} from "@draftmesh/engine/version/backend";
import type {
  CommitInput,
  FileContent,
  LogPage,
  SnapshotOptions,
  VersionBackend,
  VersionEntry,
  WorkspaceCommitKind,
} from "@draftmesh/engine/version/backend";
import { contentBytes, toFileContent } from "@draftmesh/engine/version/file-content";
import { StoreBusyError } from "@draftmesh/store-kit/adapter";
import { processWriteMutex } from "@draftmesh/store-kit/mutex";
import type { GitCommit, GitHubApi, GitTree, GitTreeEntry, NewTreeEntry } from "./github-api.js";

export interface GitHubBackendOptions {
  api: GitHubApi;
  owner: string;
  repo: string;
  branch: string;
  dir: string;
  lockKey: string;
  log?: (line: string) => void;
  now?(): number;
  maxCasRetries?: number;
  /** unbounded log() returns at most this many (default 500) + nextCursor */
  logPageCap?: number;
}

/** The backend plus `dropCaches` (the store's `close()`). */
export type GitHubVersionBackend = VersionBackend &
  Required<
    Pick<
      VersionBackend,
      "ancestorWithin" | "resolveVersionToken" | "pathOidAt" | "readFile" | "blobOids" | "readBlob" | "blobEntries"
    >
  > & {
    /** Forget every cached commit, tree, blob and the tip. */
    dropCaches(): void;
  };

const MAIN = "main";
const HEAD_ALIAS = "HEAD";
const SHA_RE = /^[0-9a-f]{40}$/;
/** Commits walked before the boundary is treated as the root. */
const WALK_CAP = 5000;
const TIP_TTL_MS = 2000;
const BLOB_CACHE_BYTES = 64 * 1024 * 1024;
const DEFAULT_LOG_PAGE_CAP = 500;
const DEFAULT_MAX_CAS_RETRIES = 5;
const TRAILER_RE = /^DraftMesh-(Kind|Dir): (.*)$/;
const KINDS: ReadonlySet<string> = new Set<WorkspaceCommitKind>([
  "save",
  "marker",
  "decision",
  "approval",
  "rollback",
  "rename",
  "import",
  "delete",
  "takedown",
]);

const byString = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isValidPath(path: string): boolean {
  return !(path === "" || path.startsWith("/") || path.split("/").some((s) => s === "" || s === "." || s === ".."));
}

function requirePath(path: string): void {
  if (!isValidPath(path)) throw new Error(`version store: invalid path "${path}"`);
}

/** git's blob address: sha1("blob <len>\0" + bytes). */
export function gitBlobSha(bytes: Uint8Array): string {
  return createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");
}

const sha256Hex = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Whole-second ISO-8601 UTC (`2026-11-06T09:30:15Z`). */
function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

interface ParsedMessage {
  message: string;
  kind?: WorkspaceCommitKind;
  /** The `DraftMesh-Dir` trailer's value, or null. */
  dir: string | null;
}

/** Splits a trailing paragraph made only of DraftMesh trailers off a commit message. */
export function parseCommitMessage(raw: string): ParsedMessage {
  const text = raw.replace(/\n+$/, "");
  const at = text.lastIndexOf("\n\n");
  const block = at === -1 ? text : text.slice(at + 2);
  const lines = block.split("\n");
  if (block === "" || !lines.every((l) => TRAILER_RE.test(l))) return { message: text, dir: null };
  let kind: WorkspaceCommitKind | undefined;
  let dir: string | null = null;
  for (const line of lines) {
    const m = TRAILER_RE.exec(line)!;
    if (m[1] === "Kind" && KINDS.has(m[2]!)) kind = m[2] as WorkspaceCommitKind;
    if (m[1] === "Dir") dir = m[2]!;
  }
  return { message: at === -1 ? "" : text.slice(0, at), ...(kind !== undefined ? { kind } : {}), dir };
}

interface VisibleEntry {
  sha: string;
  size: number | undefined;
}

export function createGitHubBackend(opts: GitHubBackendOptions): GitHubVersionBackend {
  const { api, owner, repo, branch } = opts;
  const dir = opts.dir.replace(/^\/+|\/+$/g, "");
  const dirSegs = dir === "" ? [] : dir.split("/");
  const dirToken = dir === "" ? "/" : dir;
  const prefix = dir === "" ? "" : `${dir}/`;
  const now = opts.now ?? (() => Date.now());
  const maxCasRetries = opts.maxCasRetries ?? DEFAULT_MAX_CAS_RETRIES;
  const logPageCap = opts.logPageCap ?? DEFAULT_LOG_PAGE_CAP;
  const log = opts.log ?? (() => {});

  // ---- caches (everything but the tip is keyed by an immutable sha) -------
  let commits = new Map<string, GitCommit>();
  let trees = new Map<string, GitTree>();
  let listings = new Map<string, Map<string, GitTreeEntry>>();
  let visibles = new Map<string, Map<string, VisibleEntry>>();
  let dirShas = new Map<string, string | null>();
  let inWorkspace = new Map<string, boolean>();
  let wsHeads = new Map<string, string | null>();
  let members = new Set<string>();
  let sha256s = new Map<string, string>();
  let knownBlobs = new Set<string>();
  let blobs = new Map<string, Buffer>();
  let blobBytes = 0;
  let tip: { sha: string | null; at: number } | null = null;
  let warnedCap = false;

  const dropCaches = (): void => {
    commits = new Map();
    trees = new Map();
    listings = new Map();
    visibles = new Map();
    dirShas = new Map();
    inWorkspace = new Map();
    wsHeads = new Map();
    members = new Set();
    sha256s = new Map();
    knownBlobs = new Set();
    blobs = new Map();
    blobBytes = 0;
    tip = null;
  };

  const getCommit = async (sha: string): Promise<GitCommit> => {
    let c = commits.get(sha);
    if (c === undefined) {
      c = await api.getCommit(owner, repo, sha);
      commits.set(sha, c);
    }
    return c;
  };

  const getTreeFlat = async (sha: string): Promise<GitTree> => {
    let t = trees.get(sha);
    if (t === undefined) {
      t = await api.getTree(owner, repo, sha, false);
      trees.set(sha, t);
    }
    return t;
  };

  /** The `dir` subtree under `rootTree`: its sha, or the path of a file standing where a folder should be. */
  const walkDir = async (rootTree: string): Promise<{ sha: string | null; blocker: string | null }> => {
    let cur = rootTree;
    for (let i = 0; i < dirSegs.length; i++) {
      const tree = await getTreeFlat(cur);
      const entry = tree.entries.find((e) => e.path === dirSegs[i]);
      if (entry === undefined) return { sha: null, blocker: null };
      if (entry.type !== "tree") return { sha: null, blocker: dirSegs.slice(0, i + 1).join("/") };
      cur = entry.sha;
    }
    return { sha: cur, blocker: null };
  };

  const dirShaOf = async (commitSha: string): Promise<string | null> => {
    if (dirShas.has(commitSha)) return dirShas.get(commitSha)!;
    const c = await getCommit(commitSha);
    const { sha } = await walkDir(c.tree);
    dirShas.set(commitSha, sha);
    return sha;
  };

  /** Every non-folder entry under `treeSha`, by path relative to it. */
  const listAll = async (treeSha: string): Promise<Map<string, GitTreeEntry>> => {
    const cached = listings.get(treeSha);
    if (cached !== undefined) return cached;
    const out = new Map<string, GitTreeEntry>();
    const full = await api.getTree(owner, repo, treeSha, true);
    if (!full.truncated) {
      for (const e of full.entries) if (e.type !== "tree") out.set(e.path, e);
    } else {
      // GitHub stops a recursive listing past its limits: walk folder by folder.
      const stack: Array<{ sha: string; at: string }> = [{ sha: treeSha, at: "" }];
      while (stack.length > 0) {
        const { sha, at } = stack.pop()!;
        for (const e of (await getTreeFlat(sha)).entries) {
          const path = at === "" ? e.path : `${at}/${e.path}`;
          if (e.type === "tree") stack.push({ sha: e.sha, at: path });
          else out.set(path, { ...e, path });
        }
      }
    }
    listings.set(treeSha, out);
    return out;
  };

  /** The files DraftMesh sees: regular blobs at valid, non-refused paths, sorted by path. */
  const visibleOf = async (treeSha: string | null): Promise<Map<string, VisibleEntry>> => {
    if (treeSha === null) return new Map();
    const cached = visibles.get(treeSha);
    if (cached !== undefined) return cached;
    const all = await listAll(treeSha);
    const paths = [...all.keys()].sort(byString);
    const out = new Map<string, VisibleEntry>();
    for (const path of paths) {
      const e = all.get(path)!;
      if (e.type !== "blob" || (e.mode !== "100644" && e.mode !== "100755")) continue;
      if (!isValidPath(path) || isRefusedSyncLocation(path)) continue;
      out.set(path, { sha: e.sha, size: e.size });
    }
    visibles.set(treeSha, out);
    return out;
  };

  const readBlobBytes = async (sha: string, retain = true): Promise<Buffer> => {
    const hit = blobs.get(sha);
    if (hit !== undefined) {
      blobs.delete(sha);
      blobs.set(sha, hit);
      return hit;
    }
    const bytes = Buffer.from(await api.getBlob(owner, repo, sha));
    knownBlobs.add(sha);
    if (retain && bytes.byteLength <= BLOB_CACHE_BYTES) {
      blobs.set(sha, bytes);
      blobBytes += bytes.byteLength;
      for (const [k, v] of blobs) {
        if (blobBytes <= BLOB_CACHE_BYTES) break;
        blobs.delete(k);
        blobBytes -= v.byteLength;
      }
    }
    return bytes;
  };

  const sha256Of = async (gitSha: string): Promise<string> => {
    let s = sha256s.get(gitSha);
    if (s === undefined) {
      s = sha256Hex(await readBlobBytes(gitSha));
      sha256s.set(gitSha, s);
    }
    return s;
  };

  // ---- workspace membership ------------------------------------------------
  /**
   * Do two `dir` subtrees differ in anything but refused (dot-segment) paths? A change only under
   * `.draftmesh/**` (another workspace's slot) or any other dot folder is invisible to this workspace.
   * Compared one level at a time, descending only into subtrees that differ.
   */
  const visiblyDiffers = async (a: string | null, b: string | null, at = ""): Promise<boolean> => {
    if (a === b) return false;
    const listing = async (sha: string | null): Promise<Map<string, GitTreeEntry>> => {
      const out = new Map<string, GitTreeEntry>();
      if (sha === null) return out;
      for (const e of (await getTreeFlat(sha)).entries) {
        if (!isRefusedSyncLocation(at === "" ? e.path : `${at}/${e.path}`)) out.set(e.path, e);
      }
      return out;
    };
    const [la, lb] = await Promise.all([listing(a), listing(b)]);
    for (const name of new Set([...la.keys(), ...lb.keys()])) {
      const ea = la.get(name);
      const eb = lb.get(name);
      if (ea !== undefined && eb !== undefined && ea.sha === eb.sha && ea.mode === eb.mode) continue;
      const sub = at === "" ? name : `${at}/${name}`;
      const treeA = ea?.type === "tree" ? ea.sha : null;
      const treeB = eb?.type === "tree" ? eb.sha : null;
      // A folder on one side only (or both) is compared by its visible content; anything else differs.
      if ((ea === undefined || treeA !== null) && (eb === undefined || treeB !== null)) {
        if (await visiblyDiffers(treeA, treeB, sub)) return true;
        continue;
      }
      return true;
    }
    return false;
  };

  const isIn = async (sha: string): Promise<boolean> => {
    const known = inWorkspace.get(sha);
    if (known !== undefined) return known;
    const c = await getCommit(sha);
    const own = await dirShaOf(sha);
    const parent = c.parents[0];
    const prev = parent === undefined ? null : await dirShaOf(parent);
    const answer = (own !== prev && (await visiblyDiffers(own, prev))) || parseCommitMessage(c.message).dir === dirToken;
    inWorkspace.set(sha, answer);
    return answer;
  };

  /** The newest workspace commit at or below `start` on the first-parent chain. */
  const wsHead = async (start: string | null): Promise<string | null> => {
    const walked: string[] = [];
    let cur = start;
    let answer: string | null = null;
    while (cur !== null) {
      if (wsHeads.has(cur)) {
        answer = wsHeads.get(cur)!;
        break;
      }
      if (walked.length >= WALK_CAP) {
        if (!warnedCap) {
          warnedCap = true;
          log(`github store: history of ${owner}/${repo}#${branch} is deeper than ${WALK_CAP} commits; older versions are not listed`);
        }
        break;
      }
      walked.push(cur);
      if (await isIn(cur)) {
        answer = cur;
        break;
      }
      cur = (await getCommit(cur)).parents[0] ?? null;
    }
    for (const sha of walked) wsHeads.set(sha, answer);
    return answer;
  };

  const parentWs = async (sha: string): Promise<string | null> => {
    const parent = (await getCommit(sha)).parents[0];
    return parent === undefined ? null : wsHead(parent);
  };

  const branchTip = async (fresh: boolean): Promise<string | null> => {
    if (!fresh && tip !== null && now() - tip.at < TIP_TTL_MS) return tip.sha;
    const ref = await api.getRef(owner, repo, branch);
    tip = { sha: ref?.sha ?? null, at: now() };
    return tip.sha;
  };

  const headId = async (): Promise<string | null> => wsHead(await branchTip(false));

  /** True iff `token` is a commit on this workspace's chain from the tip (within the walk cap). */
  const isMember = async (token: string): Promise<boolean> => {
    if (!SHA_RE.test(token)) return false;
    if (members.has(token)) return true;
    let cur = await headId();
    for (let steps = 0; cur !== null && steps < WALK_CAP; steps++) {
      members.add(cur);
      if (cur === token) return true;
      cur = await parentWs(cur);
    }
    return false;
  };

  const resolveRef = async (ref: string | undefined): Promise<string | null> => {
    if (ref === undefined || ref === MAIN || ref === HEAD_ALIAS) return headId();
    return (await isMember(ref)) ? ref : null;
  };

  const requireRef = async (ref: string): Promise<string> => {
    const id = await resolveRef(ref);
    if (id === null) throw new VersionNotFoundError(ref);
    return id;
  };

  const filesAt = async (ref: string, include?: (path: string) => boolean): Promise<Map<string, VisibleEntry>> => {
    const id = await requireRef(ref);
    const all = await visibleOf(await dirShaOf(id));
    if (include === undefined) return all;
    const out = new Map<string, VisibleEntry>();
    for (const [path, e] of all) if (include(path)) out.set(path, e);
    return out;
  };

  const entryOf = async (sha: string): Promise<VersionEntry> => {
    const c = await getCommit(sha);
    const parsed = parseCommitMessage(c.message);
    return {
      id: sha,
      message: parsed.message,
      createdAt: new Date(c.author.date).toISOString(),
      authorName: c.author.name,
      authorEmail: c.author.email,
      committerName: c.committer.name,
      committerEmail: c.committer.email,
      ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
    };
  };

  // ---- reads ---------------------------------------------------------------
  async function head(ref?: string): Promise<string | null> {
    return resolveRef(ref);
  }

  async function logPage(o?: { limit?: number; cursor?: string | null; ref?: string }): Promise<LogPage> {
    const cursor = o?.cursor ?? null;
    let cur: string | null;
    if (cursor !== null) {
      if (!(await isMember(cursor))) throw new InvalidCursorError(cursor);
      cur = await parentWs(cursor);
    } else {
      cur = await resolveRef(o?.ref);
    }
    const cap =
      o?.limit === undefined ? logPageCap : Number.isFinite(o.limit) ? Math.max(0, Math.trunc(o.limit)) : logPageCap;
    const entries: VersionEntry[] = [];
    while (cur !== null && entries.length < cap) {
      entries.push(await entryOf(cur));
      cur = await parentWs(cur);
    }
    const last = entries[entries.length - 1];
    return { entries, nextCursor: cur !== null && last !== undefined ? last.id : null };
  }

  async function ancestorWithin(tipRef: string, candidate: string, limit: number): Promise<boolean> {
    let cur = await resolveRef(tipRef);
    for (let i = 0; cur !== null && i < limit; i++) {
      if (cur === candidate) return true;
      cur = await parentWs(cur);
    }
    return false;
  }

  async function resolveVersionToken(token: string): Promise<string | null> {
    return (await isMember(token)) ? token : null;
  }

  async function diff(
    refA: string,
    refB: string
  ): Promise<{ path: string; status: "added" | "modified" | "deleted" }[]> {
    const a = await filesAt(refA);
    const b = await filesAt(refB);
    const out: { path: string; status: "added" | "modified" | "deleted" }[] = [];
    for (const [path, e] of b) {
      const before = a.get(path);
      if (before === undefined) out.push({ path, status: "added" });
      else if (before.sha !== e.sha) out.push({ path, status: "modified" });
    }
    for (const path of a.keys()) if (!b.has(path)) out.push({ path, status: "deleted" });
    out.sort((x, y) => byString(x.path, y.path));
    return out;
  }

  async function pathOidAt(ref: string, path: string): Promise<string | null> {
    return (await filesAt(ref)).get(path)?.sha ?? null;
  }

  async function readFile(ref: string, path: string): Promise<FileContent | null> {
    const e = (await filesAt(ref)).get(path);
    return e === undefined ? null : toFileContent(await readBlobBytes(e.sha));
  }

  async function blobOids(ref: string, snapOpts?: SnapshotOptions): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const [path, e] of await filesAt(ref, snapOpts?.include)) out.set(path, e.sha);
    return out;
  }

  async function blobEntries(
    ref: string,
    snapOpts?: SnapshotOptions
  ): Promise<Map<string, { oid: string; bytes: number }>> {
    const out = new Map<string, { oid: string; bytes: number }>();
    for (const [path, e] of await filesAt(ref, snapOpts?.include)) {
      const bytes = e.size ?? (await readBlobBytes(e.sha)).byteLength;
      out.set(path, { oid: e.sha, bytes });
    }
    return out;
  }

  async function readBlob(oid: string, readOpts?: { cache?: boolean }): Promise<FileContent> {
    return toFileContent(await readBlobBytes(oid, readOpts?.cache !== false));
  }

  async function snapshot(ref: string, snapOpts?: SnapshotOptions): Promise<Record<string, FileContent>> {
    const files = [...(await filesAt(ref, snapOpts?.include))];
    const out: Record<string, FileContent> = {};
    const contents: FileContent[] = new Array(files.length);
    const WIDTH = 8;
    for (let i = 0; i < files.length; i += WIDTH) {
      await Promise.all(
        files.slice(i, i + WIDTH).map(async ([, e], j) => {
          contents[i + j] = toFileContent(await readBlobBytes(e.sha));
        })
      );
    }
    files.forEach(([path], i) => {
      out[path] = contents[i]!;
    });
    return out;
  }

  async function parentOf(ref?: string): Promise<string | null> {
    const id = await resolveRef(ref);
    return id === null ? null : parentWs(id);
  }

  // ---- commit ----------------------------------------------------------------
  async function commit(input: CommitInput): Promise<string> {
    if (input.ref !== undefined && input.ref !== MAIN && input.ref !== HEAD_ALIAS) {
      throw new Error(`version store: only "${MAIN}" exists; cannot commit to ref "${input.ref}"`);
    }
    if (input.staged !== undefined && Object.keys(input.staged).length > 0) {
      throw new Error("version store: this store does not accept staged blobs");
    }
    const paths = Object.keys(input.files);
    for (const path of paths) requirePath(path);
    const deletePaths = [...new Set(input.deletePaths ?? [])].filter((p) => !Object.hasOwn(input.files, p));
    for (const path of deletePaths) requirePath(path);
    const sorted = [...paths].sort(byString);
    for (let i = 0; i + 1 < sorted.length; i++) {
      if (sorted[i + 1]!.startsWith(`${sorted[i]}/`)) {
        throw new Error(`version store: "${sorted[i]}" cannot be both a file and a folder in one commit`);
      }
    }
    const written = new Map<string, { bytes: Buffer; sha: string }>();
    for (const path of sorted) {
      const bytes = contentBytes(input.files[path]!);
      written.set(path, { bytes, sha: gitBlobSha(bytes) });
    }
    const sources = input.expectedSources ?? {};
    for (const path of Object.keys(sources)) {
      if (!written.has(path)) {
        throw new Error(`version store: "${path}" has an expected source but is not written by this commit`);
      }
    }

    return processWriteMutex.run(opts.lockKey, async () => {
      const gone: string[] = [];
      for (const [path, version] of Object.entries(sources)) {
        const id = await resolveRef(version);
        const at = id === null ? undefined : (await visibleOf(await dirShaOf(id))).get(path);
        if (at === undefined || at.sha !== written.get(path)!.sha) gone.push(path);
      }
      if (gone.length > 0) throw new SourceErasedError(gone.sort(byString));

      const authorDate = isoSeconds(input.author.timestampMs ?? now());
      const trailers = [
        ...(input.kind !== undefined ? [`DraftMesh-Kind: ${input.kind}`] : []),
        `DraftMesh-Dir: ${dirToken}`,
      ].join("\n");
      const message = `${input.message}\n\n${trailers}`;

      for (let attempt = 0; attempt <= maxCasRetries; attempt++) {
        const base = await branchTip(true);
        if (base === null) throw new Error(`version store: GitHub branch ${branch} no longer exists in ${owner}/${repo}`);
        const w = await wsHead(base);
        if (input.expectedHead !== undefined && input.expectedHead !== w) {
          throw new HeadMovedError(input.expectedHead, w);
        }
        const baseCommit = await getCommit(base);
        const loc = await walkDir(baseCommit.tree);
        const all = loc.sha === null ? new Map<string, GitTreeEntry>() : await listAll(loc.sha);
        const visible = await visibleOf(loc.sha);

        const moved: string[] = [];
        for (const [path, want] of Object.entries(input.expectedDocuments ?? {})) {
          const e = visible.get(path);
          const have = e === undefined ? null : await sha256Of(e.sha);
          if (have !== want) moved.push(path);
        }
        if (moved.length > 0) throw new DocumentMovedError(moved.sort(byString));

        const present = new Set<string>();
        for (const e of all.values()) present.add(e.sha);
        const del = (path: string): NewTreeEntry => ({ path: prefix + path, mode: "100644", type: "blob", sha: null });
        const changes = new Map<string, NewTreeEntry>();
        if (loc.blocker !== null && written.size > 0) {
          // Never delete outside the workspace to make room for it.
          throw new Error(
            `version store: "${loc.blocker}" in ${owner}/${repo} is not a folder, so the workspace folder "${dir}" can't be created`
          );
        }
        for (const [path, w2] of written) {
          const existing = all.get(path);
          if (
            existing !== undefined &&
            existing.type === "blob" &&
            (existing.mode === "100644" || existing.mode === "100755") &&
            existing.sha === w2.sha
          ) {
            continue; // unchanged bytes: the tree keeps the entry (and its mode)
          }
          if (!knownBlobs.has(w2.sha) && !present.has(w2.sha)) {
            const uploaded = await api.createBlob(owner, repo, w2.bytes);
            if (uploaded !== w2.sha) throw new Error("version store: GitHub stored a blob under an unexpected address");
          }
          knownBlobs.add(w2.sha);
          changes.set(prefix + path, { path: prefix + path, mode: "100644", type: "blob", sha: w2.sha });
          // A file replacing a folder: every entry under it goes.
          const under = `${path}/`;
          for (const p of all.keys()) if (p.startsWith(under)) changes.set(prefix + p, del(p));
          // A folder needed where a file stands: the file goes.
          const segs = path.split("/");
          for (let i = 1; i < segs.length; i++) {
            const q = segs.slice(0, i).join("/");
            if (all.has(q)) changes.set(prefix + q, del(q));
          }
        }
        for (const path of deletePaths) {
          if (all.has(path) && !changes.has(prefix + path)) changes.set(prefix + path, del(path));
        }

        const tree =
          changes.size === 0
            ? baseCommit.tree
            : await api.createTree(
                owner,
                repo,
                baseCommit.tree,
                [...changes.values()].sort((a, b) => byString(a.path, b.path))
              );
        const sha = await api.createCommit(owner, repo, {
          message,
          tree,
          parents: [base],
          author: { name: input.author.name, email: input.author.email, date: authorDate },
          ...(input.committer !== undefined
            ? { committer: { name: input.committer.name, email: input.committer.email, date: authorDate } }
            : {}),
        });
        const outcome = await api.updateRef(owner, repo, branch, sha);
        if (outcome === "ok") {
          tip = { sha, at: now() };
          inWorkspace.set(sha, true);
          wsHeads.set(sha, sha);
          members.add(sha);
          return sha;
        }
      }
      throw new StoreBusyError();
    });
  }

  return {
    commit,
    log: logPage,
    ancestorWithin,
    resolveVersionToken,
    diff,
    pathOidAt,
    head,
    snapshot,
    readFile,
    blobOids,
    readBlob,
    blobEntries,
    parentOf,
    dropCaches,
  };
}
