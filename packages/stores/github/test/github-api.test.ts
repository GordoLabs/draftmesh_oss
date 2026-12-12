import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  createFetchGitHubApi,
  GitHubApiError,
  type FetchGitHubApiOptions,
  type GitHubApi,
} from "../src/github-api.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "github-api");
const fixture = (name: string): string => readFileSync(join(FIXTURES, `${name}.json`), "utf8");

const A = "1".repeat(40);
const B = "2".repeat(40);
const C = "3".repeat(40);
const D = "4".repeat(40);
const E = "5".repeat(40);
const TOKEN = "ghp_SECRETtoken1234567890";
const BASE = "https://api.github.com";

interface Reply {
  status?: number;
  body?: string;
  headers?: Record<string, string>;
  reject?: boolean;
}

interface Captured {
  request: Request;
  body: unknown;
}

function harness(replies: Reply[], opts: Partial<FetchGitHubApiOptions> = {}) {
  const captured: Captured[] = [];
  const queue = [...replies];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = init?.body === undefined ? "" : String(init.body);
    captured.push({ request, body: text ? JSON.parse(text) : undefined });
    const reply = queue.length > 1 ? queue.shift()! : queue[0]!;
    if (reply.reject) throw new TypeError(`fetch failed for ${request.url}`);
    return new Response(reply.body ?? "", {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json", ...(reply.headers ?? {}) },
    });
  }) as typeof globalThis.fetch;
  const api = createFetchGitHubApi({ token: TOKEN, fetch: fetchFn, ...opts });
  return { api, captured };
}

async function caught(p: Promise<unknown>): Promise<GitHubApiError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(GitHubApiError);
    return err as GitHubApiError;
  }
  throw new Error("expected a rejection");
}

function expectStandardHeaders(req: Request, withBody: boolean): void {
  expect(req.headers.get("accept")).toBe("application/vnd.github+json");
  expect(req.headers.get("x-github-api-version")).toBe("2022-11-28");
  expect(req.headers.get("user-agent")).toBe("draftmesh-store-github");
  expect(req.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  expect(req.headers.get("content-type")).toBe(withBody ? "application/json" : null);
}

describe("createFetchGitHubApi — the nine calls", () => {
  it("getRepo", async () => {
    const { api, captured } = harness([{ body: fixture("repo") }]);
    expect(await api.getRepo("acme", "docs")).toEqual({ defaultBranch: "trunk" });
    expect(captured[0]!.request.method).toBe("GET");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs`);
    expectStandardHeaders(captured[0]!.request, false);
  });

  it("getRef uses the singular /git/ref/ path", async () => {
    const { api, captured } = harness([{ body: fixture("ref") }]);
    expect(await api.getRef("acme", "docs", "main")).toEqual({ sha: A });
    expect(captured[0]!.request.method).toBe("GET");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/ref/heads/main`);
    expectStandardHeaders(captured[0]!.request, false);
  });

  it("updateRef PATCHes with force:false", async () => {
    const { api, captured } = harness([{ body: fixture("update-ref") }]);
    expect(await api.updateRef("acme", "docs", "main", B)).toBe("ok");
    expect(captured[0]!.request.method).toBe("PATCH");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/refs/heads/main`);
    expect(captured[0]!.body).toEqual({ sha: B, force: false });
    expectStandardHeaders(captured[0]!.request, true);
  });

  it("createBlob uploads base64", async () => {
    const { api, captured } = harness([{ status: 201, body: fixture("create-blob") }]);
    expect(await api.createBlob("acme", "docs", new TextEncoder().encode("hi"))).toBe(C);
    expect(captured[0]!.request.method).toBe("POST");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/blobs`);
    expect(captured[0]!.body).toEqual({ content: "aGk=", encoding: "base64" });
    expectStandardHeaders(captured[0]!.request, true);
  });

  it("getBlob decodes base64 with embedded newlines and utf-8 content", async () => {
    const { api, captured } = harness([{ body: fixture("blob-binary") }]);
    const bytes = await api.getBlob("acme", "docs", C);
    expect(Array.from(bytes)).toEqual([0x00, 0xff, 0x10, 0x80, 0x7f, 0x41, 0x0a, 0xfe, 0x00]);
    expect(captured[0]!.request.method).toBe("GET");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/blobs/${C}`);
    expectStandardHeaders(captured[0]!.request, false);

    const utf = harness([{ body: fixture("blob-utf8") }]);
    expect(new TextDecoder().decode(await utf.api.getBlob("acme", "docs", C))).toBe("héllo\n");
  });

  it("getTree recursive maps nested entries and passes truncated through", async () => {
    const { api, captured } = harness([{ body: fixture("tree-recursive") }]);
    const tree = await api.getTree("acme", "docs", D, true);
    expect(captured[0]!.request.method).toBe("GET");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/trees/${D}?recursive=1`);
    expectStandardHeaders(captured[0]!.request, false);
    expect(tree).toEqual({
      sha: D,
      truncated: true,
      entries: [
        { path: "README.md", mode: "100644", type: "blob", sha: C, size: 12 },
        { path: "notes", mode: "040000", type: "tree", sha: E },
        { path: "notes/deep/plan.md", mode: "100644", type: "blob", sha: B, size: 40 },
        { path: "bin/run.sh", mode: "100755", type: "blob", sha: A, size: 3 },
      ],
    });
  });

  it("getTree non-recursive omits the query", async () => {
    const { api, captured } = harness([{ body: fixture("create-tree") }]);
    const tree = await api.getTree("acme", "docs", D, false);
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/trees/${D}`);
    expect(tree).toEqual({ sha: D, entries: [], truncated: false });
  });

  it("createTree sends base_tree and null-sha deletions", async () => {
    const { api, captured } = harness([{ status: 201, body: fixture("create-tree") }]);
    const sha = await api.createTree("acme", "docs", E, [
      { path: "a/b.md", mode: "100644", type: "blob", sha: C },
      { path: "gone.md", mode: "100644", type: "blob", sha: null },
    ]);
    expect(sha).toBe(D);
    expect(captured[0]!.request.method).toBe("POST");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/trees`);
    expectStandardHeaders(captured[0]!.request, true);
    expect(captured[0]!.body).toEqual({
      base_tree: E,
      tree: [
        { path: "a/b.md", mode: "100644", type: "blob", sha: C },
        { path: "gone.md", mode: "100644", type: "blob", sha: null },
      ],
    });
  });

  it("createTree without a base omits base_tree", async () => {
    const { api, captured } = harness([{ status: 201, body: fixture("create-tree") }]);
    await api.createTree("acme", "docs", null, [{ path: "x.md", mode: "100644", type: "blob", sha: C }]);
    expect(captured[0]!.body).not.toHaveProperty("base_tree");
  });

  it("getCommit maps tree, parents, author and committer", async () => {
    const { api, captured } = harness([{ body: fixture("commit") }]);
    const commit = await api.getCommit("acme", "docs", A);
    expect(captured[0]!.request.method).toBe("GET");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/commits/${A}`);
    expectStandardHeaders(captured[0]!.request, false);
    expect(commit).toEqual({
      sha: A,
      tree: D,
      parents: [B, E],
      message: "Save plan.md\n\nbody",
      author: { name: "Ada", email: "ada@draftmesh.local", date: "2026-12-01T10:00:00Z" },
      committer: { name: "GitHub", email: "noreply@draftmesh.internal", date: "2026-12-01T10:00:05Z" },
    });
  });

  it("createCommit sends message, tree, parents, author and optional committer", async () => {
    const author = { name: "Ada", email: "ada@draftmesh.local", date: "2026-12-01T10:00:00Z" };
    const { api, captured } = harness([{ status: 201, body: fixture("create-commit") }]);
    expect(await api.createCommit("acme", "docs", { message: "m", tree: D, parents: [B], author })).toBe(A);
    expect(captured[0]!.request.method).toBe("POST");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/commits`);
    expectStandardHeaders(captured[0]!.request, true);
    expect(captured[0]!.body).toEqual({ message: "m", tree: D, parents: [B], author });

    const two = harness([{ status: 201, body: fixture("create-commit") }]);
    await two.api.createCommit("acme", "docs", {
      message: "m",
      tree: D,
      parents: [],
      author,
      committer: { ...author, name: "Bot" },
    });
    expect(two.captured[0]!.body).toEqual({
      message: "m",
      tree: D,
      parents: [],
      author,
      committer: { ...author, name: "Bot" },
    });
  });

  it("a non-hex sha in a response is a server error", async () => {
    const { api } = harness([{ status: 201, body: JSON.stringify({ sha: "not-a-sha" }) }]);
    expect((await caught(api.createBlob("acme", "docs", new Uint8Array([1])))).code).toBe("server");
    const upper = harness([{ status: 201, body: JSON.stringify({ sha: "A".repeat(40) }) }]);
    expect((await caught(upper.api.createBlob("acme", "docs", new Uint8Array([1])))).code).toBe("server");
  });

  it("a non-JSON success body is a server error", async () => {
    const { api } = harness([{ body: "<html>" }], { maxRetries: 0 });
    expect((await caught(api.getRepo("acme", "docs"))).code).toBe("server");
  });
});

describe("authorization", () => {
  it("token null sends no Authorization header", async () => {
    const { api, captured } = harness([{ body: fixture("repo") }], { token: null });
    await api.getRepo("acme", "docs");
    expect(captured[0]!.request.headers.get("authorization")).toBeNull();
  });

  it("custom user agent", async () => {
    const { api, captured } = harness([{ body: fixture("repo") }], { userAgent: "draftmesh/1.2.3" });
    await api.getRepo("acme", "docs");
    expect(captured[0]!.request.headers.get("user-agent")).toBe("draftmesh/1.2.3");
  });

  it("the token never appears in any thrown error message", async () => {
    const echo = JSON.stringify({ message: `Bad credentials for ${TOKEN}` });
    const cases: Reply[] = [
      { status: 401, body: echo },
      { status: 403, body: echo },
      { status: 403, body: echo, headers: { "x-ratelimit-remaining": "0" } },
      { status: 404, body: echo },
      { status: 409, body: echo },
      { status: 422, body: echo },
      { status: 500, body: echo },
      { status: 502, body: "" },
      { reject: true },
    ];
    for (const reply of cases) {
      const { api } = harness([reply], { maxRetries: 0 });
      const calls: Array<Promise<unknown>> = [
        api.getRepo("acme", "docs"),
        api.updateRef("acme", "docs", "main", A),
        api.getTree("acme", "docs", D, true),
        api.createBlob("acme", "docs", new Uint8Array([1])),
      ];
      for (const call of calls) {
        const err = await caught(call);
        expect(err.message).not.toContain(TOKEN);
        expect(String(err.stack)).not.toContain(TOKEN);
      }
    }
  });

  it("GitHub's message is truncated to 200 characters", async () => {
    const { api } = harness([{ status: 403, body: JSON.stringify({ message: "x".repeat(500) }) }]);
    const err = await caught(api.getRepo("acme", "docs"));
    expect(err.code).toBe("forbidden");
    expect(err.message).toBe(`GitHub API refused the request (403): ${"x".repeat(200)}`);
  });
});

describe("path escaping", () => {
  it("branch feature/x keeps / between individually escaped segments", async () => {
    const { api, captured } = harness([{ body: fixture("ref") }]);
    await api.getRef("acme", "docs", "feature/x");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/ref/heads/feature/x`);

    const odd = harness([{ body: fixture("ref") }]);
    await odd.api.getRef("acme", "docs", "feat ure/a#b?c%d");
    expect(odd.captured[0]!.request.url).toBe(
      `${BASE}/repos/acme/docs/git/ref/heads/feat%20ure/a%23b%3Fc%25d`,
    );

    const upd = harness([{ body: fixture("update-ref") }]);
    await upd.api.updateRef("acme", "docs", "feature/x", B);
    expect(upd.captured[0]!.request.url).toBe(`${BASE}/repos/acme/docs/git/refs/heads/feature/x`);
  });

  it("an owner containing .. cannot escape the path", async () => {
    const { api, captured } = harness([{ body: fixture("repo") }]);
    await api.getRepo("../../evil", "docs");
    expect(captured[0]!.request.url).toBe(`${BASE}/repos/..%2F..%2Fevil/docs`);
    expect(new URL(captured[0]!.request.url).pathname.startsWith("/repos/")).toBe(true);
  });

  it("dot segments are refused before any request", async () => {
    const { api, captured } = harness([{ body: fixture("repo") }]);
    expect((await caught(api.getRepo("..", "docs"))).code).toBe("unprocessable");
    expect((await caught(api.getRepo("acme", "."))).code).toBe("unprocessable");
    expect((await caught(api.getRef("acme", "docs", "a/../../x"))).code).toBe("unprocessable");
    expect((await caught(api.getRef("acme", "docs", "a//b"))).code).toBe("unprocessable");
    expect((await caught(api.getBlob("acme", "docs", ".."))).code).toBe("unprocessable");
    expect(captured).toHaveLength(0);
  });
});

describe("error mapping", () => {
  const api0 = (r: Reply[], o: Partial<FetchGitHubApiOptions> = {}) => harness(r, { maxRetries: 0, ...o });

  it("401 → unauthorized", async () => {
    const err = await caught(api0([{ status: 401, body: '{"message":"Bad credentials"}' }]).api.getRepo("a", "b"));
    expect([err.code, err.status, err.retryAfterMs]).toEqual(["unauthorized", 401, null]);
  });

  it("403 with x-ratelimit-remaining 0 and retry-after 1 → rate_limited 1000ms", async () => {
    const err = await caught(
      api0([
        {
          status: 403,
          body: fixture("error-generic"),
          headers: { "x-ratelimit-remaining": "0", "retry-after": "1" },
        },
      ]).api.getRepo("a", "b"),
    );
    expect([err.code, err.status, err.retryAfterMs]).toEqual(["rate_limited", 403, 1000]);
  });

  it("403 whose body mentions rate limit → rate_limited, retryAfter from x-ratelimit-reset", async () => {
    const reset = Math.floor(Date.now() / 1000) + 60;
    const err = await caught(
      api0([
        { status: 403, body: fixture("error-rate-limit"), headers: { "x-ratelimit-reset": String(reset) } },
      ]).api.getRepo("a", "b"),
    );
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfterMs).toBeGreaterThan(50_000);
    expect(err.retryAfterMs).toBeLessThanOrEqual(60_000);
  });

  it("plain 403 → forbidden", async () => {
    const err = await caught(api0([{ status: 403, body: fixture("error-generic") }]).api.getRepo("a", "b"));
    expect([err.code, err.status]).toEqual(["forbidden", 403]);
  });

  it("404: getRef → null, getTree → throws not_found", async () => {
    const { api } = api0([{ status: 404, body: '{"message":"Not Found"}' }]);
    expect(await api.getRef("a", "b", "main")).toBeNull();
    const err = await caught(api.getTree("a", "b", D, true));
    expect([err.code, err.status]).toEqual(["not_found", 404]);
  });

  it("409 → empty_repository (getRef does not swallow it)", async () => {
    const { api } = api0([{ status: 409, body: fixture("error-empty-repo") }]);
    const err = await caught(api.getRef("a", "b", "main"));
    expect([err.code, err.status]).toEqual(["empty_repository", 409]);
  });

  it("422 not a fast forward → 'not_fast_forward'; other 422 throws unprocessable", async () => {
    const nff = api0([{ status: 422, body: fixture("error-not-fast-forward") }]);
    expect(await nff.api.updateRef("a", "b", "main", A)).toBe("not_fast_forward");

    const other = api0([{ status: 422, body: '{"message":"Object does not exist"}' }]);
    const err = await caught(other.api.updateRef("a", "b", "main", A));
    expect([err.code, err.status]).toEqual(["unprocessable", 422]);
  });

  it("500 then 200 → retried once and succeeds", async () => {
    const { api, captured } = harness([{ status: 500, body: "" }, { body: fixture("repo") }]);
    expect(await api.getRepo("a", "b")).toEqual({ defaultBranch: "trunk" });
    expect(captured).toHaveLength(2);
  });

  it("POST blob/tree/commit are retried on 5xx", async () => {
    const { api, captured } = harness([{ status: 503 }, { status: 201, body: fixture("create-tree") }]);
    expect(await api.createTree("a", "b", null, [])).toBe(D);
    expect(captured).toHaveLength(2);
  });

  it("network error x3 → throws network after maxRetries", async () => {
    const { api, captured } = harness([{ reject: true }]);
    const err = await caught(api.getRepo("a", "b"));
    expect([err.code, err.status]).toEqual(["network", null]);
    expect(captured).toHaveLength(3);
  });

  it("timeout → network", async () => {
    const hang = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      })) as typeof globalThis.fetch;
    const api = createFetchGitHubApi({ token: TOKEN, fetch: hang, timeoutMs: 20, maxRetries: 0 });
    expect((await caught(api.getRepo("a", "b"))).code).toBe("network");
  });

  it("rate_limited with retry-after ≤ 10s is retried; > 10s is not", async () => {
    const short = harness([
      { status: 403, body: fixture("error-rate-limit"), headers: { "retry-after": "0" } },
      { body: fixture("repo") },
    ]);
    expect(await short.api.getRepo("a", "b")).toEqual({ defaultBranch: "trunk" });
    expect(short.captured).toHaveLength(2);

    const long = harness([{ status: 403, body: fixture("error-rate-limit"), headers: { "retry-after": "60" } }]);
    expect((await caught(long.api.getRepo("a", "b"))).code).toBe("rate_limited");
    expect(long.captured).toHaveLength(1);
  });

  it("4xx errors are not retried", async () => {
    const { api, captured } = harness([{ status: 401, body: "{}" }]);
    await caught(api.getRepo("a", "b"));
    expect(captured).toHaveLength(1);
  });
});

describe("updateRef is never retried", () => {
  it("500 → exactly one fetch call", async () => {
    const { api, captured } = harness([{ status: 500 }, { body: fixture("update-ref") }], { maxRetries: 5 });
    const err = await caught(api.updateRef("a", "b", "main", A));
    expect(err.code).toBe("server");
    expect(captured).toHaveLength(1);
  });

  it("network failure → exactly one fetch call", async () => {
    const { api, captured } = harness([{ reject: true }], { maxRetries: 5 });
    expect((await caught(api.updateRef("a", "b", "main", A))).code).toBe("network");
    expect(captured).toHaveLength(1);
  });
});

describe("binary blob round-trip", () => {
  it("bytes with 0x00/0xff go out as base64 and come back identical", async () => {
    const bytes = new Uint8Array([0x00, 0xff, 0x10, 0x80, 0x7f, 0x41, 0x0a, 0xfe, 0x00]);
    const sub = new Uint8Array(16);
    sub.set(bytes, 4);
    const view = sub.subarray(4, 4 + bytes.length); // non-zero byteOffset

    const up = harness([{ status: 201, body: fixture("create-blob") }]);
    await up.api.createBlob("a", "b", view);
    const sent = up.captured[0]!.body as { content: string; encoding: string };
    expect(sent.encoding).toBe("base64");
    expect(sent.content).toBe("AP8QgH9BCv4A");

    const down = harness([{ body: fixture("blob-binary") }]);
    expect(Array.from(await down.api.getBlob("a", "b", C))).toEqual(Array.from(bytes));
  });
});

describe("apiUrl normalisation", () => {
  const make = (apiUrl: string): GitHubApi =>
    createFetchGitHubApi({ token: null, apiUrl, fetch: (async () => new Response(fixture("repo"))) as typeof fetch });

  it("http to a non-loopback host throws unprocessable at construction", () => {
    let err: unknown;
    try {
      make("http://example.com");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(GitHubApiError);
    expect((err as GitHubApiError).code).toBe("unprocessable");
    expect(() => make("ftp://127.0.0.1")).toThrow(GitHubApiError);
    expect(() => make("not a url")).toThrow(GitHubApiError);
    expect(() => make("https://user:pw@ghe.example.com")).toThrow(GitHubApiError);
  });

  it("http loopback hosts are allowed; trailing slash is stripped; a path prefix is kept", async () => {
    expect(() => make("http://127.0.0.1:1234")).not.toThrow();
    expect(() => make("http://localhost:1234")).not.toThrow();
    expect(() => make("http://[::1]:1234")).not.toThrow();

    const slash = harness([{ body: fixture("repo") }], { apiUrl: "http://127.0.0.1:1234/" });
    await slash.api.getRepo("acme", "docs");
    expect(slash.captured[0]!.request.url).toBe("http://127.0.0.1:1234/repos/acme/docs");

    const ghe = harness([{ body: fixture("repo") }], { apiUrl: "https://ghe.example.com/api/v3//" });
    await ghe.api.getRepo("acme", "docs");
    expect(ghe.captured[0]!.request.url).toBe("https://ghe.example.com/api/v3/repos/acme/docs");
  });
});
