// ---------------------------------------------------------------------------
// An in-memory `GitHubApi` with git-exact object hashing (blob / tree / commit
// SHA-1 over git's own object encodings), for the GitHub backend's tests and
// the store contract run. No network, no git binary.
//
// It models exactly the slice of the GitHub git-data API the backend uses:
// refs move only fast-forward (`updateRef` is `force:false`), `createTree`
// applies `sha:null` deletions to the base tree first (pruning folders left
// empty) and then inserts entries (creating folders), refusing a blob under an
// existing blob path with a 422 as GitHub does. `getRef` on a repository with
// no commits answers 409 (`empty_repository`).
//
// Test hooks: `pushExternal` (another git client pushing), `injectRefRaces`
// (the next n `updateRef`s lose a race to an outside empty commit),
// `truncateRecursiveTreesOver` and `calls` (GitHubApi method names only, for
// cache tests).
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import { GitHubApiError } from "./github-api.js";
import type {
  GitCommit,
  GitHubApi,
  GitMode,
  GitPerson,
  GitTree,
  GitTreeEntry,
  NewTreeEntry,
} from "./github-api.js";

export interface FakeGitHubApi extends GitHubApi {
  createRepo(owner: string, repo: string, opts?: { defaultBranch?: string; empty?: boolean }): void;
  /** Another git client pushing: commits files (string|bytes, null = delete) onto branch; returns sha. */
  pushExternal(
    owner: string,
    repo: string,
    branch: string,
    files: Record<string, string | Uint8Array | null>,
    message?: string
  ): Promise<string>;
  /** The next n updateRef calls answer not_fast_forward after a pushExternal of an empty commit. */
  injectRefRaces(n: number): void;
  /** getTree(recursive) answers truncated:true for trees with more than n entries. */
  truncateRecursiveTreesOver(n: number | null): void;
  readonly calls: string[];
}

type StoredCommit = Omit<GitCommit, "sha">;

type StoredObject =
  | { type: "blob"; bytes: Buffer }
  | { type: "tree"; entries: TreeItem[] }
  | { type: "commit"; commit: StoredCommit };

interface TreeItem {
  name: string;
  mode: GitMode;
  type: "blob" | "tree" | "commit";
  sha: string;
}

interface FakeRepo {
  defaultBranch: string;
  objects: Map<string, StoredObject>;
  refs: Map<string, string>;
}

/** A mutable folder while `createTree` edits a copy of the base tree. */
interface MutableDir {
  kind: "dir";
  children: Map<string, MutableDir | MutableLeaf>;
}
interface MutableLeaf {
  kind: "leaf";
  mode: GitMode;
  type: "blob" | "commit";
  sha: string;
}

interface EditEntry {
  path: string;
  mode: string;
  type: string;
  sha: string | null;
}

const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function sha1(type: string, body: Buffer): string {
  return createHash("sha1")
    .update(Buffer.concat([Buffer.from(`${type} ${body.byteLength}\0`, "utf8"), body]))
    .digest("hex");
}

/** git's tree order: byte order of names, a folder's name compared as if it ended in "/". */
function treeSortKey(item: TreeItem): Buffer {
  return Buffer.from(item.type === "tree" ? `${item.name}/` : item.name, "utf8");
}

function encodeTree(entries: TreeItem[]): Buffer {
  const sorted = [...entries].sort((a, b) => Buffer.compare(treeSortKey(a), treeSortKey(b)));
  const parts: Buffer[] = [];
  for (const e of sorted) {
    const mode = e.mode === "040000" ? "40000" : e.mode;
    parts.push(Buffer.from(`${mode} ${e.name}\0`, "utf8"), Buffer.from(e.sha, "hex"));
  }
  return Buffer.concat(parts);
}

function unixSeconds(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new GitHubApiError(`invalid date ${iso}`, "unprocessable", 422, null);
  return Math.floor(ms / 1000);
}

function isoSeconds(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function encodeCommit(c: StoredCommit): Buffer {
  const person = (p: GitPerson) => `${p.name} <${p.email}> ${unixSeconds(p.date)} +0000`;
  let head = `tree ${c.tree}\n`;
  for (const p of c.parents) head += `parent ${p}\n`;
  head += `author ${person(c.author)}\ncommitter ${person(c.committer)}\n\n`;
  return Buffer.from(head + c.message, "utf8");
}

function notFound(what: string): GitHubApiError {
  return new GitHubApiError(`Not Found (${what})`, "not_found", 404, null);
}
function unprocessable(what: string): GitHubApiError {
  return new GitHubApiError(what, "unprocessable", 422, null);
}

export function createFakeGitHubApi(): FakeGitHubApi {
  const repos = new Map<string, FakeRepo>();
  const calls: string[] = [];
  let pendingRaces = 0;
  let truncateOver: number | null = null;
  let externalClock = Date.UTC(2026, 0, 1, 0, 0, 0) / 1000;

  const repoOf = (owner: string, repo: string): FakeRepo => {
    const r = repos.get(`${owner}/${repo}`);
    if (r === undefined) throw notFound(`${owner}/${repo}`);
    return r;
  };

  const put = (r: FakeRepo, sha: string, obj: StoredObject): string => {
    if (!r.objects.has(sha)) r.objects.set(sha, obj);
    return sha;
  };
  const putBlob = (r: FakeRepo, bytes: Uint8Array): string => {
    const buf = Buffer.from(bytes);
    return put(r, sha1("blob", buf), { type: "blob", bytes: buf });
  };
  const putTree = (r: FakeRepo, entries: TreeItem[]): string => {
    const sorted = [...entries].sort((a, b) => Buffer.compare(treeSortKey(a), treeSortKey(b)));
    return put(r, sha1("tree", encodeTree(sorted)), { type: "tree", entries: sorted.map((e) => ({ ...e })) });
  };
  const putCommit = (r: FakeRepo, c: StoredCommit): string =>
    put(r, sha1("commit", encodeCommit(c)), {
      type: "commit",
      commit: { ...c, parents: [...c.parents], author: { ...c.author }, committer: { ...c.committer } },
    });

  const treeObj = (r: FakeRepo, sha: string): TreeItem[] => {
    const o = r.objects.get(sha);
    if (o === undefined || o.type !== "tree") throw notFound(`tree ${sha}`);
    return o.entries;
  };
  const commitObj = (r: FakeRepo, sha: string): StoredCommit => {
    const o = r.objects.get(sha);
    if (o === undefined || o.type !== "commit") throw notFound(`commit ${sha}`);
    return o.commit;
  };

  const loadDir = (r: FakeRepo, sha: string | null): MutableDir => {
    const dir: MutableDir = { kind: "dir", children: new Map() };
    if (sha === null) return dir;
    for (const e of treeObj(r, sha)) {
      dir.children.set(
        e.name,
        e.type === "tree" ? loadDir(r, e.sha) : { kind: "leaf", mode: e.mode, type: e.type, sha: e.sha }
      );
    }
    return dir;
  };
  /** Writes `dir` bottom-up; null when it holds nothing (an empty folder vanishes). */
  const storeDir = (r: FakeRepo, dir: MutableDir, isRoot: boolean): string | null => {
    const entries: TreeItem[] = [];
    for (const [name, child] of dir.children) {
      if (child.kind === "dir") {
        const sha = storeDir(r, child, false);
        if (sha !== null) entries.push({ name, mode: "040000", type: "tree", sha });
      } else {
        entries.push({ name, mode: child.mode, type: child.type, sha: child.sha });
      }
    }
    if (entries.length === 0 && !isRoot) return null;
    return putTree(r, entries);
  };

  const splitPath = (path: string): string[] => {
    const segs = path.split("/");
    if (path === "" || segs.some((s) => s === "")) throw unprocessable(`invalid tree path "${path}"`);
    return segs;
  };

  const editTree = (r: FakeRepo, baseTree: string | null, entries: ReadonlyArray<EditEntry>): string => {
    const root = loadDir(r, baseTree);
    // 1. Deletions, against the base tree.
    for (const e of entries) {
      if (e.sha !== null) continue;
      const segs = splitPath(e.path);
      let dir: MutableDir = root;
      let reachable = true;
      for (const seg of segs.slice(0, -1)) {
        const next = dir.children.get(seg);
        if (next === undefined || next.kind !== "dir") {
          reachable = false;
          break;
        }
        dir = next;
      }
      const last = segs[segs.length - 1]!;
      if (!reachable || !dir.children.has(last)) throw unprocessable(`cannot delete missing path "${e.path}"`);
      dir.children.delete(last);
    }
    // Folders the deletions emptied vanish before anything is inserted.
    const prune = (d: MutableDir): void => {
      for (const [name, child] of [...d.children]) {
        if (child.kind !== "dir") continue;
        prune(child);
        if (child.children.size === 0) d.children.delete(name);
      }
    };
    prune(root);
    // 2. Inserts, creating folders.
    for (const e of entries) {
      if (e.sha === null) continue;
      const segs = splitPath(e.path);
      let dir: MutableDir = root;
      for (const seg of segs.slice(0, -1)) {
        let next = dir.children.get(seg);
        if (next === undefined) {
          next = { kind: "dir", children: new Map() };
          dir.children.set(seg, next);
        }
        if (next.kind !== "dir") throw unprocessable(`"${e.path}" would go under the file "${seg}"`);
        dir = next;
      }
      const last = segs[segs.length - 1]!;
      if (e.type === "tree") {
        dir.children.set(last, loadDir(r, e.sha));
        continue;
      }
      const existing = dir.children.get(last);
      if (existing !== undefined && existing.kind === "dir") {
        throw unprocessable(`"${e.path}" is a folder in the base tree`);
      }
      if (e.type === "blob") {
        const o = r.objects.get(e.sha);
        if (o === undefined || o.type !== "blob") throw unprocessable(`no blob ${e.sha}`);
      }
      dir.children.set(last, {
        kind: "leaf",
        mode: e.mode as GitMode,
        type: e.type === "commit" ? "commit" : "blob",
        sha: e.sha,
      });
    }
    return storeDir(r, root, true) ?? EMPTY_TREE_SHA;
  };

  const listTree = (r: FakeRepo, sha: string, recursive: boolean, prefix: string, out: GitTreeEntry[]): void => {
    for (const e of treeObj(r, sha)) {
      const path = prefix === "" ? e.name : `${prefix}/${e.name}`;
      const entry: GitTreeEntry = { path, mode: e.mode, type: e.type, sha: e.sha };
      if (e.type === "blob") {
        const o = r.objects.get(e.sha);
        if (o !== undefined && o.type === "blob") entry.size = o.bytes.byteLength;
      }
      out.push(entry);
      if (recursive && e.type === "tree") listTree(r, e.sha, true, path, out);
    }
  };

  const outsideCommit = (r: FakeRepo, tree: string, parent: string | null, message: string): string => {
    externalClock += 1;
    const person = { name: "Outside Dev", email: "outside@example.com", date: isoSeconds(externalClock) };
    return putCommit(r, { tree, parents: parent === null ? [] : [parent], message, author: person, committer: person });
  };

  const api: FakeGitHubApi = {
    calls,

    createRepo(owner, repo, opts = {}) {
      const r: FakeRepo = { defaultBranch: opts.defaultBranch ?? "main", objects: new Map(), refs: new Map() };
      repos.set(`${owner}/${repo}`, r);
      putTree(r, []);
      if (opts.empty === true) return;
      const readme = putBlob(r, Buffer.from(`# ${repo}\n`, "utf8"));
      const tree = putTree(r, [{ name: "README.md", mode: "100644", type: "blob", sha: readme }]);
      const person = { name: "Repo Owner", email: "owner@example.com", date: "2026-01-01T00:00:00Z" };
      const root = putCommit(r, { tree, parents: [], message: "Initial commit\n", author: person, committer: person });
      r.refs.set(r.defaultBranch, root);
    },

    async pushExternal(owner, repo, branch, files, message = "outside push\n") {
      const r = repoOf(owner, repo);
      const tip = r.refs.get(branch) ?? null;
      if (tip === null && r.refs.size > 0) throw notFound(`branch ${branch}`);
      const base = tip === null ? null : commitObj(r, tip).tree;
      const existing = new Set<string>();
      if (base !== null) {
        const all: GitTreeEntry[] = [];
        listTree(r, base, true, "", all);
        for (const e of all) existing.add(e.path);
      }
      const entries: EditEntry[] = [];
      for (const path of Object.keys(files).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
        const content = files[path];
        if (content === null || content === undefined) {
          if (existing.has(path)) entries.push({ path, mode: "100644", type: "blob", sha: null });
          continue;
        }
        const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
        entries.push({ path, mode: "100644", type: "blob", sha: putBlob(r, bytes) });
      }
      const tree = editTree(r, base, entries);
      const sha = outsideCommit(r, tree, tip, message);
      r.refs.set(branch, sha);
      return sha;
    },

    injectRefRaces(n) {
      pendingRaces = Math.max(0, Math.trunc(n));
    },

    truncateRecursiveTreesOver(n) {
      truncateOver = n;
    },

    async getRepo(owner, repo) {
      calls.push("getRepo");
      return { defaultBranch: repoOf(owner, repo).defaultBranch };
    },

    async getRef(owner, repo, branch) {
      calls.push("getRef");
      const r = repoOf(owner, repo);
      if (r.refs.size === 0) {
        throw new GitHubApiError("Git Repository is empty.", "empty_repository", 409, null);
      }
      const sha = r.refs.get(branch);
      return sha === undefined ? null : { sha };
    },

    async updateRef(owner, repo, branch, sha) {
      calls.push("updateRef");
      const r = repoOf(owner, repo);
      const current = r.refs.get(branch);
      if (current === undefined) throw unprocessable("Reference does not exist");
      const next = commitObj(r, sha);
      if (pendingRaces > 0) {
        pendingRaces -= 1;
        r.refs.set(branch, outsideCommit(r, commitObj(r, current).tree, current, "racing outside commit\n"));
        return "not_fast_forward";
      }
      if (current === sha) return "ok";
      if (next.parents[0] !== current) return "not_fast_forward";
      r.refs.set(branch, sha);
      return "ok";
    },

    async createBlob(owner, repo, bytes) {
      calls.push("createBlob");
      return putBlob(repoOf(owner, repo), bytes);
    },

    async getBlob(owner, repo, sha) {
      calls.push("getBlob");
      const o = repoOf(owner, repo).objects.get(sha);
      if (o === undefined || o.type !== "blob") throw notFound(`blob ${sha}`);
      return new Uint8Array(o.bytes);
    },

    async getTree(owner, repo, sha, recursive): Promise<GitTree> {
      calls.push("getTree");
      const r = repoOf(owner, repo);
      const entries: GitTreeEntry[] = [];
      listTree(r, sha, recursive, "", entries);
      if (recursive && truncateOver !== null && entries.length > truncateOver) {
        return { sha, entries: entries.slice(0, truncateOver), truncated: true };
      }
      return { sha, entries, truncated: false };
    },

    async createTree(owner, repo, baseTree, entries: NewTreeEntry[]) {
      calls.push("createTree");
      const r = repoOf(owner, repo);
      if (baseTree !== null) treeObj(r, baseTree);
      return editTree(r, baseTree, entries);
    },

    async getCommit(owner, repo, sha) {
      calls.push("getCommit");
      const c = commitObj(repoOf(owner, repo), sha);
      return {
        sha,
        tree: c.tree,
        parents: [...c.parents],
        message: c.message,
        author: { ...c.author },
        committer: { ...c.committer },
      };
    },

    async createCommit(owner, repo, input) {
      calls.push("createCommit");
      const r = repoOf(owner, repo);
      treeObj(r, input.tree);
      for (const p of input.parents) commitObj(r, p);
      const norm = (p: GitPerson): GitPerson => ({ name: p.name, email: p.email, date: isoSeconds(unixSeconds(p.date)) });
      const author = norm(input.author);
      return putCommit(r, {
        tree: input.tree,
        parents: [...input.parents],
        message: input.message,
        author,
        committer: input.committer !== undefined ? norm(input.committer) : author,
      });
    },
  };
  return api;
}
