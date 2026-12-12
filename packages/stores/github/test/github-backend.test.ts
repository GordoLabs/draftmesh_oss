import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { DocumentMovedError, SourceErasedError } from "@draftmesh/engine/version/backend";
import type { CommitInput } from "@draftmesh/engine/version/backend";
import type { GitHubLocation, StoreOpenContext } from "@draftmesh/store-kit/adapter";
import { StoreBusyError, StoreOpenError } from "@draftmesh/store-kit/adapter";
import { createFakeGitHubApi } from "../src/fake-github-api.js";
import type { FakeGitHubApi } from "../src/fake-github-api.js";
import { GitHubApiError } from "../src/github-api.js";
import type { GitHubApi, GitTreeEntry, NewTreeEntry } from "../src/github-api.js";
import { createGitHubBackend } from "../src/github-backend.js";
import { openGitHubStoreWithApi, resolveGitHubToken } from "../src/index.js";

const OWNER = "acme";
const AUTHOR = { name: "Ada", email: "ada@example.com" };
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
let repoSeq = 0;

function setup(opts: { dir?: string; api?: FakeGitHubApi } = {}) {
  const api = opts.api ?? createFakeGitHubApi();
  const repo = `r${++repoSeq}`;
  api.createRepo(OWNER, repo);
  let clock = Date.UTC(2026, 10, 6, 12, 0, 0);
  const now = () => clock;
  const dir = opts.dir ?? "docs";
  const make = () =>
    createGitHubBackend({ api, owner: OWNER, repo, branch: "main", dir, lockKey: `github:${OWNER}/${repo}#main:${dir}`, now });
  return {
    api,
    repo,
    backend: make(),
    make,
    advance(ms = 3000) {
      clock += ms;
    },
    async tipTree(): Promise<GitTreeEntry[]> {
      const tip = (await api.getRef(OWNER, repo, "main"))!.sha;
      const c = await api.getCommit(OWNER, repo, tip);
      return (await api.getTree(OWNER, repo, c.tree, true)).entries;
    },
    async rawTip() {
      return api.getCommit(OWNER, repo, (await api.getRef(OWNER, repo, "main"))!.sha);
    },
  };
}

const save = (files: Record<string, string>, extra: Partial<CommitInput> = {}): CommitInput => ({
  files,
  message: "save",
  author: AUTHOR,
  ...extra,
});

describe("github backend — outside pushes", () => {
  it("an outside push inside the workspace dir is the newest version, with its git author", async () => {
    const t = setup();
    const v1 = await t.backend.commit(save({ "a.md": "A1\n" }));
    const outside = await t.api.pushExternal(OWNER, t.repo, "main", { "docs/a.md": "outside\n" }, "edited on github\n");
    t.advance();
    const page = await t.backend.log();
    expect(page.entries.map((e) => e.id)).toEqual([outside, v1]);
    expect(page.entries[0]).toMatchObject({
      id: outside,
      message: "edited on github",
      authorName: "Outside Dev",
      authorEmail: "outside@example.com",
    });
    expect(page.entries[0]!.kind).toBeUndefined();
    expect(await t.backend.head()).toBe(outside);
    expect(await t.backend.readFile("main", "a.md")).toBe("outside\n");
    expect(await t.backend.parentOf()).toBe(v1);
  });

  it("an outside push outside the dir is not a version, and a save on the old head rebases over it", async () => {
    const t = setup();
    const w = await t.backend.commit(save({ "a.md": "A1\n" }));
    const outside = await t.api.pushExternal(OWNER, t.repo, "main", { "src/code.ts": "x\n" });
    t.advance();
    expect(await t.backend.head()).toBe(w);
    expect((await t.backend.log()).entries.map((e) => e.id)).toEqual([w]);
    const v2 = await t.backend.commit(save({ "a.md": "A2\n" }, { expectedHead: w }));
    expect((await t.rawTip()).parents).toEqual([outside]);
    expect(await t.backend.parentOf(v2)).toBe(w);
    const paths = (await t.tipTree()).map((e) => e.path);
    expect(paths).toContain("src/code.ts");
    expect(await t.backend.readFile("main", "a.md")).toBe("A2\n");
  });

  it("an outside push inside the dir refuses a save on the old head (head_moved)", async () => {
    const t = setup();
    const w = await t.backend.commit(save({ "a.md": "A1\n", "b.md": "B1\n" }));
    await t.api.pushExternal(OWNER, t.repo, "main", { "docs/b.md": "theirs\n" });
    await expect(t.backend.commit(save({ "a.md": "A2\n" }, { expectedHead: w }))).rejects.toMatchObject({
      code: "head_moved",
    });
    t.advance();
    expect(await t.backend.readFile("main", "a.md")).toBe("A1\n");
  });

  it("a root workspace does not take in a slot workspace's commits under .draftmesh/workspaces/<id>", async () => {
    const t = setup({ dir: "" });
    const slot = ".draftmesh/workspaces/01CHILD";
    const child = createGitHubBackend({
      api: t.api,
      owner: OWNER,
      repo: t.repo,
      branch: "main",
      dir: slot,
      lockKey: `github:${OWNER}/${t.repo}#main:${slot}`,
    });
    const p1 = await t.backend.commit(save({ "a.md": "A1\n" }));
    const c1 = await child.commit({ files: { "plan.md": "secret plan\n" }, message: "Child: acquisition plan", author: AUTHOR });
    // An outside push touching only another dot folder is invisible too.
    await t.api.pushExternal(OWNER, t.repo, "main", { ".github/ci.yml": "x\n" });
    t.advance();
    expect(await t.backend.head()).toBe(p1);
    const log = (await t.backend.log()).entries;
    // The repo's own initial commit (its README) is the root's too; the child's commit is not.
    expect(log.map((e) => e.message)).toEqual(["save", "Initial commit"]);
    expect(log[0]!.id).toBe(p1);
    expect(log.some((e) => (e.message ?? "").includes("acquisition plan"))).toBe(false);
    // The root's next save on its own last version is not head_moved.
    const p2 = await t.backend.commit(save({ "a.md": "A2\n" }, { expectedHead: p1 }));
    expect(await t.backend.parentOf(p2)).toBe(p1);
    expect(await child.head()).toBe(c1);
    expect(await child.readFile("main", "plan.md")).toBe("secret plan\n");
    // A visible outside push at the root is still a version of the root.
    const outside = await t.api.pushExternal(OWNER, t.repo, "main", { "b.md": "B\n" });
    t.advance();
    expect(await t.backend.head()).toBe(outside);
  });

  it("refuses to save when a file outside the workspace stands where its folder must go", async () => {
    const t = setup();
    await t.api.pushExternal(OWNER, t.repo, "main", { docs: "a root file named docs\n" });
    const before = await t.tipTree();
    await expect(t.backend.commit(save({ "a.md": "A\n" }))).rejects.toThrow(/not a folder/);
    expect(await t.tipTree()).toEqual(before);
    expect(await t.backend.head()).toBeNull();
  });

  it("a ref race without expectedHead is retried and lands; endless races answer StoreBusyError", async () => {
    const t = setup();
    await t.backend.commit(save({ "a.md": "A1\n" }));
    t.api.injectRefRaces(1);
    const before = t.api.calls.filter((c) => c === "updateRef").length;
    const v = await t.backend.commit(save({ "a.md": "A2\n" }));
    expect(t.api.calls.filter((c) => c === "updateRef").length - before).toBe(2);
    expect((await t.rawTip()).sha).toBe(v);
    expect(await t.backend.readFile("main", "a.md")).toBe("A2\n");

    t.api.injectRefRaces(99);
    const err = await t.backend.commit(save({ "a.md": "A3\n" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreBusyError);
    expect((err as StoreBusyError).code).toBe("workspace_lock_busy");
    t.api.injectRefRaces(0);
    t.advance();
    expect(await t.backend.readFile("main", "a.md")).toBe("A2\n");
  });

  it("an in-dir outside push between read and save refuses the save on expectedDocuments", async () => {
    const t = setup();
    await t.backend.commit(save({ "a.md": "A1\n", "b.md": "B1\n" }));
    const seen = await t.backend.readFile("main", "a.md");
    expect(seen).toBe("A1\n");
    await t.api.pushExternal(OWNER, t.repo, "main", { "docs/a.md": "theirs\n" });
    const err = await t.backend
      .commit(save({ "a.md": "mine\n" }, { expectedDocuments: { "a.md": sha256("A1\n") } }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DocumentMovedError);
    expect((err as DocumentMovedError).paths).toEqual(["a.md"]);
    // Another document is unaffected.
    await t.backend.commit(save({ "b.md": "B2\n" }, { expectedDocuments: { "b.md": sha256("B1\n") } }));
    t.advance();
    expect(await t.backend.readFile("main", "a.md")).toBe("theirs\n");
  });

  it("expectedSources passes when the bytes are the source's and refuses otherwise", async () => {
    const t = setup();
    const v1 = await t.backend.commit(save({ "a.md": "A1\n" }));
    await t.backend.commit(save({ "a.md": "A2\n" }));
    await t.backend.commit(save({ "a.md": "A1\n" }, { expectedSources: { "a.md": v1 } }));
    const err = await t.backend
      .commit(save({ "a.md": "forged\n" }, { expectedSources: { "a.md": v1 } }))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceErasedError);
    const unknown = await t.backend
      .commit(save({ "a.md": "A1\n" }, { expectedSources: { "a.md": "f".repeat(40) } }))
      .catch((e: unknown) => e);
    expect(unknown).toBeInstanceOf(SourceErasedError);
  });
});

describe("github backend — trees", () => {
  it("keeps files outside the dir, dot paths, symlinks, submodules and exec bits exactly", async () => {
    const t = setup();
    const { api, repo } = t;
    const blob = (s: string) => api.createBlob(OWNER, repo, new TextEncoder().encode(s));
    const base = (await t.rawTip()).tree;
    const entries = [
      { path: "src/main.ts", mode: "100644", type: "blob", sha: await blob("code\n") },
      { path: "docs/.keep", mode: "100644", type: "blob", sha: await blob("") },
      { path: "docs/.github/workflow.yml", mode: "100644", type: "blob", sha: await blob("on: push\n") },
      { path: "docs/link.md", mode: "120000", type: "blob", sha: await blob("target.md") },
      { path: "docs/vendor/lib", mode: "160000", type: "commit", sha: "1234567890abcdef1234567890abcdef12345678" },
      { path: "docs/run.sh", mode: "100755", type: "blob", sha: await blob("#!/bin/sh\n") },
    ] as unknown as NewTreeEntry[];
    const tree = await api.createTree(OWNER, repo, base, entries);
    const parent = (await t.rawTip()).sha;
    const person = { name: "Seed", email: "seed@example.com", date: "2026-11-01T00:00:00Z" };
    const seeded = await api.createCommit(OWNER, repo, { message: "seed", tree, parents: [parent], author: person });
    expect(await api.updateRef(OWNER, repo, "main", seeded)).toBe("ok");
    const before = await t.tipTree();

    expect(Object.keys(await t.backend.snapshot("main")).sort()).toEqual(["run.sh"]);
    await t.backend.commit(save({ "a.md": "A\n", "run.sh": "#!/bin/sh\n" }));
    const after = await t.tipTree();
    const strip = (xs: GitTreeEntry[]) =>
      xs
        .filter((e) => e.type !== "tree" && e.path !== "docs/a.md")
        .map((e) => ({ path: e.path, mode: e.mode, sha: e.sha }));
    expect(strip(after)).toEqual(strip(before));
    expect(after.find((e) => e.path === "docs/a.md")).toMatchObject({ mode: "100644", type: "blob" });
    expect(Object.keys(await t.backend.snapshot("main")).sort()).toEqual(["a.md", "run.sh"]);
  });

  it("a folder becomes a file and a file becomes a folder in one commit", async () => {
    const t = setup();
    await t.backend.commit(save({ "x/y.md": "y\n", "x/deep/z.md": "z\n", "f.md": "f\n", "keep.md": "k\n" }));
    const v = await t.backend.commit(save({ "x": "now a file\n", "f.md/inner.md": "inner\n" }));
    expect(await t.backend.snapshot(v)).toEqual({ x: "now a file\n", "f.md/inner.md": "inner\n", "keep.md": "k\n" });
    const docs = (await t.tipTree()).filter((e) => e.path.startsWith("docs/")).map((e) => [e.path, e.type]);
    expect(docs).toEqual([
      ["docs/f.md", "tree"],
      ["docs/f.md/inner.md", "blob"],
      ["docs/keep.md", "blob"],
      ["docs/x", "blob"],
    ]);
  });

  it("a getTree(recursive) truncated answer falls back to a folder-by-folder walk", async () => {
    const t = setup();
    const files = { "a.md": "a", "b/c.md": "c", "b/d/e.md": "e", "f.md": "f", "g/h.md": "h" };
    await t.backend.commit(save(files));
    t.api.truncateRecursiveTreesOver(2);
    const fresh = t.make();
    expect(await fresh.snapshot("main")).toEqual(files);
    t.api.truncateRecursiveTreesOver(null);
  });
});

describe("github backend — messages, people, caching, paging", () => {
  it("records kind and dir as trailers, never shows them, and keeps an empty commit in the workspace", async () => {
    const t = setup();
    await t.backend.commit(save({ "a.md": "A\n" }));
    await t.backend.commit({ ...save({ "b.md": "A\n" }, { deletePaths: ["a.md"], kind: "rename" }), message: "move it" });
    const raw = await t.rawTip();
    expect(raw.message).toBe("move it\n\nDraftMesh-Kind: rename\nDraftMesh-Dir: docs");
    const [entry] = (await t.backend.log({ limit: 1 })).entries;
    expect(entry).toMatchObject({ message: "move it", kind: "rename" });
    const empty = await t.backend.commit({ ...save({}), message: "nothing" });
    expect(await t.backend.head()).toBe(empty);
    // A reader with no memory of the write still counts it: the trailer, not the tree, keeps it in.
    expect(await t.make().head()).toBe(empty);
    expect((await t.backend.log({ limit: 1 })).entries[0]).toMatchObject({ id: empty, message: "nothing" });
    expect((await t.backend.log({ limit: 1 })).entries[0]!.kind).toBeUndefined();

    const root = setup({ dir: "" });
    const rootEmpty = await root.backend.commit(save({}));
    expect((await root.rawTip()).message).toBe("save\n\nDraftMesh-Dir: /");
    expect(await root.make().head()).toBe(rootEmpty);
  });

  it("passes the committer through and truncates dates to whole seconds", async () => {
    const t = setup();
    const ts = Date.UTC(2026, 10, 6, 9, 30, 15, 987);
    await t.backend.commit({
      files: { "a.md": "A\n" },
      message: "m",
      author: { ...AUTHOR, timestampMs: ts },
      committer: { name: "Op", email: "op@example.com" },
    });
    const raw = await t.rawTip();
    expect(raw.author).toEqual({ ...AUTHOR, date: "2026-11-06T09:30:15Z" });
    expect(raw.committer).toEqual({ name: "Op", email: "op@example.com", date: "2026-11-06T09:30:15Z" });
    expect((await t.backend.log({ limit: 1 })).entries[0]).toMatchObject({
      createdAt: "2026-11-06T09:30:15.000Z",
      authorName: "Ada",
      committerName: "Op",
      committerEmail: "op@example.com",
    });
    await t.backend.commit(save({ "a.md": "B\n" }));
    const plain = await t.rawTip();
    expect(plain.committer).toEqual(plain.author);
    expect(plain.author.date).toBe("2026-11-06T12:00:00Z");
  });

  it("reading the same version twice makes no further commit, tree or blob calls", async () => {
    const t = setup();
    const v = await t.backend.commit(save({ "a.md": "A\n", "sub/b.md": "B\n" }));
    const reader = t.make();
    const read = async () => {
      await reader.snapshot(v);
      await reader.readFile(v, "a.md");
      await reader.snapshot("main");
      await reader.log();
      await reader.blobEntries(v);
    };
    await read();
    const mark = t.api.calls.length;
    await read();
    const extra = t.api.calls.slice(mark).filter((c) => c === "getTree" || c === "getBlob" || c === "getCommit");
    expect(extra).toEqual([]);
  });

  it("an unbounded log returns 500 entries and a cursor; the next page holds the rest", async () => {
    const t = setup();
    for (let i = 0; i < 600; i++) await t.api.pushExternal(OWNER, t.repo, "main", { "docs/a.md": `v${i}\n` });
    const p1 = await t.backend.log();
    expect(p1.entries).toHaveLength(500);
    expect(p1.nextCursor).toBe(p1.entries[499]!.id);
    const p2 = await t.backend.log({ cursor: p1.nextCursor });
    expect(p2.entries).toHaveLength(100);
    expect(p2.nextCursor).toBeNull();
    expect(new Set([...p1.entries, ...p2.entries].map((e) => e.id)).size).toBe(600);
  });
});

describe("github store — open", () => {
  const ctx = (env: Record<string, string | undefined> = {}): StoreOpenContext => ({
    workspaceId: "ws",
    workspaceName: "Docs",
    env,
    log: () => {},
  });
  const location = (over: Partial<GitHubLocation> = {}): GitHubLocation => ({
    owner: OWNER,
    repo: "site",
    ref: null,
    dir: "docs",
    apiUrl: "https://api.github.com",
    tokenEnv: null,
    ...over,
  });
  const openErr = (p: Promise<unknown>) =>
    p.then(
      () => {
        throw new Error("expected the open to fail");
      },
      (e: unknown) => e as StoreOpenError
    );

  it("opens the default branch and works through the backend", async () => {
    const api = createFakeGitHubApi();
    api.createRepo(OWNER, "site", { defaultBranch: "trunk" });
    const store = await openGitHubStoreWithApi({ location: location(), ctx: ctx(), api });
    await store.backend.commit(save({ "a.md": "A\n" }));
    expect((await api.getCommit(OWNER, "site", (await api.getRef(OWNER, "site", "trunk"))!.sha)).message).toContain(
      "DraftMesh-Dir: docs"
    );
    await store.close();
    await store.close();
    expect(await store.backend.readFile!("main", "a.md")).toBe("A\n");
  });

  it("names an empty repo, a missing branch and a refused token, never echoing the token", async () => {
    const api = createFakeGitHubApi();
    api.createRepo(OWNER, "empty", { empty: true });
    api.createRepo(OWNER, "site");
    const env = { DRAFTMESH_GITHUB_TOKEN: "ghp_SECRET" };

    const empty = await openErr(openGitHubStoreWithApi({ location: location({ repo: "empty", ref: "main" }), ctx: ctx(env), api }));
    expect(empty).toBeInstanceOf(StoreOpenError);
    expect(empty.reason).toBe("unsupported");
    expect(empty.code).toBe("store_unavailable");

    const missing = await openErr(openGitHubStoreWithApi({ location: location({ ref: "nope" }), ctx: ctx(env), api }));
    expect(missing.reason).toBe("not_found");
    expect(missing.message).toContain("nope");

    const refusing = new Proxy(api as GitHubApi, {
      get(target, prop, receiver) {
        if (prop === "getRepo" || prop === "getRef") {
          return async () => {
            throw new GitHubApiError("Bad credentials ghp_SECRET", "unauthorized", 401, null);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const denied = await openErr(openGitHubStoreWithApi({ location: location(), ctx: ctx(env), api: refusing }));
    expect(denied.reason).toBe("unauthorized");
    for (const e of [empty, missing, denied]) {
      expect(e.message).not.toContain("ghp_SECRET");
      expect(String(e)).not.toContain("ghp_SECRET");
      expect(JSON.stringify(e)).not.toContain("ghp_SECRET");
      expect((e as Error).cause).toBeUndefined();
    }
  });

  it("reads the token from tokenEnv alone, else DRAFTMESH_GITHUB_TOKEN, else GITHUB_TOKEN", () => {
    expect(resolveGitHubToken(location(), { DRAFTMESH_GITHUB_TOKEN: "a", GITHUB_TOKEN: "b" })).toBe("a");
    expect(resolveGitHubToken(location(), { GITHUB_TOKEN: "b" })).toBe("b");
    expect(resolveGitHubToken(location({ tokenEnv: "MY_TOKEN" }), { MY_TOKEN: "c", GITHUB_TOKEN: "b" })).toBe("c");
    expect(resolveGitHubToken(location({ tokenEnv: "MY_TOKEN" }), { GITHUB_TOKEN: "b" })).toBeNull();
    expect(resolveGitHubToken(location(), {})).toBeNull();
  });

  it("treats an empty variable as unset: an empty DRAFTMESH_GITHUB_TOKEN falls back to GITHUB_TOKEN", () => {
    expect(resolveGitHubToken(location(), { DRAFTMESH_GITHUB_TOKEN: "", GITHUB_TOKEN: "b" })).toBe("b");
    expect(resolveGitHubToken(location(), { DRAFTMESH_GITHUB_TOKEN: "", GITHUB_TOKEN: "" })).toBeNull();
    // A named tokenEnv never falls back, even when it is empty.
    expect(resolveGitHubToken(location({ tokenEnv: "MY_TOKEN" }), { MY_TOKEN: "", DRAFTMESH_GITHUB_TOKEN: "a" })).toBeNull();
  });
});
