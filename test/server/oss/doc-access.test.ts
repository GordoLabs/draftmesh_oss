// Phase 2 doc-access: the OSS DocStore resolver, directory and creator
// (p2-interfaces §5.3, §5.4) over the memory version store.
//
// The MetaStore here is a small in-test fake of the MetaStore contract (the
// members / agents / workspaces slices createOssDocAccess reads), and the
// policy is the ROLE_DEFAULTS evaluator from ./policy-test-evaluator: the
// SQLite MetaStore and the real evaluator were not in the checkout when this
// unit was built. The fake keeps the real store's observable rules: rows are
// returned as copies (re-read every call), workspace names are unique
// case-insensitively (the schema's COLLATE NOCASE) and a duplicate throws the
// real MetaConflictError("workspace_name_taken").

import { beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { createMemoryVersionStore, type MemoryVersionStore } from "@draftmesh/store-memory";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type {
  DocAccessContext,
  DocPrincipal,
  DocResult,
  DocStore,
  TextReadResult,
} from "@draftmesh/engine/docs/doc-store";
import { DOC_ACTIONS, FLOOR_ACTIONS, type Action, type AgentRole, type HumanRole } from "@draftmesh/engine/policy/types";
import {
  MetaConflictError,
  type AgentRecord,
  type MemberRecord,
  type MetaStore,
  type NewWorkspace,
  type WorkspaceRecord,
} from "@draftmesh/platform/meta/meta-store";
import { createOssDocAccess } from "@draftmesh/server/docs/doc-access";
import type { OssCommit, OssDocAccess } from "@draftmesh/server/docs/doc-access-types";
import { POLICY_DENIED_DETAIL } from "@draftmesh/server/docs/marker-gates";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { memberPrincipal, newAgentId, newMemberId } from "@draftmesh/server/oss/identity";
import { roleDefaultEvaluator } from "./policy-test-evaluator.js";

const INSTALL = "01INSTALLINSTALLINSTALLINS";
const TEMP_LABEL = "temporary memory store";
const BODY = "# A\n\nThe quick brown fox jumps over the lazy dog.\n";

// ---------------------------------------------------------------------------
// Fake MetaStore (members / agents / workspaces)
// ---------------------------------------------------------------------------

interface FakeMeta {
  meta: MetaStore;
  addMember(role: HumanRole, name?: string): MemberRecord;
  addAgent(role: AgentRole, name?: string): AgentRecord;
  addWorkspace(name: string, store?: string): WorkspaceRecord;
  disableMember(id: string): void;
  disableAgent(id: string): void;
}

function fakeMeta(): FakeMeta {
  const members = new Map<string, MemberRecord>();
  const agents = new Map<string, AgentRecord>();
  const workspaces: WorkspaceRecord[] = [];
  let clock = 1_700_000_000_000;
  const tick = () => (clock += 1);
  const copy = <T extends object>(v: T | undefined): T | null => (v === undefined ? null : { ...v });

  const createWorkspace = (input: NewWorkspace): WorkspaceRecord => {
    const name = input.name.trim();
    if (workspaces.some((w) => w.name.toLowerCase() === name.toLowerCase())) {
      throw new MetaConflictError("workspace_name_taken");
    }
    const row: WorkspaceRecord = {
      id: ulid(),
      name,
      store: input.store,
      source: input.source,
      createdBy: input.createdBy,
      createdAt: tick(),
    };
    workspaces.push(row);
    return { ...row };
  };

  const meta = {
    kind: "sqlite",
    durable: false,
    install: { id: async () => INSTALL },
    members: {
      get: async (id: string) => copy(members.get(id)),
      list: async () => [...members.values()].map((m) => ({ ...m })),
    },
    agents: {
      get: async (id: string) => copy(agents.get(id)),
      list: async () => [...agents.values()].map((a) => ({ ...a })),
    },
    workspaces: {
      get: async (id: string) => copy(workspaces.find((w) => w.id === id)),
      getByName: async (name: string) =>
        copy(workspaces.find((w) => w.name.toLowerCase() === name.trim().toLowerCase())),
      list: async () => workspaces.map((w) => ({ ...w })),
      create: async (input: NewWorkspace) => createWorkspace(input),
    },
  } as unknown as MetaStore;

  return {
    meta,
    addMember(role, name = role) {
      const m: MemberRecord = {
        id: newMemberId(),
        email: `${name}@example.test`,
        displayName: name,
        role,
        passwordHash: null,
        externalSubject: null,
        createdAt: tick(),
        disabledAt: null,
      };
      members.set(m.id, m);
      return { ...m };
    },
    addAgent(role, name = `${role}-bot`) {
      const a: AgentRecord = {
        id: newAgentId(),
        name,
        role,
        worksFor: null,
        createdBy: "system",
        createdAt: tick(),
        disabledAt: null,
      };
      agents.set(a.id, a);
      return { ...a };
    },
    addWorkspace(name, store = "temp:") {
      return createWorkspace({ name, store, source: "config", createdBy: null });
    },
    disableMember(id) {
      const m = members.get(id);
      if (m) m.disabledAt = tick();
    },
    disableAgent(id) {
      const a = agents.get(id);
      if (a) a.disabledAt = tick();
    },
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness extends FakeMeta {
  access: OssDocAccess;
  versions: MemoryVersionStore;
  backends: Map<string, VersionBackend>;
  opens: string[];
  commits: Array<{ ws: string; commit: OssCommit }>;
  /** Workspace ids whose NEXT open throws a generic error. */
  failNextOpen: Set<string>;
  ws: WorkspaceRecord;
}

function harness(opts: { onCommit?: (ws: string, commit: OssCommit) => void } = {}): Harness {
  const fake = fakeMeta();
  const versions = createMemoryVersionStore();
  const backends = new Map<string, VersionBackend>();
  const opens: string[] = [];
  const commits: Array<{ ws: string; commit: OssCommit }> = [];
  const failNextOpen = new Set<string>();
  const access = createOssDocAccess({
    meta: fake.meta,
    installId: INSTALL,
    openBackend: async (row) => {
      opens.push(row.id);
      if (!row.store.startsWith("temp:")) {
        const scheme = row.store.slice(0, row.store.indexOf(":") + 1);
        throw Object.assign(new Error(`Store "${scheme}" is not available yet`), { code: "store_unavailable" });
      }
      if (failNextOpen.delete(row.id)) throw new Error("transient open failure");
      const backend = versions.backendFor("oss", row.id);
      backends.set(row.id, backend);
      return backend;
    },
    describeStore: (url) => (url.startsWith("temp:") ? TEMP_LABEL : `store ${url}`),
    defaultStore: "temp:",
    maxDocumentBytes: 1_000_000,
    policy: roleDefaultEvaluator(),
    onCommit:
      opts.onCommit ??
      ((ws, commit) => {
        commits.push({ ws, commit });
      }),
  });
  const ws = fake.addWorkspace("Main");
  return { ...fake, access, versions, backends, opens, commits, failNextOpen, ws };
}

const memberCtx = (m: MemberRecord, extra: Partial<DocAccessContext> = {}): DocAccessContext => ({
  principalId: m.id,
  organizationId: INSTALL,
  callerEmail: m.email,
  callerDisplay: m.displayName,
  ...extra,
});

const agentCtx = (a: AgentRecord, extra: Partial<DocAccessContext> = {}): DocAccessContext => ({
  principalId: a.id,
  organizationId: INSTALL,
  callerEmail: null,
  callerDisplay: a.name,
  apiAgent: { token: "dm_agt_ref_01TOKEN", principalId: a.id, name: a.name },
  ...extra,
});

function unwrap<T>(result: DocResult<T>, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

async function readText(store: DocStore, path: string): Promise<TextReadResult> {
  const value = unwrap(await store.read(path), `read ${path}`);
  if (value.encoding !== "text") throw new Error("expected text");
  return value;
}

const comment = (baseVersionId: string) => ({
  baseVersionId,
  type: "comment" as const,
  anchor: { quote: "quick brown fox", spliceByteOffset: 0 },
  payload: { text: "hi" } as never,
});

const tooLow = (capability: string, required: string) => ({
  ok: false,
  error: { code: "forbidden", reason: "capability_too_low", capability, required },
});
const policyDenied = { ok: false, error: { code: "forbidden", detail: POLICY_DENIED_DETAIL } };
const unauthorized = { ok: false, error: { code: "unauthorized" } };

beforeEach(() => {
  resetTipSnapshotCache();
});

// ---------------------------------------------------------------------------
// Callers
// ---------------------------------------------------------------------------

describe("resolveCaller / resolve: callers", () => {
  it("no principal → unauthorized", async () => {
    const h = harness();
    const ctx: DocAccessContext = { principalId: null, organizationId: INSTALL };
    expect(await h.access.resolveCaller(ctx)).toBeNull();
    expect(await h.access.resolver.resolve(h.ws.id, ctx)).toEqual(unauthorized);
    expect(await h.access.resolver.resolve(h.ws.id, { principalId: "", organizationId: INSTALL })).toEqual(unauthorized);
  });

  it("unknown member id and unknown agent id → unauthorized", async () => {
    const h = harness();
    expect(await h.access.resolver.resolve(h.ws.id, { principalId: newMemberId(), organizationId: INSTALL })).toEqual(
      unauthorized
    );
    const ghost = newAgentId();
    expect(
      await h.access.resolver.resolve(h.ws.id, {
        principalId: ghost,
        organizationId: INSTALL,
        apiAgent: { token: "dm_agt_ref_x", principalId: ghost, name: "ghost" },
      })
    ).toEqual(unauthorized);
  });

  it("disabled member and disabled agent → unauthorized", async () => {
    const h = harness();
    const m = h.addMember("editor");
    const a = h.addAgent("collaborator");
    h.disableMember(m.id);
    h.disableAgent(a.id);
    expect(await h.access.resolver.resolve(h.ws.id, memberCtx(m))).toEqual(unauthorized);
    expect(await h.access.resolver.resolve(h.ws.id, agentCtx(a))).toEqual(unauthorized);
  });

  it("an agent whose apiAgent.principalId is not its id → unauthorized", async () => {
    const h = harness();
    const a = h.addAgent("collaborator");
    const other = h.addAgent("reader", "other");
    const ctx = agentCtx(a, { apiAgent: { token: "dm_agt_ref_x", principalId: other.id, name: a.name } });
    expect(await h.access.resolveCaller(ctx)).toBeNull();
    expect(await h.access.resolver.resolve(h.ws.id, ctx)).toEqual(unauthorized);
  });

  it("a member disabled AFTER a successful resolve is refused on the next resolve", async () => {
    const h = harness();
    const m = h.addMember("editor");
    expect((await h.access.resolver.resolve(h.ws.id, memberCtx(m))).ok).toBe(true);
    h.disableMember(m.id);
    expect(await h.access.resolver.resolve(h.ws.id, memberCtx(m))).toEqual(unauthorized);
    expect(await h.access.resolveCaller(memberCtx(m))).toBeNull();
  });

  it("resolves members and agents to their policy principals", async () => {
    const h = harness();
    const m = h.addMember("commenter", "Cora");
    const a = h.addAgent("reviewer", "Rex");
    const rm = await h.access.resolveCaller(memberCtx(m));
    expect(rm?.kind).toBe("member");
    expect(rm?.principal).toEqual({ kind: "member", id: m.id, role: "commenter" });
    const ra = await h.access.resolveCaller(agentCtx(a));
    expect(ra?.kind).toBe("agent");
    expect(ra?.principal).toEqual({ kind: "agent", id: a.id, name: "Rex", role: "reviewer" });
    // An agent context without the apiAgent posture still resolves (the brief requires only that a present one match).
    const bare: DocAccessContext = { principalId: a.id, organizationId: INSTALL };
    expect((await h.access.resolveCaller(bare))?.kind).toBe("agent");
  });

  it("fails closed on context shapes the OSS host never stamps", async () => {
    const h = harness();
    const m = h.addMember("owner");
    const a = h.addAgent("collaborator");
    const shapes: DocAccessContext[] = [
      // a member carrying an agent posture
      memberCtx(m, { apiAgent: { token: "dm_agt_ref_x", principalId: m.id, name: "x" } }),
      // an agent carrying a personal-token posture
      agentCtx(a, { apiToken: { id: "t", name: "t", workspaceId: null, capability: "edit" } }),
      // a token bound to a personal agent
      memberCtx(m, {
        apiToken: { id: "t", name: "t", workspaceId: null, capability: "edit", agent: { id: "x", principalId: "x", name: "x" } },
      }),
      // a loopback assistant identity
      memberCtx(m, { localAgent: { sessionId: "s", agentId: "x", principalId: "x", name: "x" } }),
      // another organization
      memberCtx(m, { organizationId: "01OTHERORGOTHERORGOTHERORG" }),
    ];
    for (const ctx of shapes) {
      expect(await h.access.resolveCaller(ctx), JSON.stringify(ctx)).toBeNull();
      expect(await h.access.resolver.resolve(h.ws.id, ctx)).toEqual(unauthorized);
    }
    // A PAT member (apiToken without a bound agent) and a null organization still resolve.
    expect(
      (await h.access.resolveCaller(memberCtx(m, { apiToken: { id: "t", name: "t", workspaceId: null, capability: "edit" } })))
        ?.kind
    ).toBe("member");
    expect((await h.access.resolveCaller(memberCtx(m, { organizationId: null })))?.kind).toBe("member");
  });
});

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

describe("resolve: workspace", () => {
  it("unknown workspace id → not_found", async () => {
    const h = harness();
    const m = h.addMember("owner");
    expect(await h.access.resolver.resolve(ulid(), memberCtx(m))).toEqual({ ok: false, error: { code: "not_found" } });
  });

  it("a file: store → feature_unavailable with the store's message as detail", async () => {
    const h = harness();
    const m = h.addMember("owner");
    const row = h.addWorkspace("On disk", "file:./x");
    expect(await h.access.resolver.resolve(row.id, memberCtx(m))).toEqual({
      ok: false,
      error: { code: "feature_unavailable", detail: 'Store "file:" is not available yet' },
    });
  });

  it("concurrent first resolves share one open", async () => {
    const h = harness();
    const m = h.addMember("owner");
    const results = await Promise.all([1, 2, 3].map(() => h.access.resolver.resolve(h.ws.id, memberCtx(m))));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(h.opens.filter((id) => id === h.ws.id)).toHaveLength(1);
  });

  it("a rejected open is evicted, so a later resolve opens again", async () => {
    const h = harness();
    const m = h.addMember("owner");
    h.failNextOpen.add(h.ws.id);
    await expect(h.access.resolver.resolve(h.ws.id, memberCtx(m))).rejects.toThrow("transient open failure");
    expect((await h.access.resolver.resolve(h.ws.id, memberCtx(m))).ok).toBe(true);
    expect(h.opens.filter((id) => id === h.ws.id)).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Resolve-time gate
// ---------------------------------------------------------------------------

describe("resolve: resolve-time gate", () => {
  it("commenter + save → forbidden capability_too_low", async () => {
    const h = harness();
    const c = h.addMember("commenter");
    expect(await h.access.resolver.resolve(h.ws.id, memberCtx(c, { docOp: "save", docPath: "a.md" }))).toEqual(
      tooLow("comment", "edit")
    );
  });

  it("reader agent + marker_comment (the describe_doc / PUT …/summary path) → forbidden", async () => {
    const h = harness();
    const r = h.addAgent("reader");
    expect(await h.access.resolver.resolve(h.ws.id, agentCtx(r, { docOp: "marker_comment", docPath: "a.md" }))).toEqual(
      tooLow("view", "comment")
    );
  });

  it("owner + memory_entry / memory_decide → forbidden (never served in Phase 2)", async () => {
    const h = harness();
    const o = h.addMember("owner");
    expect(await h.access.resolver.resolve(h.ws.id, memberCtx(o, { docOp: "memory_entry", docPath: "memory/x/a.md" }))).toEqual(
      policyDenied
    );
    expect(await h.access.resolver.resolve(h.ws.id, memberCtx(o, { docOp: "memory_decide", docPath: "memory/x/a.md" }))).toEqual(
      policyDenied
    );
  });

  it("an unknown docOp refuses", async () => {
    const h = harness();
    const o = h.addMember("owner");
    for (const op of ["purge", "toString", "__proto__"]) {
      expect(await h.access.resolver.resolve(h.ws.id, memberCtx(o, { docOp: op as never }))).toEqual(policyDenied);
    }
  });

  it("commenter + approval_answer → ok (the store's addressee check decides)", async () => {
    const h = harness();
    const c = h.addMember("commenter");
    expect((await h.access.resolver.resolve(h.ws.id, memberCtx(c, { docOp: "approval_answer", docPath: "a.md" }))).ok).toBe(true);
  });

  it("reader agent + workspaceExport → forbidden; collaborator agent → ok", async () => {
    const h = harness();
    const r = h.addAgent("reader");
    const col = h.addAgent("collaborator");
    expect(await h.access.resolver.resolve(h.ws.id, agentCtx(r, { workspaceExport: true }))).toEqual(tooLow("view", "edit"));
    expect((await h.access.resolver.resolve(h.ws.id, agentCtx(col, { workspaceExport: true }))).ok).toBe(true);
  });

  it("commenter + deletedList → forbidden; owner → ok", async () => {
    const h = harness();
    const c = h.addMember("commenter");
    const o = h.addMember("owner");
    expect(await h.access.resolver.resolve(h.ws.id, memberCtx(c, { deletedList: true }))).toEqual(tooLow("comment", "edit"));
    expect((await h.access.resolver.resolve(h.ws.id, memberCtx(o, { deletedList: true }))).ok).toBe(true);
  });

  it("every flag present is checked, not only the first", async () => {
    const h = harness();
    const c = h.addMember("commenter");
    // read is allowed, workspaceExport is not.
    expect(await h.access.resolver.resolve(h.ws.id, memberCtx(c, { docOp: "read", docPath: "a.md", workspaceExport: true }))).toEqual(
      tooLow("comment", "edit")
    );
  });

  it("reader + read → ok; reader workspace-grained resolve → ok", async () => {
    const h = harness();
    const r = h.addAgent("reader");
    expect((await h.access.resolver.resolve(h.ws.id, agentCtx(r, { docOp: "read", docPath: "a.md" }))).ok).toBe(true);
    expect((await h.access.resolver.resolve(h.ws.id, agentCtx(r))).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// End to end through resolved stores
// ---------------------------------------------------------------------------

describe("resolve: end to end", () => {
  it("owner saves, commenter reads and comments but may not save, a collaborator agent saves as itself", async () => {
    const h = harness();
    const owner = h.addMember("owner", "Olive");
    const commenter = h.addMember("commenter", "Cora");
    const agent = h.addAgent("collaborator", "Aria");

    const ownerStore = unwrap(
      await h.access.resolver.resolve(h.ws.id, memberCtx(owner, { docOp: "save", docPath: "a.md" })),
      "owner resolve"
    );
    unwrap(await ownerStore.save("a.md", { content: BODY, baseVersionId: "" }, memberPrincipal(owner)), "owner save");

    const cStore = unwrap(await h.access.resolver.resolve(h.ws.id, memberCtx(commenter, { docOp: "read", docPath: "a.md" })), "c read");
    const seen = await readText(cStore, "a.md");
    expect(seen.content).toBe(BODY);

    const cComment = unwrap(
      await h.access.resolver.resolve(h.ws.id, memberCtx(commenter, { docOp: "marker_comment", docPath: "a.md" })),
      "c comment resolve"
    );
    expect((await cComment.addMarker("a.md", comment(seen.versionId), memberPrincipal(commenter))).ok).toBe(true);

    // The store a commenter holds refuses a save even when the resolve named no op.
    const after = await readText(cStore, "a.md");
    expect(
      await cStore.save("a.md", { content: BODY + "x\n", baseVersionId: after.versionId }, memberPrincipal(commenter))
    ).toEqual(tooLow("comment", "edit"));

    const agentStore = unwrap(
      await h.access.resolver.resolve(h.ws.id, agentCtx(agent, { docOp: "save", docPath: "a.md" })),
      "agent resolve"
    );
    const spoof: DocPrincipal = memberPrincipal(owner);
    unwrap(
      await agentStore.save(
        "a.md",
        { content: after.content + "\nAgent line.\n", baseVersionId: after.versionId },
        spoof
      ),
      "agent save"
    );
    const backend = h.backends.get(h.ws.id);
    const head = (await backend!.log({ limit: 1 })).entries[0];
    expect(head?.authorEmail).toBe(`${agent.id}@draftmesh.agent`);
    expect(head?.authorEmail?.endsWith("@draftmesh.agent")).toBe(true);

    // The same inner store serves every resolve: the owner sees the agent's save.
    const ownerAgain = unwrap(await h.access.resolver.resolve(h.ws.id, memberCtx(owner)), "owner again");
    expect((await readText(ownerAgain, "a.md")).content).toContain("Agent line.");
    expect(h.opens.filter((id) => id === h.ws.id)).toHaveLength(1);
  });

  it("onCommit receives the workspace id and the touched paths, with createdPaths on first save", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const store = unwrap(await h.access.resolver.resolve(h.ws.id, memberCtx(owner)), "resolve");
    const saved = unwrap(await store.save("a.md", { content: BODY, baseVersionId: "" }, memberPrincipal(owner)), "save");
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]).toEqual({
      ws: h.ws.id,
      commit: { versionId: saved.versionId, paths: ["a.md"], createdPaths: ["a.md"], deletedPaths: [] },
    });
    // Only the four OssCommit fields reach the observer.
    expect(Object.keys(h.commits[0]!.commit).sort()).toEqual(["createdPaths", "deletedPaths", "paths", "versionId"]);

    const v = (await readText(store, "a.md")).versionId;
    unwrap(await store.save("a.md", { content: BODY + "more\n", baseVersionId: v }, memberPrincipal(owner)), "edit");
    expect(h.commits[1]?.commit.paths).toEqual(["a.md"]);
    expect(h.commits[1]?.commit.createdPaths).toEqual([]);
  });

  it("a throwing onCommit does not fail the save", async () => {
    const h = harness({
      onCommit: () => {
        throw new Error("observer exploded");
      },
    });
    const owner = h.addMember("owner");
    const store = unwrap(await h.access.resolver.resolve(h.ws.id, memberCtx(owner)), "resolve");
    const saved = await store.save("a.md", { content: BODY, baseVersionId: "" }, memberPrincipal(owner));
    expect(saved.ok).toBe(true);
    expect((await readText(store, "a.md")).content).toBe(BODY);
  });
});

// ---------------------------------------------------------------------------
// Directory
// ---------------------------------------------------------------------------

describe("directory", () => {
  it("answers one row per workspace, shaped by the caller's role", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const commenter = h.addMember("commenter");
    const reader = h.addAgent("reader");

    const ownerRows = unwrap(await h.access.directory(memberCtx(owner)), "owner dir");
    expect(ownerRows).toHaveLength(1);
    expect(ownerRows[0]).toMatchObject({ ws: h.ws.id, path: "Main", access: "owner", kind: null });
    expect(ownerRows[0]?.writesNotice).toContain(TEMP_LABEL);

    const cRows = unwrap(await h.access.directory(memberCtx(commenter)), "c dir");
    expect(cRows[0]).toMatchObject({ access: "shared", via: "role", workspaceCapability: "comment" });

    const rRows = unwrap(await h.access.directory(agentCtx(reader)), "r dir");
    expect(rRows[0]).toMatchObject({ access: "shared", via: "role", workspaceCapability: "view" });
  });

  it("lists a file: row as unavailable while the others stay available, and every row is complete", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const disk = h.addWorkspace("On disk", "file:./x");
    h.addWorkspace("Second");
    const rows = unwrap(await h.access.directory(memberCtx(owner)), "dir");
    expect(rows.map((r) => r.path)).toEqual(["Main", "On disk", "Second"]);
    for (const row of rows) {
      expect(row.writesNotice.length).toBeGreaterThan(0);
      expect(row.state).toBe("synced");
      expect(row.syncEnabled).toBe(true);
      expect(row.preexistingGitDetected).toBe(false);
      expect(typeof row.availability).toBe("string");
      expect(row.availability, row.path).toBe(row.ws === disk.id ? "unavailable" : "available");
    }
  });

  it("a transient open failure marks the row unavailable without blanking the list, and recovers", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    h.failNextOpen.add(h.ws.id);
    const first = unwrap(await h.access.directory(memberCtx(owner)), "dir 1");
    expect(first[0]?.availability).toBe("unavailable");
    const second = unwrap(await h.access.directory(memberCtx(owner)), "dir 2");
    expect(second[0]?.availability).toBe("available");
  });

  it("unknown or disabled caller → unauthorized", async () => {
    const h = harness();
    expect(await h.access.directory({ principalId: newMemberId(), organizationId: INSTALL })).toEqual(unauthorized);
    expect(await h.access.directory({ principalId: null, organizationId: INSTALL })).toEqual(unauthorized);
    const m = h.addMember("editor");
    h.disableMember(m.id);
    expect(await h.access.directory(memberCtx(m))).toEqual(unauthorized);
  });
});

// ---------------------------------------------------------------------------
// createWorkspace
// ---------------------------------------------------------------------------

describe("createWorkspace", () => {
  it("owner creates a workspace on the default store, source created", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const row = unwrap(await h.access.createWorkspace(memberCtx(owner), { name: "  Plans  " }), "create");
    expect(row).toMatchObject({ path: "Plans", access: "owner", availability: "available", kind: null });
    const stored = await h.meta.workspaces.get(row.ws);
    expect(stored).toMatchObject({ name: "Plans", store: "temp:", source: "created", createdBy: owner.id });
    // The new workspace is resolvable at once.
    expect((await h.access.resolver.resolve(row.ws, memberCtx(owner))).ok).toBe(true);
  });

  it("a duplicate name (case-insensitive) → already_exists", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    expect(await h.access.createWorkspace(memberCtx(owner), { name: "main" })).toEqual({
      ok: false,
      error: { code: "already_exists" },
    });
  });

  it("a blank name → bad_request with a detail", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const result = await h.access.createWorkspace(memberCtx(owner), { name: "  " });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("bad_request");
      expect(typeof result.error.detail).toBe("string");
    }
    const slash = await h.access.createWorkspace(memberCtx(owner), { name: "a/b" });
    expect(slash.ok ? null : slash.error.code).toBe("bad_request");
    const notString = await h.access.createWorkspace(memberCtx(owner), { name: 5 as never });
    expect(notString.ok ? null : notString.error.code).toBe("bad_request");
  });

  it("commenter and reader agent → forbidden; collaborator agent → ok", async () => {
    const h = harness();
    const c = h.addMember("commenter");
    const r = h.addAgent("reader");
    const col = h.addAgent("collaborator");
    expect(await h.access.createWorkspace(memberCtx(c), { name: "C" })).toEqual(tooLow("comment", "edit"));
    expect(await h.access.createWorkspace(agentCtx(r), { name: "R" })).toEqual(tooLow("view", "edit"));
    const made = unwrap(await h.access.createWorkspace(agentCtx(col), { name: "Agent space" }), "agent create");
    expect(made.access).toBe("owner");
    expect((await h.meta.workspaces.get(made.ws))?.createdBy).toBe(col.id);
    expect((await h.meta.workspaces.list()).map((w) => w.name)).toEqual(["Main", "Agent space"]);
  });

  it("an unresolvable caller → unauthorized, and nothing is created", async () => {
    const h = harness();
    expect(await h.access.createWorkspace({ principalId: newMemberId(), organizationId: INSTALL }, { name: "X" })).toEqual(
      unauthorized
    );
    expect(await h.meta.workspaces.list()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// may
// ---------------------------------------------------------------------------

describe("may", () => {
  it("matches the evaluator for every caller and action", async () => {
    const h = harness();
    const policy = roleDefaultEvaluator();
    const callers: Array<{ ctx: DocAccessContext; principal: Parameters<typeof policy.evaluate>[0] }> = [];
    for (const role of ["owner", "editor", "commenter"] as const) {
      const m = h.addMember(role);
      callers.push({ ctx: memberCtx(m), principal: { kind: "member", id: m.id, role } });
    }
    for (const role of ["reader", "reviewer", "collaborator"] as const) {
      const a = h.addAgent(role);
      callers.push({ ctx: agentCtx(a), principal: { kind: "agent", id: a.id, name: a.name, role } });
    }
    const actions: Action[] = [...DOC_ACTIONS, ...FLOOR_ACTIONS];
    for (const { ctx, principal } of callers) {
      for (const action of actions) {
        for (const path of [null, "a.md"]) {
          expect(await h.access.may(ctx, action, path), `${principal.role} ${action} ${path}`).toBe(
            policy.evaluate(principal, action, path)
          );
        }
      }
    }
  });

  it("an unknown or disabled caller → deny", async () => {
    const h = harness();
    expect(await h.access.may({ principalId: newMemberId(), organizationId: INSTALL }, "read", null)).toBe("deny");
    const a = h.addAgent("collaborator");
    h.disableAgent(a.id);
    expect(await h.access.may(agentCtx(a), "read", null)).toBe("deny");
  });
});
