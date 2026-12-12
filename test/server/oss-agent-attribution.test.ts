// Phase 4 (p4-engine-markers): an agent acting for a member — a write
// principal carrying `actor: { kind: "agent", onBehalfOf }` — is attributed as
// the agent on every marker, reply and approval it writes, commits as the
// agent with the member as committer, and version history reads that back as
// `principalKind: "agent"` plus `onBehalfOf`. Docker-free: BackendDocStore
// over the in-memory version store.

import { beforeEach, describe, expect, it } from "vitest";
import { createTestVersionBackend } from "../helpers/version-store-fixture.js";
import type { DocPrincipal, DocResult, DocStore } from "@draftmesh/engine/docs/doc-store";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";

const AGENT: DocPrincipal = {
  principalId: "agent-01abc",
  displayName: "release-bot",
  email: "agent-01abc@draftmesh.agent",
  principalKind: "user",
  actor: { kind: "agent", onBehalfOf: { principalId: "01OWNER", displayName: "Dana" } },
};

const MEMBER: DocPrincipal = {
  principalId: "01MEMBER",
  displayName: "Mia",
  email: "01MEMBER@draftmesh.internal",
  principalKind: "user",
};

const ON_BEHALF = { name: "Dana", principalId: "01OWNER" };

beforeEach(() => {
  resetTipSnapshotCache();
});

function harness(extra: { commitCommitter?: { name: string; email: string } } = {}): {
  store: DocStore;
  backend: VersionBackend;
} {
  const backend = createTestVersionBackend();
  const store = createBackendDocStore({
    ...extra,
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId: "ws-attribution",
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Operator", email: "operator@draftmesh.internal" },
  });
  return { store, backend };
}

function ok<T>(result: DocResult<T>, what: string): T {
  if (!result.ok) throw new Error(`${what}: ${JSON.stringify(result.error)}`);
  return result.value;
}

async function newestHistory(store: DocStore, path: string) {
  const page = ok(await store.history(path, { pageSize: 5, cursor: null }), `history ${path}`);
  const item = page.items[0];
  if (item === undefined) throw new Error(`no history for ${path}`);
  return item;
}

async function newestCommit(backend: VersionBackend) {
  const page = await backend.log({ limit: 1 });
  const entry = page.entries[0];
  if (entry === undefined) throw new Error("no commits");
  return entry;
}

describe("agent acting for a member: markers, approvals and history", () => {
  it("recordApproval stamps the agent kind and onBehalfOf; history reads them back", async () => {
    const { store, backend } = harness();
    const v1 = ok(await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, AGENT), "save");
    const approved = ok(
      await store.recordApproval("plan.md", { decision: "approved", baseVersionId: v1.versionId }, AGENT),
      "recordApproval"
    );
    const mine = approved.approvals.find((a) => a.principalId === AGENT.principalId);
    expect(mine?.principalKind).toBe("agent");
    expect(mine?.onBehalfOf?.name).toBe("Dana");
    const read = ok(await store.read("plan.md"), "read");
    if (read.encoding !== "text") throw new Error("expected text");
    const persisted = read.markers.find((m) => m.type === "approval");
    expect(persisted?.onBehalfOf).toEqual(ON_BEHALF);

    const commit = await newestCommit(backend);
    expect(commit.authorName).toBe("release-bot");
    expect(commit.authorEmail).toBe("agent-01abc@draftmesh.agent");
    expect(commit.committerName).toBe("Dana");
    expect(commit.committerEmail).toBe("01OWNER@draftmesh.internal");

    const item = await newestHistory(store, "plan.md");
    expect(item.principal).toBe("release-bot");
    expect(item.principalKind).toBe("agent");
    expect(item.onBehalfOf).toEqual(ON_BEHALF);
  });

  it("addMarker comment and a patch reply carry onBehalfOf", async () => {
    const { store } = harness();
    const v1 = ok(await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, AGENT), "save");
    const added = ok(
      await store.addMarker(
        "plan.md",
        {
          baseVersionId: v1.versionId,
          type: "comment",
          anchor: { quote: "alpha", spliceByteOffset: 5 },
          payload: { text: "check this" },
        },
        AGENT
      ),
      "addMarker"
    );
    expect(added.marker.principalKind).toBe("agent");
    expect(added.marker.onBehalfOf).toEqual(ON_BEHALF);
    const replied = ok(
      await store.patchMarker("plan.md", added.marker.id, { baseVersionId: added.versionId, addReply: { text: "done" } }, AGENT),
      "patchMarker"
    );
    expect(replied.marker.replies[0]?.onBehalfOf).toEqual(ON_BEHALF);
    const item = await newestHistory(store, "plan.md");
    expect(item.principalKind).toBe("agent");
    expect(item.onBehalfOf).toEqual(ON_BEHALF);
  });

  it("rollback with the principal names the agent, with onBehalfOf", async () => {
    const { store, backend } = harness();
    const v1 = ok(await store.save("plan.md", { content: "one\n", baseVersionId: "" }, MEMBER), "save v1");
    ok(await store.save("plan.md", { content: "two\n", baseVersionId: v1.versionId }, MEMBER), "save v2");
    const restored = ok(await store.rollback("plan.md", v1.versionId, AGENT), "rollback");
    expect(restored.kind).not.toBe("noop");
    const commit = await newestCommit(backend);
    expect(commit.authorName).toBe("release-bot");
    expect(commit.committerEmail).toBe("01OWNER@draftmesh.internal");
    const item = await newestHistory(store, "plan.md");
    expect(item.principal).toBe("release-bot");
    expect(item.principalKind).toBe("agent");
    expect(item.onBehalfOf).toEqual(ON_BEHALF);
  });

  it("rollback without a principal keeps the fallback author", async () => {
    const { store, backend } = harness();
    const v1 = ok(await store.save("plan.md", { content: "one\n", baseVersionId: "" }, MEMBER), "save v1");
    ok(await store.save("plan.md", { content: "two\n", baseVersionId: v1.versionId }, MEMBER), "save v2");
    ok(await store.rollback("plan.md", v1.versionId), "rollback");
    const commit = await newestCommit(backend);
    expect(commit.authorName).toBe("Operator");
    expect(commit.authorEmail).toBe("operator@draftmesh.internal");
  });

  it("rename with the principal names the agent, with onBehalfOf", async () => {
    const { store, backend } = harness();
    const v1 = ok(await store.save("plan.md", { content: "one\n", baseVersionId: "" }, MEMBER), "save");
    ok(await store.rename({ from: "plan.md", to: "roadmap.md", baseVersionId: v1.versionId }, AGENT), "rename");
    const commit = await newestCommit(backend);
    expect(commit.authorName).toBe("release-bot");
    expect(commit.authorEmail).toBe("agent-01abc@draftmesh.agent");
    expect(commit.committerName).toBe("Dana");
    expect(commit.committerEmail).toBe("01OWNER@draftmesh.internal");
    const item = await newestHistory(store, "roadmap.md");
    expect(item.principal).toBe("release-bot");
    expect(item.onBehalfOf).toEqual(ON_BEHALF);
  });

  it("remove and restoreDeleted with the principal name the agent, with onBehalfOf", async () => {
    const { store, backend } = harness();
    const v1 = ok(await store.save("plan.md", { content: "one\n", baseVersionId: "" }, MEMBER), "save");
    if (store.remove === undefined || store.restoreDeleted === undefined) throw new Error("delete surface missing");
    ok(await store.remove("plan.md", v1.versionId, AGENT), "remove");
    let commit = await newestCommit(backend);
    expect(commit.authorName).toBe("release-bot");
    expect(commit.authorEmail).toBe("agent-01abc@draftmesh.agent");
    expect(commit.committerName).toBe("Dana");
    expect(commit.committerEmail).toBe("01OWNER@draftmesh.internal");
    ok(await store.restoreDeleted("plan.md", AGENT), "restoreDeleted");
    commit = await newestCommit(backend);
    expect(commit.authorName).toBe("release-bot");
    expect(commit.committerEmail).toBe("01OWNER@draftmesh.internal");
    const item = await newestHistory(store, "plan.md");
    expect(item.principal).toBe("release-bot");
    expect(item.onBehalfOf).toEqual(ON_BEHALF);
  });

  it("a plain member principal: no onBehalfOf, and no committer distinct from the author", async () => {
    const { store, backend } = harness();
    const v1 = ok(await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, MEMBER), "save");
    const approved = ok(
      await store.recordApproval("plan.md", { decision: "approved", baseVersionId: v1.versionId }, MEMBER),
      "recordApproval"
    );
    const mine = approved.approvals.find((a) => a.principalId === MEMBER.principalId);
    expect(mine?.principalKind).toBe("user");
    expect(mine?.onBehalfOf).toBeUndefined();
    const commit = await newestCommit(backend);
    expect(commit.authorEmail).toBe("01MEMBER@draftmesh.internal");
    expect(commit.committerEmail === undefined || commit.committerEmail === commit.authorEmail).toBe(true);
    const item = await newestHistory(store, "plan.md");
    expect(item.onBehalfOf).toBeUndefined();
  });

  it("the per-write committer wins over the store-level one; without one the store-level committer stays", async () => {
    const { store, backend } = harness({ commitCommitter: { name: "Op", email: "op@draftmesh.internal" } });
    const v1 = ok(await store.save("plan.md", { content: "one\n", baseVersionId: "" }, AGENT), "agent save");
    let commit = await newestCommit(backend);
    expect(commit.committerName).toBe("Dana");
    expect(commit.committerEmail).toBe("01OWNER@draftmesh.internal");
    ok(await store.save("plan.md", { content: "two\n", baseVersionId: v1.versionId }, MEMBER), "member save");
    commit = await newestCommit(backend);
    expect(commit.committerName).toBe("Op");
    expect(commit.committerEmail).toBe("op@draftmesh.internal");
  });
});
