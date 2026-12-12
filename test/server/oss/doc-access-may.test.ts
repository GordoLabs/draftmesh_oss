// Phase 4 doc-access (p4-interfaces §5): the per-workspace evaluator loaded from each workspace's
// `draftmesh.policy.yml`, mayIn / mayReport / people / worksFor, and the acting principals.
//
// Docker-free: a memory version store and an in-test MetaStore fake (the doc-access.test.ts
// harness, copied). human_required refusals are asserted by `ok` / decision only: the wave-2
// decorator owns their wire shape.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { createMemoryVersionStore, type MemoryVersionStore } from "@draftmesh/store-memory";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type { DocAccessContext, DocResult } from "@draftmesh/engine/docs/doc-store";
import { createPolicyEvaluator } from "@draftmesh/engine/policy/evaluate";
import { POLICY_FILE_PATH } from "@draftmesh/engine/policy/policy-file";
import { createWorkspacePolicyCache, type WorkspacePolicyCache } from "@draftmesh/engine/policy/policy-cache";
import { DOC_ACTIONS, type AgentRole, type HumanRole } from "@draftmesh/engine/policy/types";
import type {
  AgentRecord,
  MemberRecord,
  MetaStore,
  NewWorkspace,
  WorkspaceRecord,
} from "@draftmesh/platform/meta/meta-store";
import { agentActingPrincipal, createOssDocAccess } from "@draftmesh/server/docs/doc-access";
import type { OssCommit, OssDocAccess, PolicyStoreOptions } from "@draftmesh/server/docs/doc-access-types";
import * as policyDocStore from "@draftmesh/server/docs/policy-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { memberPrincipal, newAgentId, newMemberId } from "@draftmesh/server/oss/identity";

// Pass-through spy on the decorator, so a test can see the options doc-access hands it.
vi.mock("@draftmesh/server/docs/policy-doc-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("@draftmesh/server/docs/policy-doc-store")>();
  return { ...real, decorateStoreWithPolicy: vi.fn(real.decorateStoreWithPolicy) };
});

const INSTALL = "01INSTALLINSTALLINSTALLINS";
const BODY = "# A\n\nThe quick brown fox jumps over the lazy dog.\n";

const CONTRACTS_APPROVE_HUMAN = `version: 1
rules:
  - paths: ["contracts/**"]
    actions: { approve: human }
`;

// ---------------------------------------------------------------------------
// Harness (copied from doc-access.test.ts, which does not export it). The fake
// MetaStore keeps the real store's observable rules; agents here take a
// `worksFor` / `createdBy` so attribution can name a member.
// ---------------------------------------------------------------------------

interface FakeMeta {
  meta: MetaStore;
  addMember(role: HumanRole, name?: string): MemberRecord;
  addAgent(role: AgentRole, name?: string, owner?: { worksFor?: string | null; createdBy?: string }): AgentRecord;
  addWorkspace(name: string, store?: string): WorkspaceRecord;
  disableMember(id: string): void;
  disableAgent(id: string): void;
  /** Member ids whose `members.get` throws (a failing MetaStore read). */
  throwOnGet: Set<string>;
}

function fakeMeta(): FakeMeta {
  const throwOnGet = new Set<string>();
  const members = new Map<string, MemberRecord>();
  const agents = new Map<string, AgentRecord>();
  const workspaces: WorkspaceRecord[] = [];
  let clock = 1_700_000_000_000;
  const tick = () => (clock += 1);
  const copy = <T extends object>(v: T | undefined): T | null => (v === undefined ? null : { ...v });

  const createWorkspace = (input: NewWorkspace): WorkspaceRecord => {
    const row: WorkspaceRecord = {
      id: ulid(),
      name: input.name.trim(),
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
      get: async (id: string) => {
        if (throwOnGet.has(id)) throw new Error("meta read failed");
        return copy(members.get(id));
      },
      list: async () => [...members.values()].map((m) => ({ ...m })),
    },
    agents: {
      get: async (id: string) => copy(agents.get(id)),
      list: async () => [...agents.values()].map((a) => ({ ...a })),
    },
    workspaces: {
      get: async (id: string) => copy(workspaces.find((w) => w.id === id)),
      list: async () => workspaces.map((w) => ({ ...w })),
      create: async (input: NewWorkspace) => createWorkspace(input),
    },
  } as unknown as MetaStore;

  return {
    meta,
    throwOnGet,
    addMember(role, name = role) {
      const m: MemberRecord = {
        id: newMemberId(),
        email: `${name.toLowerCase()}@example.test`,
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
    addAgent(role, name = `${role}-bot`, owner = {}) {
      const a: AgentRecord = {
        id: newAgentId(),
        name,
        role,
        worksFor: owner.worksFor ?? null,
        createdBy: owner.createdBy ?? "system",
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

interface Harness extends FakeMeta {
  access: OssDocAccess;
  versions: MemoryVersionStore;
  commits: Array<{ ws: string; commit: OssCommit }>;
  ws: WorkspaceRecord;
  backend(ws?: WorkspaceRecord): VersionBackend;
}

function harness(opts: { policyCache?: WorkspacePolicyCache } = {}): Harness {
  const fake = fakeMeta();
  const versions = createMemoryVersionStore();
  const commits: Array<{ ws: string; commit: OssCommit }> = [];
  const access = createOssDocAccess({
    meta: fake.meta,
    installId: INSTALL,
    openBackend: async (row) => {
      if (!row.store.startsWith("temp:")) {
        throw Object.assign(new Error("Store is not available yet"), { code: "store_unavailable" });
      }
      return versions.backendFor("oss", row.id);
    },
    describeStore: () => "temporary memory store",
    defaultStore: "temp:",
    maxDocumentBytes: 1_000_000,
    policy: createPolicyEvaluator(),
    onCommit: (ws, commit) => {
      commits.push({ ws, commit });
    },
    ...(opts.policyCache !== undefined ? { policyCache: opts.policyCache } : {}),
  });
  const ws = fake.addWorkspace("Main");
  return {
    ...fake,
    access,
    versions,
    commits,
    ws,
    backend: (row = ws) => versions.backendFor("oss", row.id),
  };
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

/** Commit a file straight through the backend (no doc store, no policy seam). */
async function commitRaw(backend: VersionBackend, files: Record<string, string>, deletePaths?: string[]): Promise<void> {
  await backend.commit({
    files,
    ...(deletePaths !== undefined ? { deletePaths } : {}),
    message: "test commit",
    author: { name: "Test", email: "test@example.test" },
  });
}

beforeEach(() => {
  resetTipSnapshotCache();
  vi.mocked(policyDocStore.decorateStoreWithPolicy).mockClear();
});

// ---------------------------------------------------------------------------
// agentActingPrincipal
// ---------------------------------------------------------------------------

describe("agentActingPrincipal", () => {
  it("adds actor.onBehalfOf when the member is known, a bare agent actor otherwise", () => {
    const agent = { id: "agent-01abc", name: "Aria" };
    expect(agentActingPrincipal(agent, { id: "m-1", displayName: "Olive" })).toEqual({
      principalId: "agent-01abc",
      displayName: "Aria",
      email: "agent-01abc@draftmesh.agent",
      principalKind: "user",
      actor: { kind: "agent", onBehalfOf: { principalId: "m-1", displayName: "Olive" } },
    });
    expect(agentActingPrincipal(agent, null)).toEqual({
      principalId: "agent-01abc",
      displayName: "Aria",
      email: "agent-01abc@draftmesh.agent",
      principalKind: "user",
      actor: { kind: "agent" },
    });
  });
});

// ---------------------------------------------------------------------------
// mayIn / mayReport
// ---------------------------------------------------------------------------

describe("mayIn / mayReport: no policy file", () => {
  it("a collaborator agent may approve; the owner's report is all allow under policy none", async () => {
    const h = harness();
    const owner = h.addMember("owner", "Olive");
    const agent = h.addAgent("collaborator", "Aria");
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", null)).toBe("allow");
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "contracts/a.md")).toBe("allow");

    const report = unwrap(await h.access.mayReport(memberCtx(owner), h.ws.id, null), "owner report");
    expect(report.policy).toBe("none");
    expect(report.role).toBe("owner");
    expect(report.path).toBeNull();
    for (const action of DOC_ACTIONS) expect(report.actions[action], action).toBe("allow");
    expect(report.rules).toBeUndefined();
  });

  it("unknown caller or workspace: mayIn deny; mayReport unauthorized / not_found", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const ghost: DocAccessContext = { principalId: newMemberId(), organizationId: INSTALL };
    expect(await h.access.mayIn(ghost, h.ws.id, "read", null)).toBe("deny");
    expect(await h.access.mayIn(memberCtx(owner), ulid(), "read", null)).toBe("deny");
    expect(await h.access.mayReport(ghost, h.ws.id, null)).toEqual({ ok: false, error: { code: "unauthorized" } });
    expect(await h.access.mayReport(memberCtx(owner), ulid(), null)).toEqual({ ok: false, error: { code: "not_found" } });
  });

  it("a store that will not open: mayIn deny (never throws); mayReport feature_unavailable", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const disk = h.addWorkspace("On disk", "file:./x");
    expect(await h.access.mayIn(memberCtx(owner), disk.id, "read", null)).toBe("deny");
    const report = await h.access.mayReport(memberCtx(owner), disk.id, null);
    expect(report.ok ? null : report.error.code).toBe("feature_unavailable");
  });
});

describe("mayIn / mayReport: a committed policy file", () => {
  it("contracts/** approve: human binds agents at that path only, and the report names the rule", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const agent = h.addAgent("collaborator", "Aria");
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: CONTRACTS_APPROVE_HUMAN });

    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "contracts/a.md")).toBe("human_required");
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "notes.md")).toBe("allow");
    // Members always get their role.
    expect(await h.access.mayIn(memberCtx(owner), h.ws.id, "approve", "contracts/a.md")).toBe("allow");

    const report = unwrap(await h.access.mayReport(agentCtx(agent), h.ws.id, "contracts/a.md"), "agent report");
    expect(report.policy).toBe("file");
    expect(report.path).toBe("contracts/a.md");
    expect(report.actions.approve).toBe("human_required");
    expect(report.actions.edit).toBe("allow");
    expect(report.rules).toEqual({ approve: 0 });
  });

  it("a marker requirement reaches the workspace evaluator (mayIn forwards marker facts)", async () => {
    const h = harness();
    const agent = h.addAgent("collaborator");
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "answer", "a.md", { type: "question", requires: "human" })).toBe(
      "human_required"
    );
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "answer", "a.md", { type: "question" })).toBe("allow");
  });

  it("the next call after the head moves sees the new file (cache invalidation)", async () => {
    const h = harness();
    const agent = h.addAgent("collaborator");
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "contracts/a.md")).toBe("allow");
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: CONTRACTS_APPROVE_HUMAN });
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "contracts/a.md")).toBe("human_required");
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: CONTRACTS_APPROVE_HUMAN.replace("human", "deny") });
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "contracts/a.md")).toBe("deny");
    await commitRaw(h.backend(), {}, [POLICY_FILE_PATH]);
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "contracts/a.md")).toBe("allow");
  });

  it("each workspace answers from its own file", async () => {
    const h = harness();
    const agent = h.addAgent("collaborator");
    const other = h.addWorkspace("Other");
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: CONTRACTS_APPROVE_HUMAN });
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "contracts/a.md")).toBe("human_required");
    expect(await h.access.mayIn(agentCtx(agent), other.id, "approve", "contracts/a.md")).toBe("allow");
  });

  it("an invalid file fails closed for agents (read stays allowed) and never blocks members", async () => {
    const h = harness();
    const editor = h.addMember("editor");
    const agent = h.addAgent("collaborator");
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: "version: 1\nrules: [\n" });

    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "edit", "a.md")).toBe("human_required");
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "read", "a.md")).toBe("allow");
    expect(await h.access.mayIn(memberCtx(editor), h.ws.id, "edit", "a.md")).toBe("allow");

    const report = unwrap(await h.access.mayReport(agentCtx(agent), h.ws.id, null), "agent report");
    expect(report.policy).toBe("invalid");
    expect(typeof report.policyError).toBe("string");
    expect(report.actions.read).toBe("allow");
    expect(report.actions.edit).toBe("human_required");
    expect(unwrap(await h.access.mayReport(memberCtx(editor), h.ws.id, null), "editor report").actions.edit).toBe("allow");
  });
});

// ---------------------------------------------------------------------------
// resolve: the workspace's own evaluator, gate after the workspace lookup
// ---------------------------------------------------------------------------

describe("resolve: per-workspace policy", () => {
  it("the resolve-time gate uses the workspace's file: an invalid file refuses an agent save, not a member's", async () => {
    const h = harness();
    const editor = h.addMember("editor");
    const agent = h.addAgent("collaborator");
    const save = { docOp: "save" as const, docPath: "a.md" };
    expect((await h.access.resolver.resolve(h.ws.id, agentCtx(agent, save))).ok).toBe(true);
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: "version: 1\nrules: [\n" });
    expect((await h.access.resolver.resolve(h.ws.id, agentCtx(agent, save))).ok).toBe(false);
    expect((await h.access.resolver.resolve(h.ws.id, agentCtx(agent, { docOp: "read", docPath: "a.md" }))).ok).toBe(true);
    expect((await h.access.resolver.resolve(h.ws.id, memberCtx(editor, save))).ok).toBe(true);
  });

  it("a rule-denied read hides the path at resolve time (not_found)", async () => {
    const h = harness();
    const agent = h.addAgent("collaborator", "Aria");
    await commitRaw(h.backend(), {
      [POLICY_FILE_PATH]: 'version: 1\nrules:\n  - agents: ["Aria"]\n    paths: ["secret/**"]\n    actions: { read: deny }\n',
    });
    expect(await h.access.resolver.resolve(h.ws.id, agentCtx(agent, { docOp: "read", docPath: "secret/a.md" }))).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
    expect((await h.access.resolver.resolve(h.ws.id, agentCtx(agent, { docOp: "read", docPath: "open.md" }))).ok).toBe(true);
  });

  it("an unknown workspace answers not_found before any policy refusal", async () => {
    const h = harness();
    const commenter = h.addMember("commenter");
    expect(await h.access.resolver.resolve(ulid(), memberCtx(commenter, { docOp: "save", docPath: "a.md" }))).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
    expect(await h.access.resolver.resolve(ulid(), memberCtx(commenter, { docOp: "memory_entry" }))).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("hands the decorator the workspace evaluator and the acting principal (member and agent)", async () => {
    const h = harness();
    const owner = h.addMember("owner", "Olive");
    const agent = h.addAgent("collaborator", "Aria", { createdBy: owner.id });
    const decorate = vi.mocked(policyDocStore.decorateStoreWithPolicy);

    unwrap(await h.access.resolver.resolve(h.ws.id, memberCtx(owner)), "member resolve");
    const memberOpts = decorate.mock.calls.at(-1)?.[1] as PolicyStoreOptions;
    expect(memberOpts.actingPrincipal).toEqual(memberPrincipal(owner));
    expect(memberOpts.writePrincipal).toBeUndefined();

    unwrap(await h.access.resolver.resolve(h.ws.id, agentCtx(agent)), "agent resolve");
    const agentOpts = decorate.mock.calls.at(-1)?.[1] as PolicyStoreOptions;
    const acting = agentActingPrincipal(agent, owner);
    expect(agentOpts.actingPrincipal).toEqual(acting);
    expect(agentOpts.writePrincipal).toEqual(acting);
    expect(agentOpts.writeStamp).toEqual({ author: "Aria", principalKind: "agent", principalId: agent.id });

    // The evaluator is the workspace's: with a file committed it answers the file's rule.
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: CONTRACTS_APPROVE_HUMAN });
    unwrap(await h.access.resolver.resolve(h.ws.id, agentCtx(agent)), "agent resolve 2");
    const withFile = decorate.mock.calls.at(-1)?.[1] as PolicyStoreOptions;
    expect(
      withFile.policy.evaluate({ kind: "agent", id: agent.id, name: agent.name, role: "collaborator" }, "approve", "contracts/a.md")
    ).toBe("human_required");
  });
});

// ---------------------------------------------------------------------------
// people
// ---------------------------------------------------------------------------

describe("people", () => {
  it("lists active members then active agents, each with may at the path", async () => {
    const h = harness();
    const owner = h.addMember("owner", "Olive");
    const commenter = h.addMember("commenter", "Cora");
    const gone = h.addMember("editor", "Gone");
    h.disableMember(gone.id);
    const col = h.addAgent("collaborator", "Aria");
    const rev = h.addAgent("reviewer", "Rex");
    const off = h.addAgent("collaborator", "Off");
    h.disableAgent(off.id);
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: CONTRACTS_APPROVE_HUMAN });

    const list = unwrap(await h.access.people(memberCtx(owner), h.ws.id, "contracts/a.md"), "people");
    expect(list).toEqual([
      { kind: "user", principalId: owner.id, name: "Olive", role: "owner", may: { decide: "allow", answer: "allow", approve: "allow" } },
      { kind: "user", principalId: commenter.id, name: "Cora", role: "commenter", may: { decide: "deny", answer: "deny", approve: "deny" } },
      { kind: "agent", principalId: col.id, name: "Aria", role: "collaborator", may: { decide: "allow", answer: "allow", approve: "human_required" } },
      { kind: "agent", principalId: rev.id, name: "Rex", role: "reviewer", may: { decide: "deny", answer: "deny", approve: "human_required" } },
    ]);

    const workspaceGrained = unwrap(await h.access.people(agentCtx(col), h.ws.id, null), "people null");
    expect(workspaceGrained.find((p) => p.principalId === col.id)?.may.approve).toBe("allow");
  });

  it("a path-scoped agent: not_found for a path it may not read, ok elsewhere and workspace-grained", async () => {
    const h = harness();
    const scoped = h.addAgent("collaborator", "scoped-bot");
    await commitRaw(h.backend(), {
      [POLICY_FILE_PATH]: [
        "version: 1",
        "rules:",
        '  - agents: ["scoped-bot"]',
        '    paths: ["public/**"]',
        "    actions: { read: allow }",
        '  - agents: ["scoped-bot"]',
        "    actions: { read: deny }",
        "",
      ].join("\n"),
    });
    const notFound = { ok: false, error: { code: "not_found" } };
    expect(await h.access.people(agentCtx(scoped), h.ws.id, "secret/a.md")).toEqual(notFound);
    expect(await h.access.mayReport(agentCtx(scoped), h.ws.id, "secret/a.md")).toEqual(notFound);
    expect((await h.access.people(agentCtx(scoped), h.ws.id, "public/a.md")).ok).toBe(true);
    // Workspace-grained: read at null is denied, but the caller is path-scoped.
    expect((await h.access.people(agentCtx(scoped), h.ws.id, null)).ok).toBe(true);
  });

  it("a caller with no read anywhere (not path-scoped) gets not_found workspace-grained", async () => {
    const h = harness();
    const blind = h.addAgent("collaborator", "blind-bot");
    await commitRaw(h.backend(), {
      [POLICY_FILE_PATH]: 'version: 1\nrules:\n  - agents: ["blind-bot"]\n    actions: { read: deny }\n',
    });
    expect(await h.access.people(agentCtx(blind), h.ws.id, null)).toEqual({ ok: false, error: { code: "not_found" } });
    expect(await h.access.mayReport(agentCtx(blind), h.ws.id, null)).toEqual({ ok: false, error: { code: "not_found" } });
  });

  it("unauthorized and unknown workspace", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    expect(await h.access.people({ principalId: null, organizationId: INSTALL }, h.ws.id, null)).toEqual({
      ok: false,
      error: { code: "unauthorized" },
    });
    expect(await h.access.people(memberCtx(owner), ulid(), null)).toEqual({ ok: false, error: { code: "not_found" } });
  });
});

// ---------------------------------------------------------------------------
// worksFor
// ---------------------------------------------------------------------------

describe("worksFor", () => {
  it("an agent works for worksFor ?? createdBy; members and strangers get null", async () => {
    const h = harness();
    const owner = h.addMember("owner", "Olive");
    const editor = h.addMember("editor", "Eddie");
    const byOwner = h.addAgent("collaborator", "Aria", { createdBy: owner.id });
    const forEditor = h.addAgent("collaborator", "Bea", { worksFor: editor.id, createdBy: owner.id });
    const system = h.addAgent("collaborator", "Sys");

    expect(await h.access.worksFor(agentCtx(byOwner))).toEqual({ principalId: owner.id, displayName: "Olive" });
    expect(await h.access.worksFor(agentCtx(forEditor))).toEqual({ principalId: editor.id, displayName: "Eddie" });
    expect(await h.access.worksFor(agentCtx(system))).toBeNull();
    expect(await h.access.worksFor(memberCtx(owner))).toBeNull();
    expect(await h.access.worksFor({ principalId: newMemberId(), organizationId: INSTALL })).toBeNull();

    // A disabled member still counts: attribution only.
    h.disableMember(editor.id);
    expect(await h.access.worksFor(agentCtx(forEditor))).toEqual({ principalId: editor.id, displayName: "Eddie" });
  });
});

// ---------------------------------------------------------------------------
// Attribution through a resolved store
// ---------------------------------------------------------------------------

describe("resolve: attribution", () => {
  it("an agent's save shows in history on behalf of the member it works for", async () => {
    const h = harness();
    const owner = h.addMember("owner", "Olive");
    const agent = h.addAgent("collaborator", "Aria", { createdBy: owner.id });
    const store = unwrap(await h.access.resolver.resolve(h.ws.id, agentCtx(agent, { docOp: "save", docPath: "a.md" })), "resolve");
    unwrap(await store.save("a.md", { content: BODY, baseVersionId: "" }, memberPrincipal(owner)), "agent save");
    const page = unwrap(await store.history("a.md", { pageSize: 10, cursor: null }), "history");
    const item = page.items[0];
    expect(item?.principalKind).toBe("agent");
    expect(item?.onBehalfOf).toEqual({ name: "Olive", principalId: owner.id });
  });
});

// ---------------------------------------------------------------------------
// Failure paths and close
// ---------------------------------------------------------------------------

describe("worksFor lookups that fail", () => {
  it("a throwing member lookup is null attribution: worksFor null, resolve still serves a bare agent actor", async () => {
    const h = harness();
    const owner = h.addMember("owner", "Olive");
    const agent = h.addAgent("collaborator", "Aria", { createdBy: owner.id });
    h.throwOnGet.add(owner.id);
    expect(await h.access.worksFor(agentCtx(agent))).toBeNull();
    unwrap(await h.access.resolver.resolve(h.ws.id, agentCtx(agent)), "agent resolve");
    const opts = vi.mocked(policyDocStore.decorateStoreWithPolicy).mock.calls.at(-1)?.[1] as PolicyStoreOptions;
    expect(opts.writePrincipal?.actor).toEqual({ kind: "agent" });
    expect(opts.actingPrincipal?.actor).toEqual({ kind: "agent" });
  });
});

describe("close", () => {
  it("forgets every workspace it loaded from an injected policy cache", async () => {
    const real = createWorkspacePolicyCache();
    const cache: WorkspacePolicyCache = { load: vi.fn(real.load), forget: vi.fn(real.forget) };
    const h = harness({ policyCache: cache });
    const owner = h.addMember("owner");
    const other = h.addWorkspace("Other");
    unwrap(await h.access.resolver.resolve(h.ws.id, memberCtx(owner)), "resolve");
    expect(await h.access.mayIn(memberCtx(owner), other.id, "read", null)).toBe("allow");
    expect(cache.load).toHaveBeenCalled();
    expect(cache.forget).not.toHaveBeenCalled();
    await h.access.close();
    expect(vi.mocked(cache.forget).mock.calls.map((c) => c[0]).sort()).toEqual([h.ws.id, other.id].sort());
  });
});
