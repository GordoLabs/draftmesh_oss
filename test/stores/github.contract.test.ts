// The GitHub store (over the in-memory fake GitHub API, real git object
// hashing) through the shared store contracts. Each fresh workspace is a new
// repository holding one outside commit (README.md at the root) with the
// workspace in `docs/`; a sibling workspace is another top-level folder of
// the same repository.
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { createFakeGitHubApi } from "@draftmesh/store-github/fake-github-api";
import { createGitHubBackend } from "@draftmesh/store-github/github-backend";
import type { BackendCapability } from "@draftmesh/engine/version/backend-contract";
import { describeStoreContracts } from "../helpers/store-contracts.js";

const api = createFakeGitHubApi();
let repos = 0;
let siblings = 0;

function backendFor(repo: string, dir: string) {
  return createGitHubBackend({
    api,
    owner: "acme",
    repo,
    branch: "main",
    dir,
    lockKey: `github:acme/${repo}#main:${dir}`,
  });
}

describeStoreContracts({
  name: "github (fake API, dir docs)",
  capabilities: new Set<BackendCapability>(["blob-address", "ancestry", "resolve-token"]),
  traits: { idPattern: /^[0-9a-f]{40}$/, timePrecisionMs: 1000, oidIsSha256: false },
  async fresh() {
    const repo = `repo-${++repos}`;
    api.createRepo("acme", repo);
    return { scope: repo, workspaceId: ulid(), backend: backendFor(repo, "docs") };
  },
  async workspaceIn(scope) {
    return { workspaceId: ulid(), backend: backendFor(scope, `ws-${++siblings}`) };
  },
});

describe("github (fake API) — an outside push is what the DocStore reads", () => {
  it("a push to docs/ from another git client changes the document the doc store serves", async () => {
    const repo = `repo-${++repos}`;
    api.createRepo("acme", repo);
    let clock = Date.UTC(2026, 10, 6, 12, 0, 0);
    const backend = createGitHubBackend({
      api,
      owner: "acme",
      repo,
      branch: "main",
      dir: "docs",
      lockKey: `github:acme/${repo}#main:docs`,
      now: () => clock,
    });
    const store = createBackendDocStore({
      backend,
      maxDocumentBytes: 1_000_000,
      workspaceId: ulid(),
      audit: { record: async () => {}, recordRollback: async () => {} },
      fallbackCommitAuthor: { name: "Contract Tester", email: "contract@draftmesh.internal" },
    });
    resetTipSnapshotCache();
    await backend.commit({ files: { "notes.md": "ours\n" }, message: "seed", author: { name: "Ada", email: "ada@example.com" } });
    const before = await store.read("notes.md");
    expect(before.ok && before.value.encoding === "text" ? before.value.content : null).toBe("ours\n");

    const outside = await api.pushExternal("acme", repo, "main", { "docs/notes.md": "theirs\n" });
    clock += 3000;
    resetTipSnapshotCache();
    const after = await store.read("notes.md");
    expect(after.ok).toBe(true);
    if (!after.ok || after.value.encoding !== "text") throw new Error("expected a text read");
    expect(after.value.content).toBe("theirs\n");
    expect(after.value.versionId).toBe(outside);
  });
});
