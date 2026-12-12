// Phase 4 (p4-interfaces §9): the policy decorator enforces a marker's
// `requires` (the one-request human requirement) and the workspace / folder
// rules, and answers `human_required` with the facts of who may act. Over a
// real BackendDocStore on the memory version store and the real evaluator.

import { beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import { normalizeRequirement, type Annotation } from "@draftmesh/contracts";
import type { DocPrincipal, DocResult, DocStore, TextReadResult } from "@draftmesh/engine/docs/doc-store";
import { createPolicyEvaluator } from "@draftmesh/engine/policy/evaluate";
import { createInvalidPolicyEvaluator } from "@draftmesh/engine/policy/policy-cache";
import {
  normalizeMarkerRequirement,
  type AgentRole,
  type HumanRole,
  type PolicyEvaluator,
} from "@draftmesh/engine/policy/types";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { decorateStoreWithPolicy } from "@draftmesh/server/docs/policy-doc-store";
import { agentActingPrincipal } from "@draftmesh/server/docs/doc-access";

const OWNER = "01OWNEROWNEROWNEROWNEROWNE";
const EDITOR = "01EDITOREDITOREDITOREDITOR";
const COMMENTER = "01COMMENTERCOMMENTERCOMMEN";
const BOT = "agent-01aaaaaaaaaaaaaaaaaaaaaaaa";
const REVIEWER_BOT = "agent-01bbbbbbbbbbbbbbbbbbbbbbbb";

const DOC = "spec.md";
const BODY = "# Spec\n\nThe quick brown fox jumps over the lazy dog.\n\nA second paragraph.\n";

const dp = (principalId: string, displayName: string): DocPrincipal => ({
  principalId,
  displayName,
  email: null,
  principalKind: "user",
});
const OWNER_DP = dp(OWNER, "Olive");
const OWNER_REC = { id: OWNER, displayName: "Olive" };

beforeEach(() => {
  resetTipSnapshotCache();
});

function newInner(): DocStore {
  return createBackendDocStore({
    backend: createMemoryVersionStore().backendFor("t", ulid()),
    maxDocumentBytes: 1_000_000,
    workspaceId: ulid(),
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "T", email: "t@draftmesh.local" },
  });
}

function asMember(inner: DocStore, role: HumanRole, id: string, policy: PolicyEvaluator = createPolicyEvaluator()): DocStore {
  return decorateStoreWithPolicy(inner, {
    caller: { kind: "member", id, role },
    callerIds: [id],
    policy,
    actingPrincipal: dp(id, role),
  });
}

function asAgent(
  inner: DocStore,
  opts: { id?: string; name?: string; role?: AgentRole; policy?: PolicyEvaluator } = {}
): DocStore {
  const id = opts.id ?? BOT;
  const name = opts.name ?? "agent-01bot";
  const acting = agentActingPrincipal({ id, name }, OWNER_REC);
  return decorateStoreWithPolicy(inner, {
    caller: { kind: "agent", id, name, role: opts.role ?? "collaborator" },
    callerIds: [id],
    policy: opts.policy ?? createPolicyEvaluator(),
    writePrincipal: acting,
    actingPrincipal: acting,
    writeStamp: { author: name, principalKind: "agent", principalId: id },
  });
}

function unwrap<T>(result: DocResult<T>, what: string): T {
  if (!result.ok) throw new Error(`${what} failed: ${JSON.stringify(result.error)}`);
  return result.value;
}

async function readText(store: DocStore, path = DOC): Promise<TextReadResult> {
  const value = unwrap(await store.read(path), `read ${path}`);
  if (value.encoding !== "text") throw new Error("expected text");
  return value;
}
const base = async (store: DocStore, path = DOC) => (await readText(store, path)).versionId;
const byId = async (store: DocStore, id: string, path = DOC): Promise<Annotation> => {
  const m = (await readText(store, path)).markers.find((x) => x.id === id);
  if (m === undefined) throw new Error(`no marker ${id}`);
  return m;
};

interface Fixture {
  inner: DocStore;
  owner: DocStore;
  editor: DocStore;
  commenter: DocStore;
  bot: DocStore;
  reviewerBot: DocStore;
  R: string;
  Q: string;
  /** The version before R and Q existed. */
  before: string;
}

/** The doc with R (approval_request → owner, requires human) and Q (question → editor, requires addressee). */
async function fixture(path = DOC): Promise<Fixture> {
  const inner = newInner();
  const owner = asMember(inner, "owner", OWNER);
  unwrap(await owner.save(path, { content: BODY, baseVersionId: "" }, OWNER_DP), "seed");
  const before = await base(owner, path);
  const r = unwrap(
    await owner.addMarker(
      path,
      {
        baseVersionId: before,
        type: "approval_request",
        anchor: { quote: "", spliceByteOffset: 0 },
        payload: {} as never,
        assignedTo: { name: "Olive", principalId: OWNER },
        requires: "human",
      },
      OWNER_DP
    ),
    "add R"
  );
  const q = unwrap(
    await owner.addMarker(
      path,
      {
        baseVersionId: await base(owner, path),
        type: "question",
        anchor: { quote: "quick brown fox", spliceByteOffset: 0 },
        payload: { prompt: "Ship it?" } as never,
        assignedTo: { name: "Eddie", principalId: EDITOR },
        requires: "addressee",
      },
      OWNER_DP
    ),
    "add Q"
  );
  return {
    inner,
    owner,
    editor: asMember(inner, "editor", EDITOR),
    commenter: asMember(inner, "commenter", COMMENTER),
    bot: asAgent(inner),
    reviewerBot: asAgent(inner, { id: REVIEWER_BOT, name: "rev-bot", role: "reviewer" }),
    R: r.marker.id,
    Q: q.marker.id,
    before,
  };
}

const approve = async (store: DocStore, who: DocPrincipal, path = DOC) =>
  store.recordApproval(path, { decision: "approved", baseVersionId: await base(store, path) }, who);
const patch = async (store: DocStore, id: string, body: Record<string, unknown>, who: DocPrincipal) =>
  store.patchMarker(DOC, id, { baseVersionId: await base(store), ...body } as never, who);

const BOT_DP = dp(BOT, "agent-01bot");

describe("fixture", () => {
  it("stores R and Q with their requirements", async () => {
    const f = await fixture();
    expect(await byId(f.owner, f.R)).toMatchObject({ type: "approval_request", requires: "human", status: "open" });
    expect(await byId(f.owner, f.Q)).toMatchObject({ type: "question", requires: "addressee", status: "open" });
  });
});

describe("1. sign-off request requirement vs an agent's approval", () => {
  it("refuses the agent while R holds, then admits it once the owner lifts R", async () => {
    const f = await fixture();
    const refused = await approve(f.bot, BOT_DP);
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.error.code).toBe("human_required");
    expect(refused.error.humanRequired).toMatchObject({ source: "request", action: "approve", markerId: f.R, requires: "human" });
    expect(refused.error.humanRequired?.roles).toContain("owner");
    expect(String(refused.error.detail)).toMatch(/^A person must approve this/);

    unwrap(await patch(f.owner, f.R, { requires: null }, OWNER_DP), "owner lifts R");
    const ok = await approve(f.bot, BOT_DP);
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it("an agent addressed by a held request is refused through the addressee door too", async () => {
    const f = await fixture();
    // A reviewer agent may not approve by role; a request addressed to it would admit it (door).
    const content = (await readText(f.owner)).content.replace(
      `"assignedTo":{"name":"Olive","principalId":"${OWNER}"}`,
      `"assignedTo":{"name":"rev-bot","principalId":"${REVIEWER_BOT}"}`
    );
    unwrap(await f.owner.save(DOC, { content, baseVersionId: await base(f.owner) }, OWNER_DP), "readdress R");
    expect((await byId(f.owner, f.R)).assignedTo?.principalId).toBe(REVIEWER_BOT);
    const refused = await approve(f.reviewerBot, dp(REVIEWER_BOT, "rev-bot"));
    expect(refused).toMatchObject({ ok: false, error: { code: "human_required", humanRequired: { markerId: f.R } } });
  });

  it("members are never refused by a human requirement", async () => {
    const f = await fixture();
    expect((await approve(f.editor, dp(EDITOR, "Eddie"))).ok).toBe(true);
  });
});

describe("2. an agent and Q (requires addressee)", () => {
  it("refuses close, lift and reassign; a reply passes", async () => {
    const f = await fixture();
    const closed = await patch(f.bot, f.Q, { status: "resolved" }, BOT_DP);
    expect(closed).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { source: "request", action: "answer", markerId: f.Q, requires: "addressee", addressee: { name: "Eddie", principalId: EDITOR } } },
    });
    expect(String((closed as { error: { detail: string } }).error.detail)).toMatch(/^Only "Eddie" can answer this/);

    const replied = await patch(f.bot, f.Q, { addReply: { text: "I think yes, because the tests pass." } }, BOT_DP);
    expect(replied.ok, JSON.stringify(replied)).toBe(true);

    expect(await patch(f.bot, f.Q, { requires: null }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { action: "lift_requirement", markerId: f.Q, roles: ["owner", "editor"] } },
    });
    expect(
      await patch(f.bot, f.Q, { assignedTo: { name: "Cora", principalId: COMMENTER } }, BOT_DP)
    ).toMatchObject({ ok: false, error: { code: "human_required", humanRequired: { action: "answer" } } });
    const q = await byId(f.owner, f.Q);
    expect(q).toMatchObject({ status: "open", requires: "addressee", assignedTo: { principalId: EDITOR } });
  });
});

describe("3. the agent-as-addressee hole", () => {
  it("an agent addressed by a requires:human request still cannot close it", async () => {
    const f = await fixture();
    // The engine refuses this shape on add, so it is written as raw bytes by the owner.
    const content = (await readText(f.owner)).content.replace(
      `"assignedTo":{"name":"Olive","principalId":"${OWNER}"}`,
      `"assignedTo":{"name":"agent-01bot","principalId":"${BOT}"}`
    );
    unwrap(await f.owner.save(DOC, { content, baseVersionId: await base(f.owner) }, OWNER_DP), "readdress R");
    expect(await byId(f.owner, f.R)).toMatchObject({ requires: "human", assignedTo: { principalId: BOT } });
    expect(await patch(f.bot, f.R, { status: "resolved" }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { markerId: f.R, action: "answer" } },
    });
    expect(await approve(f.bot, BOT_DP)).toMatchObject({ ok: false, error: { code: "human_required" } });
  });
});

describe("4. members", () => {
  it("the commenter may not close Q (not its addressee)", async () => {
    const f = await fixture();
    expect(await patch(f.commenter, f.Q, { status: "resolved" }, dp(COMMENTER, "Cora"))).toEqual({
      ok: false,
      error: { code: "forbidden", reason: "not_addressee", detail: 'Only "Eddie" can close this request.' },
    });
  });

  it("an editor who is not Q's addressee or creator may not close it either", async () => {
    const f = await fixture();
    const other = asMember(f.inner, "editor", "01OTHEREDITOROTHEREDITOROT");
    expect(await patch(other, f.Q, { status: "resolved" }, dp("01OTHEREDITOROTHEREDITOROT", "O"))).toMatchObject({
      ok: false,
      error: { code: "forbidden", reason: "not_addressee" },
    });
  });

  it("the editor (addressee) and the owner (creator) may close Q", async () => {
    const f = await fixture();
    expect((await patch(f.editor, f.Q, { status: "resolved" }, dp(EDITOR, "Eddie"))).ok).toBe(true);
    const g = await fixture();
    expect((await patch(g.owner, g.Q, { status: "resolved" }, OWNER_DP)).ok).toBe(true);
  });

  it("the commenter may not lower R; the editor may", async () => {
    const f = await fixture();
    expect(await patch(f.commenter, f.R, { requires: null }, dp(COMMENTER, "Cora"))).toEqual({
      ok: false,
      error: { code: "forbidden", reason: "capability_too_low", capability: "comment", required: "edit" },
    });
    const lowered = await patch(f.editor, f.R, { requires: null }, dp(EDITOR, "Eddie"));
    expect(lowered.ok, JSON.stringify(lowered)).toBe(true);
    expect((await byId(f.owner, f.R)).requires).toBeUndefined();
  });

  it("a member's lower-and-close is judged against the NEW requirement", async () => {
    const f = await fixture();
    // A second editor is neither Q's addressee nor its creator: under the OLD requirement
    // (addressee) the close is not theirs; they may lower it to human first (edit), and the
    // close is then judged against "human", which never narrows members.
    const other = asMember(f.inner, "editor", "01OTHEREDITOROTHEREDITOROT");
    const done = await patch(other, f.Q, { requires: "human", status: "resolved" }, dp("01OTHEREDITOROTHEREDITOROT", "O"));
    expect(done.ok, JSON.stringify(done)).toBe(true);
  });

  it("the creator may lower its own request without edit", async () => {
    const f = await fixture();
    const added = unwrap(
      await f.commenter.addMarker(
        DOC,
        {
          baseVersionId: await base(f.owner),
          type: "question",
          anchor: { quote: "second paragraph", spliceByteOffset: 0 },
          payload: { prompt: "Mine?" } as never,
          requires: "human",
        },
        dp(COMMENTER, "Cora")
      ),
      "commenter asks"
    );
    const lowered = await patch(f.commenter, added.marker.id, { requires: null }, dp(COMMENTER, "Cora"));
    expect(lowered.ok, JSON.stringify(lowered)).toBe(true);
  });
});

describe("5. raising", () => {
  it("an agent may raise a requirement but not lower it back", async () => {
    const f = await fixture();
    const added = unwrap(
      await f.owner.addMarker(
        DOC,
        {
          baseVersionId: await base(f.owner),
          type: "question",
          anchor: { quote: "second paragraph", spliceByteOffset: 0 },
          payload: { prompt: "Keep this?" } as never,
        },
        OWNER_DP
      ),
      "add open question"
    );
    const raised = await patch(f.bot, added.marker.id, { requires: "human" }, BOT_DP);
    expect(raised.ok, JSON.stringify(raised)).toBe(true);
    expect((await byId(f.owner, added.marker.id)).requires).toBe("human");
    expect(await patch(f.bot, added.marker.id, { requires: null }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { action: "lift_requirement" } },
    });
  });

  it("a stored junk requirement fails closed (reads as human)", async () => {
    const f = await fixture();
    const content = (await readText(f.owner)).content.replace(`"requires":"human"`, `"requires":"Humann"`);
    unwrap(await f.owner.save(DOC, { content, baseVersionId: await base(f.owner) }, OWNER_DP), "junk R");
    expect(await approve(f.bot, BOT_DP)).toMatchObject({ ok: false, error: { code: "human_required" } });
  });

  it("a resolved request holds nothing; reopening it holds again", async () => {
    const f = await fixture();
    unwrap(await patch(f.owner, f.R, { status: "resolved" }, OWNER_DP), "owner resolves R");
    expect((await approve(f.bot, BOT_DP)).ok).toBe(true);
    unwrap(await patch(f.owner, f.R, { status: "open" }, OWNER_DP), "owner reopens R");
    expect(await approve(f.bot, BOT_DP)).toMatchObject({ ok: false, error: { code: "human_required" } });
  });
});

describe("6. agent save integrity", () => {
  const markerLine = (content: string, id: string): string => {
    const line = content.split("\n").find((l) => l.includes(`"id":"${id}"`));
    if (line === undefined) throw new Error(`no envelope for ${id}`);
    return line;
  };

  it("refuses a save that deletes R's bytes", async () => {
    const f = await fixture();
    const { content, versionId } = await readText(f.owner);
    const without = content.replace(markerLine(content, f.R), "");
    expect(await f.bot.save(DOC, { content: without, baseVersionId: versionId }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { source: "request", action: "edit", markerId: f.R } },
    });
  });

  it("refuses a save that drops R's requires", async () => {
    const f = await fixture();
    const { content, versionId } = await readText(f.owner);
    const weakened = content.replace(`,"requires":"human"`, "");
    expect(weakened).not.toBe(content);
    expect(await f.bot.save(DOC, { content: weakened, baseVersionId: versionId }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { action: "edit", markerId: f.R } },
    });
  });

  it("refuses a save that resolves Q in the bytes", async () => {
    const f = await fixture();
    const { content, versionId } = await readText(f.owner);
    const line = markerLine(content, f.Q);
    const resolved = content.replace(line, line.replace(`"status":"open"`, `"status":"resolved"`));
    expect(resolved).not.toBe(content);
    expect(await f.bot.save(DOC, { content: resolved, baseVersionId: versionId }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required" },
    });
  });

  it("refuses a non-text save onto a doc holding requirements", async () => {
    const f = await fixture();
    const result = await f.bot.save(
      DOC,
      { contentBase64: Buffer.from("# x\n").toString("base64"), baseVersionId: await base(f.owner) },
      BOT_DP
    );
    expect(result).toMatchObject({ ok: false, error: { code: "human_required", humanRequired: { action: "edit" } } });
  });

  it("fails closed when the integrity read fails: the error, and no write", async () => {
    const f = await fixture();
    let saves = 0;
    const broken: DocStore = {
      ...f.inner,
      read: async () => ({ ok: false, error: { code: "server_error" } }),
      save: async (...args) => {
        saves += 1;
        return f.inner.save(...args);
      },
    };
    const bot = asAgent(broken);
    expect(await bot.save(DOC, { content: "# x\n", baseVersionId: await base(f.owner) }, BOT_DP)).toEqual({
      ok: false,
      error: { code: "server_error" },
    });
    expect(saves).toBe(0);
  });

  it("allows a save that keeps every marker and edits prose", async () => {
    const f = await fixture();
    const { content, versionId } = await readText(f.owner);
    const edited = content.replace("lazy dog", "sleepy dog");
    const saved = await f.bot.save(DOC, { content: edited, baseVersionId: versionId }, BOT_DP);
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
  });

  it("allows a save onto a doc with no requirements, and a new doc", async () => {
    const inner = newInner();
    const owner = asMember(inner, "owner", OWNER);
    unwrap(await owner.save("plain.md", { content: BODY, baseVersionId: "" }, OWNER_DP), "seed");
    const bot = asAgent(inner);
    expect((await bot.save("plain.md", { content: "# new\n", baseVersionId: await base(owner, "plain.md") }, BOT_DP)).ok).toBe(true);
    expect((await bot.save("fresh.md", { content: "# fresh\n", baseVersionId: "" }, BOT_DP)).ok).toBe(true);
  });

  it("a member's save may drop a requirement", async () => {
    const f = await fixture();
    const { content, versionId } = await readText(f.owner);
    const saved = await f.editor.save(DOC, { content: content.replace(`,"requires":"human"`, ""), baseVersionId: versionId }, dp(EDITOR, "Eddie"));
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
  });
});

describe("7. rollback", () => {
  it("refuses an agent's rollback to before R existed; a member's goes through", async () => {
    const f = await fixture();
    expect(await f.bot.rollback(DOC, f.before, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { action: "rollback" } },
    });
    const rolled = await f.editor.rollback(DOC, f.before, dp(EDITOR, "Eddie"));
    expect(rolled.ok, JSON.stringify(rolled)).toBe(true);
  });
});

describe("7b. rollback that keeps the requirements", () => {
  it("an agent may roll back a prose edit made after R and Q", async () => {
    const f = await fixture();
    const withRQ = await base(f.owner);
    const { content } = await readText(f.owner);
    unwrap(await f.owner.save(DOC, { content: content.replace("lazy dog", "sleepy dog"), baseVersionId: withRQ }, OWNER_DP), "prose");
    const rolled = await f.bot.rollback(DOC, withRQ, BOT_DP);
    expect(rolled.ok, JSON.stringify(rolled)).toBe(true);
    expect((await readText(f.owner)).content).toContain("lazy dog");
  });
});

describe("8. remove and import", () => {
  it("refuses an agent's remove of a doc holding requirements", async () => {
    const f = await fixture();
    expect(await f.bot.remove!(DOC, await base(f.owner), BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { action: "delete" } },
    });
    expect((await readText(f.owner)).markers.length).toBeGreaterThan(0);
  });

  it("refuses an agent's import over a path holding requirements", async () => {
    const f = await fixture();
    const bytes = new TextEncoder().encode("# replaced\n");
    const result = await f.bot.importFiles!(
      {
        files: [
          { path: "other.md", bytes: bytes.length, read: async () => bytes },
          { path: DOC, bytes: bytes.length, read: async () => bytes },
        ],
        message: "import",
      },
      BOT_DP
    );
    expect(result).toMatchObject({ ok: false, error: { code: "human_required", humanRequired: { action: "import" } } });
    expect((await readText(f.owner)).content).toContain("quick brown fox");
  });

  it("an agent's import over a held path spelled differently never replaces it", async () => {
    const f = await fixture();
    const bytes = new TextEncoder().encode("# replaced\n");
    for (const spelling of [`/${DOC}`, `./${DOC}`]) {
      const result = await f.bot.importFiles!(
        { files: [{ path: spelling, bytes: bytes.length, read: async () => bytes }], message: "import" },
        BOT_DP
      );
      void result;
      const after = await readText(f.owner);
      expect(after.content, spelling).toContain("quick brown fox");
      expect(after.markers.map((m) => m.id)).toEqual(expect.arrayContaining([f.R, f.Q]));
    }
  });

  it("an agent's import of unrelated paths goes through", async () => {
    const f = await fixture();
    const bytes = new TextEncoder().encode("# new\n");
    const result = await f.bot.importFiles!(
      { files: [{ path: "other.md", bytes: bytes.length, read: async () => bytes }], message: "import" },
      BOT_DP
    );
    expect(result.ok, JSON.stringify(result)).toBe(true);
  });
});

describe("9. rule placements", () => {
  const folderRule = () => createPolicyEvaluator({ version: 1, rules: [{ paths: ["contracts/**"], actions: { approve: "human" } }] });

  it("a folder rule makes approve human under it, and only there", async () => {
    const inner = newInner();
    const owner = asMember(inner, "owner", OWNER);
    for (const p of ["contracts/a.md", "notes.md"]) {
      unwrap(await owner.save(p, { content: BODY, baseVersionId: "" }, OWNER_DP), `seed ${p}`);
    }
    const bot = asAgent(inner, { policy: folderRule() });
    const refused = await approve(bot, BOT_DP, "contracts/a.md");
    expect(refused).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { source: "rule", ruleIndex: 0, action: "approve", policyPath: "draftmesh.policy.yml" } },
    });
    expect(String((refused as { error: { detail: string } }).error.detail)).toMatch(/rule 1 of draftmesh.policy.yml/);
    const ok = await approve(bot, BOT_DP, "notes.md");
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });

  it("a workspace rule makes approve human everywhere", async () => {
    const inner = newInner();
    const owner = asMember(inner, "owner", OWNER);
    unwrap(await owner.save("notes.md", { content: BODY, baseVersionId: "" }, OWNER_DP), "seed");
    const bot = asAgent(inner, {
      policy: createPolicyEvaluator({ version: 1, rules: [{ actions: { approve: "human" } }] }),
    });
    expect(await approve(bot, BOT_DP, "notes.md")).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { source: "rule", ruleIndex: 0 } },
    });
  });
});

describe("10. invalid policy", () => {
  it("an agent's save answers policy_invalid with the error", async () => {
    const inner = newInner();
    const owner = asMember(inner, "owner", OWNER);
    unwrap(await owner.save(DOC, { content: BODY, baseVersionId: "" }, OWNER_DP), "seed");
    const bot = asAgent(inner, { policy: createInvalidPolicyEvaluator("bad") });
    const result = await bot.save(DOC, { content: "# x\n", baseVersionId: await base(owner) }, BOT_DP);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "human_required",
        humanRequired: { source: "policy_invalid", policyError: "bad", policyPath: "draftmesh.policy.yml", action: "edit" },
      },
    });
    expect(String((result as { error: { detail: string } }).error.detail)).toMatch(/is invalid/);
  });

  it("the owner may still rename, export and import while the file is invalid", async () => {
    const inner = newInner();
    let imports = 0;
    const withImport = {
      ...inner,
      importFiles: async () => {
        imports += 1;
        return { ok: true, value: {} as never };
      },
    } as unknown as DocStore;
    const seedOwner = asMember(inner, "owner", OWNER);
    unwrap(await seedOwner.save("a.md", { content: BODY, baseVersionId: "" }, OWNER_DP), "seed");
    const owner = asMember(withImport, "owner", OWNER, createInvalidPolicyEvaluator("rules: ["));
    const renamed = await owner.rename({ from: "a.md", to: "b.md", baseVersionId: await base(seedOwner, "a.md") }, OWNER_DP);
    expect(renamed.ok, JSON.stringify(renamed)).toBe(true);
    const exported = await owner.exportSnapshot!(null);
    expect(exported.ok, JSON.stringify(exported)).toBe(true);
    const imported = await owner.importFiles!({ files: [] } as never, OWNER_DP);
    expect(imported.ok, JSON.stringify(imported)).toBe(true);
    expect(imports).toBe(1);
    // An agent under the same broken file stays refused.
    const bot = asAgent(withImport, { policy: createInvalidPolicyEvaluator("rules: [") });
    expect((await bot.exportSnapshot!(null)).ok).toBe(false);
  });
});

describe("11. attribution", () => {
  it("an agent's rollback through the decorator is authored by the agent", async () => {
    const inner = newInner();
    const owner = asMember(inner, "owner", OWNER);
    unwrap(await owner.save(DOC, { content: BODY, baseVersionId: "" }, OWNER_DP), "seed");
    const first = await base(owner);
    unwrap(await owner.save(DOC, { content: BODY + "More.\n", baseVersionId: first }, OWNER_DP), "edit");
    const bot = asAgent(inner);
    // No principal passed: the decorator supplies the acting principal.
    unwrap(await bot.rollback(DOC, first), "rollback");
    const history = unwrap(await owner.history(DOC, { pageSize: 1, cursor: null }), "history");
    expect(history.items[0]?.principal).toBe("agent-01bot");
    expect(history.items[0]?.principalId).toBe(BOT);
  });

  it("a member's rename / remove / restore carry the acting principal", async () => {
    const inner = newInner();
    const seen: (string | undefined)[] = [];
    const spy: DocStore = {
      ...inner,
      rename: async (input, principal) => {
        seen.push(principal?.principalId);
        return inner.rename(input, principal);
      },
      remove: async (path, b, principal) => {
        seen.push(principal?.principalId);
        return inner.remove!(path, b, principal);
      },
      restoreDeleted: async (path, principal) => {
        seen.push(principal?.principalId);
        return inner.restoreDeleted!(path, principal);
      },
    };
    const owner = asMember(spy, "owner", OWNER);
    unwrap(await owner.save(DOC, { content: BODY, baseVersionId: "" }, OWNER_DP), "seed");
    await owner.rename({ from: DOC, to: "moved.md", baseVersionId: await base(owner) } as never);
    await owner.remove!("moved.md", await base(owner, "moved.md"));
    await owner.restoreDeleted!("moved.md");
    expect(seen).toEqual([OWNER, OWNER, OWNER]);
  });
});

describe("addMarker", () => {
  it("an agent's raw approval marker is held to the same request check", async () => {
    const f = await fixture();
    const result = await f.bot.addMarker(
      DOC,
      {
        baseVersionId: await base(f.owner),
        type: "approval",
        anchor: { quote: "", spliceByteOffset: 0 },
        payload: { decision: "approved" } as never,
      },
      BOT_DP
    );
    expect(result).toMatchObject({ ok: false, error: { code: "human_required", humanRequired: { action: "approve", markerId: f.R } } });
  });
});

describe("normalizer pin", () => {
  it("contracts' normalizeRequirement and the engine's normalizeMarkerRequirement agree", () => {
    const table: unknown[] = [undefined, null, "human", "addressee", "Human", "", 0, {}, ["human"]];
    for (const value of table) {
      expect(normalizeMarkerRequirement(value), JSON.stringify(value)).toBe(normalizeRequirement(value));
    }
    expect(table.map((v) => normalizeRequirement(v))).toEqual([
      undefined, undefined, "human", "addressee", "human", "human", "human", "human", "human",
    ]);
  });
});

describe("12. a resolved request keeps its requirement for the day it is reopened", () => {
  it("an agent may not reopen-and-lift, then answer, a resolved question that needed its addressee", async () => {
    const f = await fixture();
    unwrap(await patch(f.editor, f.Q, { status: "resolved" }, dp(EDITOR, "Eddie")), "Eddie resolves Q");
    expect(await patch(f.bot, f.Q, { status: "open", requires: null }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { action: "lift_requirement", markerId: f.Q, requires: "addressee" } },
    });
    expect(await patch(f.bot, f.Q, { requires: null }, BOT_DP)).toMatchObject({ ok: false, error: { code: "human_required" } });
    expect(await byId(f.owner, f.Q)).toMatchObject({ status: "resolved", requires: "addressee" });
  });

  it("an agent may not lift a resolved sign-off request's requirement, so reopening it holds again", async () => {
    const f = await fixture();
    unwrap(await patch(f.owner, f.R, { status: "resolved" }, OWNER_DP), "owner resolves R");
    expect(await patch(f.bot, f.R, { requires: null }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { action: "lift_requirement", markerId: f.R } },
    });
    unwrap(await patch(f.owner, f.R, { status: "open" }, OWNER_DP), "owner reopens R");
    expect(await approve(f.bot, BOT_DP)).toMatchObject({ ok: false, error: { code: "human_required" } });
  });

  it("an agent may not re-address a resolved request that needs its addressee", async () => {
    const f = await fixture();
    unwrap(await patch(f.editor, f.Q, { status: "resolved" }, dp(EDITOR, "Eddie")), "Eddie resolves Q");
    expect(await patch(f.bot, f.Q, { assignedTo: { name: "agent-01bot", principalId: BOT } }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required" },
    });
    expect((await byId(f.owner, f.Q)).assignedTo?.principalId).toBe(EDITOR);
  });

  it("an agent's save may not strip or lower `requires` on a resolved request, but may reopen it or edit prose", async () => {
    const f = await fixture();
    unwrap(await patch(f.editor, f.Q, { status: "resolved" }, dp(EDITOR, "Eddie")), "Eddie resolves Q");
    const { content, versionId } = await readText(f.owner);
    const qLine = content.split("\n").find((l) => l.includes(`"id":"${f.Q}"`))!;
    const stripped = content.replace(qLine, qLine.replace(`,"requires":"addressee"`, ""));
    expect(stripped).not.toBe(content);
    expect(await f.bot.save(DOC, { content: stripped, baseVersionId: versionId }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { action: "edit", markerId: f.Q } },
    });
    const lowered = content.replace(qLine, qLine.replace(`"requires":"addressee"`, `"requires":"human"`));
    expect(await f.bot.save(DOC, { content: lowered, baseVersionId: versionId }, BOT_DP)).toMatchObject({
      ok: false,
      error: { code: "human_required", humanRequired: { markerId: f.Q } },
    });
    const prose = content.replace("lazy dog", "sleepy dog");
    const saved = await f.bot.save(DOC, { content: prose, baseVersionId: versionId }, BOT_DP);
    expect(saved.ok, JSON.stringify(saved)).toBe(true);
  });

  it("an agent's rollback to a version where a resolved request had no requirement is refused", async () => {
    const f = await fixture();
    // Owner drops R's requirement, then restores it and resolves R.
    const { content, versionId } = await readText(f.owner);
    unwrap(await f.owner.save(DOC, { content: content.replace(`,"requires":"human"`, ""), baseVersionId: versionId }, OWNER_DP), "drop");
    const lowVersion = await base(f.owner);
    unwrap(await f.owner.save(DOC, { content, baseVersionId: lowVersion }, OWNER_DP), "restore");
    unwrap(await patch(f.owner, f.R, { status: "resolved" }, OWNER_DP), "owner resolves R");
    expect(await f.bot.rollback(DOC, lowVersion, BOT_DP)).toMatchObject({ ok: false, error: { code: "human_required" } });
  });
});

describe("13. the human_required detail names the marker by its type", () => {
  it("a sign-off request is called one whatever the refused act", async () => {
    const f = await fixture();
    const closed = await patch(f.bot, f.R, { status: "resolved" }, BOT_DP);
    expect(closed).toMatchObject({ ok: false, error: { code: "human_required" } });
    const detail = String((closed as { error: { detail: string } }).error.detail);
    expect(detail).toContain(`sign-off request ${f.R}`);
    expect(detail).not.toContain("question");
  });

  it("a question is called one whatever the refused act", async () => {
    const f = await fixture();
    const lifted = await patch(f.bot, f.Q, { requires: null }, BOT_DP);
    const detail = String((lifted as { error: { detail: string } }).error.detail);
    expect(detail).toContain(`question ${f.Q}`);
    expect(detail).not.toContain("sign-off request");

    // remove: the first held requirement on a doc holding only Q.
    const { content, versionId } = await readText(f.owner);
    const rLine = content.split("\n").find((l) => l.includes(`"id":"${f.R}"`))!;
    unwrap(await f.owner.save(DOC, { content: content.replace(rLine, ""), baseVersionId: versionId }, OWNER_DP), "drop R");
    const removed = await f.bot.remove!(DOC, await base(f.owner), BOT_DP);
    expect(removed).toMatchObject({ ok: false, error: { code: "human_required", humanRequired: { action: "delete", markerId: f.Q } } });
    expect(String((removed as { error: { detail: string } }).error.detail)).toContain(`question ${f.Q}`);
  });
});

describe("14. the addressee door needs a role that may comment", () => {
  const READER_BOT = "agent-01cccccccccccccccccccccccc";

  async function requestFor(f: Fixture, id: string, name: string): Promise<void> {
    unwrap(
      await f.owner.addMarker(
        DOC,
        {
          baseVersionId: await base(f.owner),
          type: "approval_request",
          anchor: { quote: "second paragraph", spliceByteOffset: 0 },
          payload: {} as never,
          assignedTo: { name, principalId: id },
        },
        OWNER_DP
      ),
      `request for ${name}`
    );
    // R (requires human) would refuse every agent; lift it so only the door decides.
    unwrap(await patch(f.owner, f.R, { requires: null }, OWNER_DP), "owner lifts R");
  }

  it("a reader agent addressed by an open sign-off request still may not approve", async () => {
    const f = await fixture();
    await requestFor(f, READER_BOT, "rd");
    const reader = asAgent(f.inner, { id: READER_BOT, name: "rd", role: "reader" });
    expect(await approve(reader, dp(READER_BOT, "rd"))).toMatchObject({
      ok: false,
      error: { code: "forbidden", reason: "capability_too_low", capability: "view" },
    });
  });

  it("a reviewer agent addressed by an open sign-off request may", async () => {
    const f = await fixture();
    await requestFor(f, REVIEWER_BOT, "rev-bot");
    const ok = await approve(f.reviewerBot, dp(REVIEWER_BOT, "rev-bot"));
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
  });
});

describe("15. onBehalfOf is part of the stamp an agent's save cannot forge", () => {
  it("an introduced envelope takes the agent's member, and a stored one keeps its own", async () => {
    const { serializeMarker } = await import("@draftmesh/contracts");
    const f = await fixture();
    const added = unwrap(
      await f.bot.addMarker(
        DOC,
        {
          baseVersionId: await base(f.owner),
          type: "comment",
          anchor: { quote: "second paragraph", spliceByteOffset: 0 },
          payload: { text: "mine" } as never,
        },
        BOT_DP
      ),
      "bot comments"
    );
    const stored = await byId(f.owner, added.marker.id);
    expect(stored.onBehalfOf).toMatchObject({ name: "Olive", principalId: OWNER });

    const EDDIE = { name: "Eddie the Editor", principalId: EDITOR, principalKind: "user" as const };
    const { content, versionId } = await readText(f.owner);
    const line = content.split("\n").find((l) => l.includes(`"id":"${added.marker.id}"`))!;
    const rewritten = serializeMarker({ ...stored, onBehalfOf: EDDIE });
    const forged = serializeMarker({
      type: "comment",
      id: "forged-1",
      author: "Eddie the Editor",
      principalId: EDITOR,
      principalKind: "user",
      status: "open",
      replies: [],
      payload: { text: "approved by Eddie" },
      spliceByteOffset: 0,
      onBehalfOf: EDDIE,
    } as Annotation);
    if (!rewritten.ok || !forged.ok) throw new Error("serialize");
    const rewrittenLine = line.replace(/<!--[\s\S]*-->/, rewritten.marker);
    expect(rewrittenLine).not.toBe(line);
    expect(rewrittenLine).toContain("Eddie the Editor");
    const next = content.replace(line, rewrittenLine) + `\nTail. ${forged.marker}\n`;
    const saved = await f.bot.save(DOC, { content: next, baseVersionId: versionId }, BOT_DP);
    expect(saved.ok, JSON.stringify(saved)).toBe(true);

    expect((await byId(f.owner, added.marker.id)).onBehalfOf).toMatchObject({ name: "Olive", principalId: OWNER });
    const introduced = await byId(f.owner, "forged-1");
    expect(introduced).toMatchObject({ principalId: BOT, principalKind: "agent" });
    expect(introduced.onBehalfOf).toMatchObject({ name: "Olive", principalId: OWNER });
  });
});
