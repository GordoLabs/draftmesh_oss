// Opt-in, read-only smoke against real GitHub. Set DM_TEST_GITHUB_REPO
// ("owner/repo") and DM_TEST_GITHUB_TOKEN to run it. Never writes.
import { describe, expect, it } from "vitest";
import { createFetchGitHubApi } from "../src/github-api.js";

const REPO = process.env.DM_TEST_GITHUB_REPO;
const TOKEN = process.env.DM_TEST_GITHUB_TOKEN;

describe.skipIf(!REPO || !TOKEN)("GitHub API (live, read-only)", () => {
  it("reads the repo, its default branch ref, and that commit's tree", async () => {
    const [owner, repo] = (REPO ?? "").split("/") as [string, string];
    const api = createFetchGitHubApi({ token: TOKEN ?? null });
    const { defaultBranch } = await api.getRepo(owner, repo);
    expect(defaultBranch.length).toBeGreaterThan(0);
    const ref = await api.getRef(owner, repo, defaultBranch);
    expect(ref?.sha).toMatch(/^[0-9a-f]{40}$/);
    const commit = await api.getCommit(owner, repo, ref!.sha);
    const tree = await api.getTree(owner, repo, commit.tree, true);
    expect(tree.sha).toBe(commit.tree);
    expect(Array.isArray(tree.entries)).toBe(true);
  });
});
