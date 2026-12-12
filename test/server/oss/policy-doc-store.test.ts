// Phase 2 policy-store: the fail-closed DocStore policy decorator
// (p2-interfaces §5.2) over a real BackendDocStore on the memory version store.

import { beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type { DocPrincipal, DocResult, DocStore, TextReadResult } from "@draftmesh/engine/docs/doc-store";
import type { AgentRole, HumanRole, PolicyEvaluator } from "@draftmesh/engine/policy/types";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { decorateStoreWithPolicy, POLICY_STORE_MEMBERS } from "@draftmesh/server/docs/policy-doc-store";
import { roleDefaultEvaluator, scriptedEvaluator } from "./policy-test-evaluator.js";

const OWNER = "01OWNEROWNEROWNEROWNEROWNE";
const EDITOR = "01EDITOREDITOREDITOREDITOR";
const COMMENTER = "01COMMENTERCOMMENTERCOMMEN";
const AGENT = "agt_01AGENTAGENTAGENTAGENTAG";

const DOC = "public/b.md";
const SECRET = "secret/a.md";
const BODY = "# B\n\nThe quick brown fox jumps over the lazy dog.\n";

const dp = (principalId: string, displayName: string): DocPrincipal => ({
  principalId,
  displayName,
  email: null,
  principalKind: "user",
});

beforeEach(() => {
  resetTipSnapshotCache();
});

interface Harness {
  inner: DocStore;
  backend: VersionBackend;
}

function harness(): Harness {
  const workspaceId = ulid();
  const backend = createMemoryVersionStore().backendFor("t", ulid());
  const inner = createBackendDocStore({
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId,
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "T", email: "t@draftmesh.local" },
  });
  return { inner, backend };
}

function asMember(inner: DocStore, role: HumanRole, id: string, policy: PolicyEvaluator = roleDefaultEvaluator()): DocStore {
  return decorateStoreWithPolicy(inner, { caller: { kind: "member", id, role }, callerIds: [id], policy });
}

function asAgent(inner: DocStore, role: AgentRole, policy: PolicyEvaluator = roleDefaultEvaluator()): DocStore {
  return decorateStoreWithPolicy(inner, {
    caller: { kind: "agent", id: AGENT, name: "Aria", role },
    callerIds: [AGENT],
    policy,
    writePrincipal: dp(AGENT, "Aria"),
    writeStamp: { author: "Aria", principalKind: "agent", principalId: AGENT },
  });
}

function unwrap<T>(result: DocResult<T>, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

async function readText(store: DocStore, path: string): Promise<TextReadResult> {
  const value = unwrap(await store.read(path), `read ${path}`);
  if (value.encoding !== "text") throw new Error("expected text");
  return value;
}

/** Seed `paths` through an owner-decorated store; returns that store. */
async function seed(inner: DocStore, paths: string[] = [DOC]): Promise<DocStore> {
  const owner = asMember(inner, "owner", OWNER);
  for (const path of paths) {
    unwrap(await owner.save(path, { content: BODY, baseVersionId: "" }, dp(OWNER, "Owner")), `seed ${path}`);
  }
  return owner;
}

const comment = (baseVersionId: string, text = "hi") => ({
  baseVersionId,
  type: "comment" as const,
  anchor: { quote: "quick brown fox", spliceByteOffset: 0 },
  payload: { text } as never,
});
const suggestion = (baseVersionId: string) => ({
  baseVersionId,
  type: "suggestion" as const,
  anchor: { quote: "quick brown fox", spliceByteOffset: 0 },
  payload: { op: "replace", replacement: "swift auburn fox" } as never,
});

const tooLow = (capability: string, required: string) => ({
  ok: false,
  error: { code: "forbidden", reason: "capability_too_low", capability, required },
});

describe("POLICY_STORE_MEMBERS", () => {
  it("drops an inner member the table does not name", async () => {
    const { inner } = harness();
    const extra = { ...inner, sneakyBackdoor: async () => "leaked" } as unknown as DocStore;
    const decorated = asMember(extra, "owner", OWNER);
    expect("sneakyBackdoor" in decorated).toBe(false);
    for (const key of Object.keys(decorated)) expect(key in POLICY_STORE_MEMBERS, key).toBe(true);
  });

  it("never sets the advisory members the OSS host does not carry", () => {
    const { inner } = harness();
    const loaded = {
      ...inner,
      takedownList: "view",
      approvalCapability: "edit",
      accessSource: { kind: "member" },
      roleAdmitted: true,
    } as unknown as DocStore;
    const decorated = asMember(loaded, "owner", OWNER);
    for (const key of ["takedownList", "approvalCapability", "accessSource", "roleAdmitted"]) {
      expect(key in decorated, key).toBe(false);
    }
  });
});

describe("commenter", () => {
  it("reads and comments; everything else is capability_too_low", async () => {
    const { inner } = harness();
    await seed(inner);
    const store = asMember(inner, "commenter", COMMENTER);
    const me = dp(COMMENTER, "Cora");
    expect(store.grantCapability).toBe("comment");

    const doc = await readText(store, DOC);
    const v = doc.versionId;
    expect(await store.save(DOC, { content: "x\n", baseVersionId: v }, me)).toEqual(tooLow("comment", "edit"));
    expect((await store.addMarker(DOC, comment(v), me)).ok).toBe(true);
    const v2 = (await readText(store, DOC)).versionId;
    expect(await store.addMarker(DOC, suggestion(v2), me)).toEqual(tooLow("comment", "suggest"));
    expect(await store.decideSuggestion(DOC, "m-x", { baseVersionId: v2, action: "accept" }, me)).toEqual(
      tooLow("comment", "edit")
    );
    expect(await store.rollback(DOC, v)).toEqual(tooLow("comment", "edit"));
    expect(await store.rename({ from: DOC, to: "public/c.md", baseVersionId: v2 })).toEqual(tooLow("comment", "edit"));
    expect(await store.remove!(DOC, v2)).toEqual(tooLow("comment", "edit"));
    // Nothing above landed.
    expect((await readText(store, DOC)).content).toContain("quick brown fox");
  });

  it("cannot rewrite the owner's comment, whatever principal it hands the store", async () => {
    const { inner } = harness();
    const owner = await seed(inner);
    const added = unwrap(
      await owner.addMarker(DOC, comment((await readText(owner, DOC)).versionId, "owner's words"), dp(OWNER, "Owner")),
      "owner comment"
    );
    const store = asMember(inner, "commenter", COMMENTER);
    const spoofed = await store.patchMarker(
      DOC,
      added.marker.id,
      { baseVersionId: added.versionId, payload: { text: "mine now" } as never },
      dp(OWNER, "Owner")
    );
    expect(spoofed).toEqual({
      ok: false,
      error: { code: "forbidden", reason: "not_author", capability: "comment", required: "edit" },
    });
    // A reply is commentary.
    expect(
      (await store.patchMarker(DOC, added.marker.id, { baseVersionId: added.versionId, addReply: { text: "agreed" } }, dp(COMMENTER, "Cora"))).ok
    ).toBe(true);
  });
});

describe.each(["owner", "editor"] as const)("%s", (role) => {
  it("may do everything a commenter may not", async () => {
    const { inner } = harness();
    await seed(inner);
    const id = role === "owner" ? OWNER : EDITOR;
    const me = dp(id, role);
    const store = asMember(inner, role, id);
    expect(store.grantCapability).toBeUndefined();

    const first = (await readText(store, DOC)).versionId;
    const saved = unwrap(await store.save(DOC, { content: BODY + "\nMore.\n", baseVersionId: first }, me), "save");
    unwrap(await store.addMarker(DOC, comment(saved.versionId), me), "comment");
    const s = unwrap(await store.addMarker(DOC, suggestion((await readText(store, DOC)).versionId), me), "suggestion");
    unwrap(await store.decideSuggestion(DOC, s.marker.id, { baseVersionId: s.versionId, action: "accept" }, me), "decide");
    expect((await readText(store, DOC)).content).toContain("swift auburn fox");
    unwrap(await store.rollback(DOC, first), "rollback");
    unwrap(
      await store.rename({ from: DOC, to: "public/c.md", baseVersionId: (await readText(store, DOC)).versionId }),
      "rename"
    );
    unwrap(await store.remove!("public/c.md", (await readText(store, "public/c.md")).versionId), "remove");
    expect(await store.read("public/c.md")).toEqual({ ok: false, error: { code: "not_found" } });
  });
});

describe("agents", () => {
  it("a reader agent reads and writes nothing", async () => {
    const { inner } = harness();
    const owner = await seed(inner);
    const ownerComment = unwrap(
      await owner.addMarker(DOC, comment((await readText(owner, DOC)).versionId), dp(OWNER, "Owner")),
      "owner comment"
    );
    const store = asAgent(inner, "reader");
    const me = dp("anything", "Whoever");
    expect(store.grantCapability).toBe("view");
    const v = (await readText(store, DOC)).versionId;

    const writes: Array<Promise<DocResult<unknown>>> = [
      store.save(DOC, { content: "x\n", baseVersionId: v }, me),
      store.addMarker(DOC, comment(v), me),
      store.addMarker(DOC, suggestion(v), me),
      store.patchMarker(DOC, ownerComment.marker.id, { baseVersionId: v, addReply: { text: "r" } }, me),
      store.decideSuggestion(DOC, "m-x", { baseVersionId: v, action: "accept" }, me),
      store.recordApproval(DOC, { decision: "approved", baseVersionId: v }, me),
      store.rollback(DOC, v),
      store.rename({ from: DOC, to: "public/z.md", baseVersionId: v }),
      store.remove!(DOC, v),
    ];
    for (const result of await Promise.all(writes)) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("forbidden");
    }
    expect((await readText(store, DOC)).versionId).toBe(v);
  });

  it("a reviewer agent comments and suggests but does not save", async () => {
    const { inner } = harness();
    await seed(inner);
    const store = asAgent(inner, "reviewer");
    const me = dp(AGENT, "Aria");
    expect(store.grantCapability).toBe("suggest");
    unwrap(await store.addMarker(DOC, suggestion((await readText(store, DOC)).versionId), me), "suggestion");
    unwrap(await store.addMarker(DOC, comment((await readText(store, DOC)).versionId), me), "comment");
    expect(await store.save(DOC, { content: "x\n", baseVersionId: (await readText(store, DOC)).versionId }, me)).toEqual(
      tooLow("suggest", "edit")
    );
  });

  it("a collaborator agent's writes are stamped as the agent, whatever the request claims", async () => {
    const { inner, backend } = harness();
    await seed(inner);
    const store = asAgent(inner, "collaborator");
    const spoof = dp(OWNER, "Owner");
    unwrap(
      await store.save(
        DOC,
        {
          content: BODY + "\nAgent line.\n",
          baseVersionId: (await readText(store, DOC)).versionId,
          author: "Owner",
          principalKind: "user",
          principalId: OWNER,
        },
        spoof
      ),
      "agent save"
    );
    const head = (await backend.log({ limit: 1 })).entries[0];
    expect(head?.authorEmail).toBe(`${AGENT}@draftmesh.agent`);
    expect(head?.authorName).toBe("Aria");
    const history = unwrap(await store.history(DOC, { pageSize: 5, cursor: null }), "history");
    expect(history.items[0]?.principalKind).toBe("agent");
    expect(history.items[0]?.principalId).toBe(AGENT);

    const added = unwrap(
      await store.addMarker(
        DOC,
        { ...comment((await readText(store, DOC)).versionId), author: "Owner", principalKind: "user", principalId: OWNER },
        spoof
      ),
      "agent marker"
    );
    const stored = (await readText(store, DOC)).markers.find((m) => m.id === added.marker.id);
    expect(stored?.principalKind).toBe("agent");
    expect(stored?.principalId).toBe(AGENT);
    expect(stored?.author).toBe("Aria");

    const replied = unwrap(
      await store.patchMarker(
        DOC,
        added.marker.id,
        {
          baseVersionId: added.versionId,
          addReply: { text: "reply", author: "Owner", principalKind: "user", principalId: OWNER },
        },
        spoof
      ),
      "agent reply"
    );
    const reply = replied.marker.replies.at(-1);
    expect(reply?.principalId).toBe(AGENT);
    expect(reply?.principalKind).toBe("agent");
  });
});

describe("recordApproval — the addressee door", () => {
  it("refuses a commenter without an open request, then admits them once asked", async () => {
    const { inner } = harness();
    const owner = await seed(inner);
    const store = asMember(inner, "commenter", COMMENTER);
    const me = dp(COMMENTER, "Cora");

    const v = (await readText(store, DOC)).versionId;
    expect(await store.recordApproval(DOC, { decision: "approved", baseVersionId: v }, me)).toEqual(
      tooLow("comment", "edit")
    );

    unwrap(
      await owner.addMarker(
        DOC,
        {
          baseVersionId: v,
          type: "approval_request",
          anchor: { quote: "", spliceByteOffset: 0 },
          payload: {} as never,
          assignedTo: { name: "Cora", principalId: COMMENTER },
        },
        dp(OWNER, "Owner")
      ),
      "request"
    );
    const approved = await store.recordApproval(
      DOC,
      { decision: "approved", baseVersionId: (await readText(store, DOC)).versionId },
      me
    );
    expect(approved.ok, JSON.stringify(approved)).toBe(true);
  });

  it("a request addressed to someone else does not admit the commenter", async () => {
    const { inner } = harness();
    const owner = await seed(inner);
    unwrap(
      await owner.addMarker(
        DOC,
        {
          baseVersionId: (await readText(owner, DOC)).versionId,
          type: "approval_request",
          anchor: { quote: "", spliceByteOffset: 0 },
          payload: {} as never,
          assignedTo: { name: "Ed", principalId: EDITOR },
        },
        dp(OWNER, "Owner")
      ),
      "request"
    );
    const store = asMember(inner, "commenter", COMMENTER);
    // Claiming the addressee's principal changes nothing: identity is callerIds.
    expect(
      await store.recordApproval(DOC, { decision: "approved", baseVersionId: (await readText(store, DOC)).versionId }, dp(EDITOR, "Ed"))
    ).toEqual(tooLow("comment", "edit"));
  });
});

describe("path rules", () => {
  async function scopedReader() {
    const { inner } = harness();
    const owner = await seed(inner, [SECRET, DOC]);
    for (const path of [SECRET, DOC]) {
      unwrap(await owner.addMarker(path, comment((await readText(owner, path)).versionId), dp(OWNER, "Owner")), `comment ${path}`);
    }
    return { inner, store: asAgent(inner, "reader", scriptedEvaluator({ denyReadAgentPaths: ["secret/"] })) };
  }

  it("filters enumeration and marker queries, hides reads, drops sweeps, refuses export", async () => {
    const { inner, store } = await scopedReader();

    const page = unwrap(await store.list({ pageSize: 100, cursor: null }), "list");
    const listed = page.docs.map((d) => d.path);
    expect(listed).toContain(DOC);
    expect(listed).not.toContain(SECRET);

    expect(inner.listAll).toBeDefined();
    const all = unwrap(await store.listAll!(), "listAll").map((d) => d.path);
    expect(all).toContain(DOC);
    expect(all).not.toContain(SECRET);

    const markers = unwrap(await store.queryMarkers({}, dp(AGENT, "Aria")), "queryMarkers");
    expect(markers.items.some((i) => i.docPath === DOC)).toBe(true);
    expect(markers.items.some((i) => i.docPath === SECRET)).toBe(false);

    expect(await store.read(SECRET)).toEqual({ ok: false, error: { code: "not_found" } });
    expect(await store.history(SECRET, { pageSize: 5, cursor: null })).toEqual({ ok: false, error: { code: "not_found" } });
    expect(store.sweepReads).toBeUndefined();

    expect(inner.exportSnapshot).toBeDefined();
    const exported = await store.exportSnapshot!(null);
    expect(exported.ok).toBe(false);
    if (!exported.ok) expect(exported.error.code).toBe("forbidden");
  });

  it("a write to a hidden path answers not_found, never confirming it", async () => {
    const { inner } = await scopedReader();
    // A collaborator agent under the same rule: edit allowed by role, read denied by rule.
    const store = asAgent(inner, "collaborator", scriptedEvaluator({ denyReadAgentPaths: ["secret/"] }));
    const me = dp(AGENT, "Aria");
    const notFound = { ok: false, error: { code: "not_found" } };
    expect(await store.save(SECRET, { content: "x\n", baseVersionId: "" }, me)).toEqual(notFound);
    expect(await store.decideSuggestion(SECRET, "m-x", { baseVersionId: "v", action: "accept" }, me)).toEqual(notFound);
    expect(await store.patchMarker(SECRET, "m-x", { baseVersionId: "v", addReply: { text: "r" } }, me)).toEqual(notFound);
    expect(await store.remove!(SECRET, "v")).toEqual(notFound);
  });

  it("refuses workspace-grained writes and exports for a path-scoped caller, and filters the deleted list", async () => {
    const { inner } = await scopedReader();
    const seen: { importPrincipal: DocPrincipal[]; exportsRecorded: number } = { importPrincipal: [], exportsRecorded: 0 };
    const stubbed = {
      ...inner,
      listDeleted: async () => ({
        ok: true,
        value: { items: [{ path: SECRET }, { path: DOC }] as never, nextCursor: null },
      }),
      importFiles: async (_input: unknown, principal: DocPrincipal) => {
        seen.importPrincipal.push(principal);
        return { ok: true, value: {} as never };
      },
      recordWorkspaceExport: async () => {
        seen.exportsRecorded += 1;
      },
    } as unknown as DocStore;
    const policy = scriptedEvaluator({ denyReadAgentPaths: ["secret/"] });
    const scoped = asAgent(stubbed, "collaborator", policy);
    const policyRefusal = { ok: false, error: { code: "forbidden", detail: "Denied by this server's policy." } };

    // Rename rewrites referrers anywhere (hidden ones included) and reports them.
    expect(await scoped.rename({ from: DOC, to: "public/x.md", baseVersionId: "v" })).toEqual(policyRefusal);
    expect(await scoped.importFiles!({} as never, dp(OWNER, "Owner"))).toEqual(policyRefusal);
    await expect(scoped.recordWorkspaceExport!({} as never)).rejects.toThrow();
    expect(seen).toEqual({ importPrincipal: [], exportsRecorded: 0 });

    const deleted = unwrap(await scoped.listDeleted!({ pageSize: 10, cursor: null }), "listDeleted");
    expect(deleted.items.map((i) => i.path)).toEqual([DOC]);

    // The same agent unscoped: import goes through as the AGENT, whatever principal it was handed.
    const unscoped = asAgent(stubbed, "collaborator");
    unwrap(await unscoped.importFiles!({} as never, dp(OWNER, "Owner")), "import");
    expect(seen.importPrincipal.map((p) => p.principalId)).toEqual([AGENT]);
    await unscoped.recordWorkspaceExport!({} as never);
    expect(seen.exportsRecorded).toBe(1);
    const all = unwrap(await unscoped.listDeleted!({ pageSize: 10, cursor: null }), "listDeleted unscoped");
    expect(all.items.map((i) => i.path)).toEqual([SECRET, DOC]);

    // A member's principal argument passes through untouched.
    unwrap(await asMember(stubbed, "owner", OWNER).importFiles!({} as never, dp(OWNER, "Owner")), "owner import");
    expect(seen.importPrincipal.at(-1)?.principalId).toBe(OWNER);
    // A reader may not import or record an export at all.
    const reader = asAgent(stubbed, "reader");
    expect(await reader.importFiles!({} as never, dp(AGENT, "Aria"))).toEqual(tooLow("view", "edit"));
    await expect(reader.recordWorkspaceExport!({} as never)).rejects.toThrow();
  });

  it("without path rules the sweep seam is re-vouched for this store's own read", async () => {
    const { inner } = harness();
    await seed(inner);
    expect(inner.sweepReads?.readsAs).toBe(inner.read);
    const store = asAgent(inner, "reader");
    expect(store.sweepReads).toBeDefined();
    expect(store.sweepReads!.readsAs).toBe(store.read);
    expect(store.sweepReads!.readsAs).not.toBe(inner.read);
  });
});

describe("human_required", () => {
  it("a save the policy marks human_required answers the human_required error", async () => {
    const { inner } = harness();
    await seed(inner);
    const store = asMember(inner, "owner", OWNER, scriptedEvaluator({ human: ["edit"] }));
    const result = await store.save(
      DOC,
      { content: "x\n", baseVersionId: (await readText(store, DOC)).versionId },
      dp(OWNER, "Owner")
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "human_required",
        humanRequired: { source: "rule", action: "edit", roles: ["owner", "editor"], ruleIndex: 0 },
      },
    });
  });
});

describe("remove", () => {
  it("is defined even when the inner store lacks it, and refuses", async () => {
    const { inner } = harness();
    await seed(inner);
    const withoutRemove = { ...inner } as DocStore & { remove?: unknown };
    delete withoutRemove.remove;
    expect(withoutRemove.remove).toBeUndefined();
    for (const store of [asMember(withoutRemove, "owner", OWNER), asMember(withoutRemove, "commenter", COMMENTER)]) {
      expect(typeof store.remove).toBe("function");
      const result = await store.remove!(DOC, (await readText(store, DOC)).versionId);
      expect(result.ok).toBe(false);
    }
    expect((await readText(inner, DOC)).content).toBe(BODY);
  });
});
