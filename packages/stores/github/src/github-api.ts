// A small, dependency-free GitHub REST client over global `fetch`: the nine
// Git Data API calls the GitHub store needs. No Octokit, no isomorphic-git, no
// logging. The non-fast-forward ref update is the store's compare-and-set, so
// `updateRef` is never retried (a retried PATCH could double-move a ref).

export type GitMode = "100644" | "100755" | "040000" | "160000" | "120000";
export interface GitTreeEntry { path: string; mode: GitMode; type: "blob" | "tree" | "commit"; sha: string; size?: number }
export interface GitTree { sha: string; entries: GitTreeEntry[]; truncated: boolean }
export interface GitPerson { name: string; email: string; date: string }
export interface GitCommit { sha: string; tree: string; parents: string[]; message: string; author: GitPerson; committer: GitPerson }
/** createTree entry: sha null deletes `path` from base_tree. */
export interface NewTreeEntry { path: string; mode: "100644" | "040000"; type: "blob" | "tree"; sha: string | null }
export type GitHubApiErrorCode =
  | "unauthorized" | "forbidden" | "not_found" | "empty_repository" | "unprocessable"
  | "rate_limited" | "server" | "network";

export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly code: GitHubApiErrorCode,
    readonly status: number | null,
    readonly retryAfterMs: number | null,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

export interface GitHubApi {
  getRepo(owner: string, repo: string): Promise<{ defaultBranch: string }>;
  getRef(owner: string, repo: string, branch: string): Promise<{ sha: string } | null>;
  updateRef(owner: string, repo: string, branch: string, sha: string): Promise<"ok" | "not_fast_forward">;
  createBlob(owner: string, repo: string, bytes: Uint8Array): Promise<string>;
  getBlob(owner: string, repo: string, sha: string): Promise<Uint8Array>;
  getTree(owner: string, repo: string, sha: string, recursive: boolean): Promise<GitTree>;
  createTree(owner: string, repo: string, baseTree: string | null, entries: NewTreeEntry[]): Promise<string>;
  getCommit(owner: string, repo: string, sha: string): Promise<GitCommit>;
  createCommit(
    owner: string,
    repo: string,
    input: { message: string; tree: string; parents: string[]; author: GitPerson; committer?: GitPerson },
  ): Promise<string>;
}

export interface FetchGitHubApiOptions {
  token: string | null;
  apiUrl?: string;
  fetch?: typeof globalThis.fetch;
  userAgent?: string;
  timeoutMs?: number;
  maxRetries?: number;
}

const DEFAULT_API_URL = "https://api.github.com";
const DEFAULT_USER_AGENT = "draftmesh-store-github";
const SHA_RE = /^[0-9a-f]{40}$/;
const MAX_RETRY_AFTER_MS = 10_000;
const BACKOFF_BASE_MS = 100;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function normaliseApiUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new GitHubApiError("GitHub API URL is not a valid URL", "unprocessable", null, null);
  }
  const ok =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!ok) {
    throw new GitHubApiError(
      "GitHub API URL must use https (http only for a loopback host)",
      "unprocessable",
      null,
      null,
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new GitHubApiError(
      "GitHub API URL must not carry credentials, a query or a fragment",
      "unprocessable",
      null,
      null,
    );
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** One escaped path segment. Dot segments are refused: the URL parser resolves
 *  `..` (and `%2e%2e`) even when percent-encoded, so escaping cannot neutralise them. */
function seg(value: string, what: string): string {
  if (value === "" || value === "." || value === "..") {
    throw new GitHubApiError(`Invalid GitHub ${what}`, "unprocessable", null, null);
  }
  return encodeURIComponent(value);
}

function branchPath(branch: string): string {
  return branch.split("/").map((s) => seg(s, "branch name")).join("/");
}

function repoPath(owner: string, repo: string): string {
  return `/repos/${seg(owner, "owner")}/${seg(repo, "repository")}`;
}

function badResponse(): GitHubApiError {
  return new GitHubApiError("GitHub API returned an unexpected response", "server", null, null);
}

function sha(value: unknown): string {
  if (typeof value !== "string" || !SHA_RE.test(value)) throw badResponse();
  return value;
}

function str(value: unknown): string {
  if (typeof value !== "string") throw badResponse();
  return value;
}

function obj(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw badResponse();
  return value as Record<string, unknown>;
}

function person(value: unknown): GitPerson {
  const p = obj(value);
  return { name: str(p.name), email: str(p.email), date: str(p.date) };
}

const MODES = new Set<string>(["100644", "100755", "040000", "160000", "120000"]);
const TYPES = new Set<string>(["blob", "tree", "commit"]);

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RawResponse {
  status: number;
  body: unknown;
}

export function createFetchGitHubApi(opts: FetchGitHubApiOptions): GitHubApi {
  const base = normaliseApiUrl(opts.apiUrl ?? DEFAULT_API_URL);
  const doFetch = opts.fetch ?? globalThis.fetch;
  const token = opts.token;
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxRetries = Math.max(0, opts.maxRetries ?? 2);

  /** GitHub's own `message`, truncated, with the token scrubbed defensively. */
  function githubMessage(body: unknown): string {
    if (body === null || typeof body !== "object") return "";
    const m = (body as Record<string, unknown>).message;
    if (typeof m !== "string") return "";
    let out = m.slice(0, 200);
    if (token) out = out.split(token).join("[redacted]");
    return out;
  }

  function errorFor(status: number, headers: Headers, body: unknown): GitHubApiError {
    const ghMsg = githubMessage(body);
    const msg = `GitHub API refused the request (${status})${ghMsg ? `: ${ghMsg}` : ""}`;
    const rateLimited =
      status === 429 ||
      (status === 403 &&
        (headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(ghMsg)));
    if (rateLimited) {
      return new GitHubApiError(msg, "rate_limited", status, retryAfter(headers));
    }
    if (status === 401) return new GitHubApiError(msg, "unauthorized", status, null);
    if (status === 403) return new GitHubApiError(msg, "forbidden", status, null);
    if (status === 404) return new GitHubApiError(msg, "not_found", status, null);
    if (status === 409) return new GitHubApiError(msg, "empty_repository", status, null);
    if (status >= 500) return new GitHubApiError(msg, "server", status, null);
    return new GitHubApiError(msg, "unprocessable", status, null);
  }

  function retryAfter(headers: Headers): number | null {
    const ra = headers.get("retry-after");
    if (ra !== null && /^\d+$/.test(ra.trim())) return Number(ra.trim()) * 1000;
    const reset = headers.get("x-ratelimit-reset");
    if (reset !== null && /^\d+$/.test(reset.trim())) {
      return Math.max(0, Number(reset.trim()) * 1000 - Date.now());
    }
    return null;
  }

  async function once(method: string, path: string, body: unknown): Promise<RawResponse> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": userAgent,
    };
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res: Response;
    let parsed: unknown = null;
    try {
      res = await doFetch(`${base}${path}`, init);
      const text = await res.text();
      if (text.length > 0) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
          if (res.ok) throw badResponse();
        }
      }
    } catch (err) {
      if (err instanceof GitHubApiError) throw err;
      throw new GitHubApiError("GitHub API request failed (network)", "network", null, null);
    }
    if (!res.ok) throw errorFor(res.status, res.headers, parsed);
    return { status: res.status, body: parsed };
  }

  async function request(
    method: string,
    path: string,
    body: unknown,
    retryable: boolean,
  ): Promise<RawResponse> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(method, path, body);
      } catch (err) {
        if (!(err instanceof GitHubApiError) || !retryable || attempt >= maxRetries) throw err;
        let delay: number;
        if (err.code === "server" || err.code === "network") {
          delay = BACKOFF_BASE_MS * 2 ** attempt;
        } else if (
          err.code === "rate_limited" &&
          err.retryAfterMs !== null &&
          err.retryAfterMs <= MAX_RETRY_AFTER_MS
        ) {
          delay = err.retryAfterMs;
        } else {
          throw err;
        }
        await sleep(delay);
      }
    }
  }

  return {
    async getRepo(owner, repo) {
      const { body } = await request("GET", repoPath(owner, repo), undefined, true);
      return { defaultBranch: str(obj(body).default_branch) };
    },

    async getRef(owner, repo, branch) {
      try {
        const { body } = await request(
          "GET",
          `${repoPath(owner, repo)}/git/ref/heads/${branchPath(branch)}`,
          undefined,
          true,
        );
        return { sha: sha(obj(obj(body).object).sha) };
      } catch (err) {
        if (err instanceof GitHubApiError && err.code === "not_found") return null;
        throw err;
      }
    },

    async updateRef(owner, repo, branch, newSha) {
      try {
        await request(
          "PATCH",
          `${repoPath(owner, repo)}/git/refs/heads/${branchPath(branch)}`,
          { sha: newSha, force: false },
          false,
        );
        return "ok";
      } catch (err) {
        if (
          err instanceof GitHubApiError &&
          err.status === 422 &&
          /fast[\s-]?forward/i.test(err.message)
        ) {
          return "not_fast_forward";
        }
        throw err;
      }
    },

    async createBlob(owner, repo, bytes) {
      const { body } = await request(
        "POST",
        `${repoPath(owner, repo)}/git/blobs`,
        { content: toBase64(bytes), encoding: "base64" },
        true,
      );
      return sha(obj(body).sha);
    },

    async getBlob(owner, repo, blobSha) {
      const { body } = await request(
        "GET",
        `${repoPath(owner, repo)}/git/blobs/${seg(blobSha, "sha")}`,
        undefined,
        true,
      );
      const b = obj(body);
      const content = str(b.content);
      if (b.encoding === "base64") {
        return new Uint8Array(Buffer.from(content.replace(/\s+/g, ""), "base64"));
      }
      if (b.encoding === "utf-8" || b.encoding === "utf8") {
        return new TextEncoder().encode(content);
      }
      throw badResponse();
    },

    async getTree(owner, repo, treeSha, recursive) {
      const { body } = await request(
        "GET",
        `${repoPath(owner, repo)}/git/trees/${seg(treeSha, "sha")}${recursive ? "?recursive=1" : ""}`,
        undefined,
        true,
      );
      const t = obj(body);
      if (!Array.isArray(t.tree)) throw badResponse();
      const entries: GitTreeEntry[] = t.tree.map((raw: unknown) => {
        const e = obj(raw);
        const mode = str(e.mode);
        const type = str(e.type);
        if (!MODES.has(mode) || !TYPES.has(type)) throw badResponse();
        const entry: GitTreeEntry = {
          path: str(e.path),
          mode: mode as GitMode,
          type: type as GitTreeEntry["type"],
          sha: sha(e.sha),
        };
        if (typeof e.size === "number") entry.size = e.size;
        return entry;
      });
      return { sha: sha(t.sha), entries, truncated: t.truncated === true };
    },

    async createTree(owner, repo, baseTree, entries) {
      const payload: Record<string, unknown> = {
        tree: entries.map((e) => ({ path: e.path, mode: e.mode, type: e.type, sha: e.sha })),
      };
      if (baseTree !== null) payload.base_tree = baseTree;
      const { body } = await request("POST", `${repoPath(owner, repo)}/git/trees`, payload, true);
      return sha(obj(body).sha);
    },

    async getCommit(owner, repo, commitSha) {
      const { body } = await request(
        "GET",
        `${repoPath(owner, repo)}/git/commits/${seg(commitSha, "sha")}`,
        undefined,
        true,
      );
      const c = obj(body);
      if (!Array.isArray(c.parents)) throw badResponse();
      return {
        sha: sha(c.sha),
        tree: sha(obj(c.tree).sha),
        parents: c.parents.map((p: unknown) => sha(obj(p).sha)),
        message: str(c.message),
        author: person(c.author),
        committer: person(c.committer),
      };
    },

    async createCommit(owner, repo, input) {
      const payload: Record<string, unknown> = {
        message: input.message,
        tree: input.tree,
        parents: input.parents,
        author: input.author,
      };
      if (input.committer) payload.committer = input.committer;
      const { body } = await request("POST", `${repoPath(owner, repo)}/git/commits`, payload, true);
      return sha(obj(body).sha);
    },
  };
}
