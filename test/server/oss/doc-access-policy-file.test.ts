// Phase 4 doc-access: the policy-file seam (p4-interfaces §8.3) — read and the owner-only,
// compare-and-set write of `draftmesh.policy.yml`.
//
// Docker-free: a memory version store and an in-test MetaStore fake (the doc-access.test.ts
// harness, copied).

import { beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { createMemoryVersionStore, type MemoryVersionStore } from "@draftmesh/store-memory";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { readFileAt } from "@draftmesh/engine/version/read-file";
import type { DocAccessContext, DocResult } from "@draftmesh/engine/docs/doc-store";
import { createPolicyEvaluator } from "@draftmesh/engine/policy/evaluate";
import { POLICY_FILE_MAX_BYTES, POLICY_FILE_PATH } from "@draftmesh/engine/policy/policy-file";
import type { AgentRole, HumanRole } from "@draftmesh/engine/policy/types";
import type {
  AgentRecord,
  MemberRecord,
  MetaStore,
  NewWorkspace,
  WorkspaceRecord,
} from "@draftmesh/platform/meta/meta-store";
import { createOssDocAccess } from "@draftmesh/server/docs/doc-access";
import {
  POLICY_FILE_OWNER_ONLY,
  type OssCommit,
  type OssDocAccess,
} from "@draftmesh/server/docs/doc-access-types";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { newAgentId, newMemberId } from "@draftmesh/server/oss/identity";

const INSTALL = "01INSTALLINSTALLINSTALLINS";

const VALID = `version: 1
rules:
  - paths: ["contracts/**"]
    actions: { approve: human, decide: human }
`;

const sha256 = (text: string): string => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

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
}

function fakeMeta(): FakeMeta {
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
      get: async (id: string) => copy(members.get(id)),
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

function harness(): Harness {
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
});

const ownerOnly = { ok: false, error: { code: "forbidden", detail: POLICY_FILE_OWNER_ONLY } };

function errorOf<T>(result: DocResult<T>): { code: string; detail?: string } | null {
  return result.ok ? null : (result.error as { code: string; detail?: string });
}

describe("policyFile.read", () => {
  it("no file → state none, null content and hash", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const view = unwrap(await h.access.policyFile.read(memberCtx(owner), h.ws.id), "read");
    expect(view).toEqual({ path: POLICY_FILE_PATH, state: "none", content: null, contentHash: null, versionId: null });
  });

  it("an agent may read the file; a path read adds forPath requirements", async () => {
    const h = harness();
    const agent = h.addAgent("reader");
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: VALID });
    const head = await h.backend().head();

    const view = unwrap(await h.access.policyFile.read(agentCtx(agent), h.ws.id), "agent read");
    expect(view.state).toBe("file");
    expect(view.content).toBe(VALID);
    expect(view.contentHash).toBe(sha256(VALID));
    expect(view.versionId).toBe(head);
    expect(view.policy?.rules).toHaveLength(1);
    expect(view.forPath).toBeUndefined();

    const scoped = unwrap(await h.access.policyFile.read(agentCtx(agent), h.ws.id, { path: "contracts/a.md" }), "path read");
    expect(scoped.forPath).toEqual({ path: "contracts/a.md", requirements: [{ ruleIndex: 0, actions: ["decide", "approve"] }] });
    const elsewhere = unwrap(await h.access.policyFile.read(agentCtx(agent), h.ws.id, { path: "notes.md" }), "notes read");
    expect(elsewhere.forPath).toEqual({ path: "notes.md", requirements: [] });
  });

  it("an invalid file reads back with its content, state invalid and the parse error", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const broken = "version: 1\nrules: [\n";
    await commitRaw(h.backend(), { [POLICY_FILE_PATH]: broken });
    const view = unwrap(await h.access.policyFile.read(memberCtx(owner), h.ws.id, { path: "a.md" }), "read");
    expect(view.state).toBe("invalid");
    expect(view.content).toBe(broken);
    expect(view.contentHash).toBe(sha256(broken));
    expect(typeof view.error).toBe("string");
    expect(view.policy).toBeUndefined();
    expect(view.forPath).toBeUndefined();
  });

  it("unauthorized, unknown workspace, and a path the caller may not read → not_found", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const agent = h.addAgent("collaborator", "Aria");
    await commitRaw(h.backend(), {
      [POLICY_FILE_PATH]: 'version: 1\nrules:\n  - agents: ["Aria"]\n    paths: ["secret/**"]\n    actions: { read: deny }\n',
    });
    expect(await h.access.policyFile.read({ principalId: null, organizationId: INSTALL }, h.ws.id)).toEqual({
      ok: false,
      error: { code: "unauthorized" },
    });
    expect(await h.access.policyFile.read(memberCtx(owner), ulid())).toEqual({ ok: false, error: { code: "not_found" } });
    expect(await h.access.policyFile.read(agentCtx(agent), h.ws.id, { path: "secret/a.md" })).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
    expect((await h.access.policyFile.read(agentCtx(agent), h.ws.id)).ok).toBe(true);
    // A malformed path is never a lookup.
    for (const path of ["", 5]) {
      expect(await h.access.policyFile.read(memberCtx(owner), h.ws.id, { path } as never)).toEqual({
        ok: false,
        error: { code: "not_found" },
      });
    }
  });

  it("a path-scoped agent must name a path it may read; the whole file needs read workspace-wide", async () => {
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
    expect(await h.access.policyFile.read(agentCtx(scoped), h.ws.id)).toEqual({ ok: false, error: { code: "not_found" } });
    expect(await h.access.policyFile.read(agentCtx(scoped), h.ws.id, { path: "secret/a.md" })).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
    const view = unwrap(await h.access.policyFile.read(agentCtx(scoped), h.ws.id, { path: "public/a.md" }), "public read");
    expect(view.state).toBe("file");
    expect(view.forPath?.path).toBe("public/a.md");
  });
});

describe("policyFile.write", () => {
  it("an owner writes a valid file with base null; a second write with the returned hash succeeds", async () => {
    const h = harness();
    const owner = h.addMember("owner", "Olive");
    const first = unwrap(
      await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: VALID, baseContentHash: null }),
      "first write"
    );
    expect(first.state).toBe("file");
    expect(first.content).toBe(VALID);
    expect(first.contentHash).toBe(sha256(VALID));
    expect(first.versionId).toBe(await h.backend().head());

    const next = VALID.replace("decide: human", "decide: deny");
    const second = unwrap(
      await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: next, baseContentHash: first.contentHash }),
      "second write"
    );
    expect(second.content).toBe(next);
    expect(second.contentHash).toBe(sha256(next));

    // Committed as the owner, under the file's own message.
    const entry = (await h.backend().log({ limit: 1 })).entries[0];
    expect(entry?.authorName).toBe("Olive");
    expect(entry?.authorEmail).toBe("olive@example.test");
  });

  it("a write takes effect on the next decision (the cache is forgotten)", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const agent = h.addAgent("collaborator");
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "contracts/a.md")).toBe("allow");
    unwrap(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: VALID, baseContentHash: null }), "write");
    expect(await h.access.mayIn(agentCtx(agent), h.ws.id, "approve", "contracts/a.md")).toBe("human_required");
  });

  it("a stale base → precondition_failed, and nothing is committed", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    unwrap(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: VALID, baseContentHash: null }), "write");
    const head = await h.backend().head();
    // Base null while the file exists.
    expect(errorOf(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: VALID + "# x\n", baseContentHash: null }))?.code).toBe(
      "precondition_failed"
    );
    // A hash of other content.
    expect(
      errorOf(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: VALID + "# x\n", baseContentHash: sha256("other") }))?.code
    ).toBe("precondition_failed");
    expect(await h.backend().head()).toBe(head);
  });

  it("blank content removes the file; reading then gives none", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const written = unwrap(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: VALID, baseContentHash: null }), "write");
    const removed = unwrap(
      await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: "  \n\t", baseContentHash: written.contentHash }),
      "remove"
    );
    expect(removed.state).toBe("none");
    expect(removed.content).toBeNull();
    const head = await h.backend().head();
    expect(head).not.toBeNull();
    expect(await readFileAt(h.backend(), head!, POLICY_FILE_PATH)).toBeNull();
    expect(unwrap(await h.access.policyFile.read(memberCtx(owner), h.ws.id), "read").state).toBe("none");
  });

  it("a file that is not valid UTF-8 reads back with its bytes' hash, so the owner can overwrite or delete it", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const bytes = Buffer.from([0x76, 0x65, 0x72, 0x3a, 0x20, 0xe9, 0x0a]);
    const bytesHash = createHash("sha256").update(bytes).digest("hex");
    const commitBytes = () =>
      h.backend().commit({
        files: { [POLICY_FILE_PATH]: new Uint8Array(bytes) },
        message: "latin-1 policy",
        author: { name: "Test", email: "test@example.test" },
      });
    await commitBytes();
    const view = unwrap(await h.access.policyFile.read(memberCtx(owner), h.ws.id), "read");
    expect(view).toMatchObject({ state: "invalid", content: null, contentHash: bytesHash });

    const fixed = unwrap(
      await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: VALID, baseContentHash: view.contentHash }),
      "overwrite"
    );
    expect(fixed).toMatchObject({ state: "file", content: VALID, contentHash: sha256(VALID) });

    // And delete: put the bytes back, then remove with their hash.
    await commitBytes();
    const again = unwrap(await h.access.policyFile.read(memberCtx(owner), h.ws.id), "reread");
    expect(again.contentHash).toBe(bytesHash);
    const removed = unwrap(
      await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: "", baseContentHash: again.contentHash }),
      "remove"
    );
    expect(removed.state).toBe("none");
  });

  it("blank content when the file is absent is a no-op (no commit)", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    await commitRaw(h.backend(), { "a.md": "# A\n" });
    const head = await h.backend().head();
    const view = unwrap(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: "", baseContentHash: null }), "noop");
    expect(view).toEqual({ path: POLICY_FILE_PATH, state: "none", content: null, contentHash: null, versionId: head });
    expect(await h.backend().head()).toBe(head);
    // On an empty workspace too.
    const empty = h.addWorkspace("Empty");
    expect(unwrap(await h.access.policyFile.write(memberCtx(owner), empty.id, { content: "\n", baseContentHash: null }), "noop 2").state).toBe(
      "none"
    );
    expect(await h.backend(empty).head()).toBeNull();
  });

  it("invalid YAML or shape → bad_request policy_invalid; nothing committed", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    for (const content of ["version: 1\nrules: [\n", "version: 2\nrules: []\n", "version: 1\nrules:\n  - actions: { manage_policy: allow }\n"]) {
      const err = errorOf(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content, baseContentHash: null }));
      expect(err?.code, content).toBe("bad_request");
      expect(err?.detail?.startsWith("policy_invalid: "), content).toBe(true);
    }
    expect(await h.backend().head()).toBeNull();
  });

  it("oversized content → bad_request policy file too large", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const content = VALID + "#" + "x".repeat(POLICY_FILE_MAX_BYTES) + "\n";
    expect(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content, baseContentHash: null })).toEqual({
      ok: false,
      error: { code: "bad_request", detail: "policy file too large" },
    });
  });

  it("agents and non-owner members are refused with the owner-only detail", async () => {
    const h = harness();
    const editor = h.addMember("editor");
    const commenter = h.addMember("commenter");
    const agent = h.addAgent("collaborator");
    for (const ctx of [agentCtx(agent), memberCtx(editor), memberCtx(commenter)]) {
      expect(await h.access.policyFile.write(ctx, h.ws.id, { content: VALID, baseContentHash: null })).toEqual(ownerOnly);
    }
    expect(await h.backend().head()).toBeNull();
  });

  it("a policy file granting rules never lets an agent through the owner-only gate", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const agent = h.addAgent("collaborator", "Aria");
    unwrap(
      await h.access.policyFile.write(memberCtx(owner), h.ws.id, {
        content: 'version: 1\nrules:\n  - agents: ["Aria"]\n    actions: { edit: allow, delete: allow }\n',
        baseContentHash: null,
      }),
      "owner write"
    );
    expect(await h.access.policyFile.write(agentCtx(agent), h.ws.id, { content: "", baseContentHash: null })).toEqual(ownerOnly);
  });

  it("unauthorized and unknown workspace", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    expect(await h.access.policyFile.write({ principalId: newMemberId(), organizationId: INSTALL }, h.ws.id, { content: VALID, baseContentHash: null })).toEqual({
      ok: false,
      error: { code: "unauthorized" },
    });
    expect(await h.access.policyFile.write(memberCtx(owner), ulid(), { content: VALID, baseContentHash: null })).toEqual({
      ok: false,
      error: { code: "not_found" },
    });
  });

  it("a malformed input → bad_request", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    const bad: unknown[] = [
      5,
      null,
      "content",
      [],
      {},
      { content: 5, baseContentHash: null },
      { content: VALID },
      { content: VALID, baseContentHash: "xyz" },
      { content: VALID, baseContentHash: sha256("a").toUpperCase() },
      { content: VALID, baseContentHash: 7 },
    ];
    for (const input of bad) {
      const err = errorOf(await h.access.policyFile.write(memberCtx(owner), h.ws.id, input as never));
      expect(err?.code, JSON.stringify(input)).toBe("bad_request");
    }
    expect(await h.backend().head()).toBeNull();
  });

  it("a policy write never calls onCommit", async () => {
    const h = harness();
    const owner = h.addMember("owner");
    unwrap(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: VALID, baseContentHash: null }), "write");
    const hash = sha256(VALID);
    unwrap(await h.access.policyFile.write(memberCtx(owner), h.ws.id, { content: "", baseContentHash: hash }), "remove");
    expect(h.commits).toEqual([]);
  });
});
