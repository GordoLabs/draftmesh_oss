import { describe, expect, it } from "vitest";
import { createFakeGitHubApi } from "../src/fake-github-api.js";
import { GitHubApiError } from "../src/github-api.js";

const enc = (s: string) => new TextEncoder().encode(s);

describe("fake GitHub API", () => {
  it("hashes blobs, trees and commits exactly as git does", async () => {
    const api = createFakeGitHubApi();
    api.createRepo("o", "r", { empty: true });
    const blob = await api.createBlob("o", "r", enc("hello\n"));
    expect(blob).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
    expect(await api.createTree("o", "r", null, [])).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    // Expected shas from `git mktree` / `git commit-tree` with the same inputs.
    const inner = await api.createTree("o", "r", null, [{ path: "hello.txt", mode: "100644", type: "blob", sha: blob }]);
    expect(inner).toBe("aaa96ced2d9a1c8e72c56b253a0e2fe78393feb7");
    const root = await api.createTree("o", "r", null, [
      { path: "docs/hello.txt", mode: "100644", type: "blob", sha: blob },
      { path: "README.md", mode: "100644", type: "blob", sha: blob },
    ]);
    expect(root).toBe("56c5d30673a9a4a7bccd4da4b19feda827eff442");
    const ada = { name: "Ada", email: "ada@example.com", date: "2026-11-06T09:30:15Z" };
    const c1 = await api.createCommit("o", "r", { message: "root\n", tree: root, parents: [], author: ada });
    expect(c1).toBe("10394e8a31b2ae58ed8ff9034a85dce7cc509fc4");
    const c2 = await api.createCommit("o", "r", {
      message: "second\n",
      tree: inner,
      parents: [c1],
      author: { ...ada, date: "2026-11-06T09:30:16Z" },
      committer: { name: "Op", email: "op@example.com", date: "2026-11-06T09:30:16Z" },
    });
    expect(c2).toBe("0a9713c58c8dcc979ec748aa31202ed36f123b12");
    // Deterministic: the same inputs give the same sha.
    expect(await api.createCommit("o", "r", { message: "root\n", tree: root, parents: [], author: ada })).toBe(c1);
    const got = await api.getCommit("o", "r", c2);
    expect(got).toMatchObject({ sha: c2, tree: inner, parents: [c1], committer: { name: "Op" } });
  });

  it("an empty repository answers 409 on getRef; a missing branch is null", async () => {
    const api = createFakeGitHubApi();
    api.createRepo("o", "empty", { empty: true });
    await expect(api.getRef("o", "empty", "main")).rejects.toMatchObject({ code: "empty_repository", status: 409 });
    api.createRepo("o", "full");
    expect(await api.getRef("o", "full", "nope")).toBeNull();
    expect((await api.getRepo("o", "full")).defaultBranch).toBe("main");
    await expect(api.getRepo("o", "missing")).rejects.toBeInstanceOf(GitHubApiError);
  });

  it("updateRef refuses a non-fast-forward and accepts a child of the tip", async () => {
    const api = createFakeGitHubApi();
    api.createRepo("o", "r");
    const t0 = (await api.getRef("o", "r", "main"))!.sha;
    const c0 = await api.getCommit("o", "r", t0);
    const person = { name: "A", email: "a@example.com", date: "2026-11-06T00:00:00Z" };
    const child = await api.createCommit("o", "r", { message: "x", tree: c0.tree, parents: [t0], author: person });
    const outside = await api.pushExternal("o", "r", "main", { "other.md": "o\n" });
    expect(await api.updateRef("o", "r", "main", child)).toBe("not_fast_forward");
    expect((await api.getRef("o", "r", "main"))!.sha).toBe(outside);
    const onTop = await api.createCommit("o", "r", { message: "y", tree: c0.tree, parents: [outside], author: person });
    expect(await api.updateRef("o", "r", "main", onTop)).toBe("ok");
    expect((await api.getRef("o", "r", "main"))!.sha).toBe(onTop);

    api.injectRefRaces(1);
    const next = await api.createCommit("o", "r", { message: "z", tree: c0.tree, parents: [onTop], author: person });
    expect(await api.updateRef("o", "r", "main", next)).toBe("not_fast_forward");
    const raced = (await api.getRef("o", "r", "main"))!.sha;
    expect(raced).not.toBe(onTop);
    expect((await api.getCommit("o", "r", raced)).parents).toEqual([onTop]);
    expect(api.calls).toContain("updateRef");
    expect(api.calls).not.toContain("pushExternal");
  });

  it("createTree deletes before inserting and prunes folders left empty; refuses a blob under a blob", async () => {
    const api = createFakeGitHubApi();
    api.createRepo("o", "r", { empty: true });
    const b = await api.createBlob("o", "r", enc("b\n"));
    const base = await api.createTree("o", "r", null, [
      { path: "a/x.md", mode: "100644", type: "blob", sha: b },
      { path: "a/deep/y.md", mode: "100644", type: "blob", sha: b },
      { path: "keep.md", mode: "100644", type: "blob", sha: b },
    ]);
    const folderToFile = await api.createTree("o", "r", base, [
      { path: "a/x.md", mode: "100644", type: "blob", sha: null },
      { path: "a/deep/y.md", mode: "100644", type: "blob", sha: null },
      { path: "a", mode: "100644", type: "blob", sha: b },
    ]);
    const listed = await api.getTree("o", "r", folderToFile, true);
    expect(listed.entries.map((e) => [e.path, e.type])).toEqual([
      ["a", "blob"],
      ["keep.md", "blob"],
    ]);
    const pruned = await api.createTree("o", "r", base, [{ path: "a/deep/y.md", mode: "100644", type: "blob", sha: null }]);
    expect((await api.getTree("o", "r", pruned, true)).entries.map((e) => e.path)).toEqual(["a", "a/x.md", "keep.md"]);
    await expect(
      api.createTree("o", "r", base, [{ path: "keep.md/under.md", mode: "100644", type: "blob", sha: b }])
    ).rejects.toMatchObject({ code: "unprocessable", status: 422 });

    api.truncateRecursiveTreesOver(2);
    const truncated = await api.getTree("o", "r", base, true);
    expect(truncated.truncated).toBe(true);
    expect(truncated.entries).toHaveLength(2);
    expect((await api.getTree("o", "r", base, false)).truncated).toBe(false);
  });
});
