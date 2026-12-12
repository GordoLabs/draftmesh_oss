/**
 * Phase 4: `requires` on markers (shape only — who may raise or lower it is
 * the policy decorator's call) and the `onBehalfOf` an agent actor's stamp
 * carries onto every marker, reply and approval it writes.
 */
import { describe, expect, it } from "vitest";
import { parseMarkers } from "@draftmesh/contracts";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import {
  REQUIRES_ADDRESSEE_DETAIL,
  REQUIRES_HUMAN_AGENT_DETAIL,
  REQUIRES_INVALID_DETAIL,
  REQUIRES_WRONG_TYPE_DETAIL,
  checkRequirementShape,
  computeAddMarker,
  computeApproval,
  computePatchMarker,
} from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import type { AddMarkerBody, PatchMarkerBody } from "../../src/docs/doc-store.js";

const DOC = "# Plan\n\nShip the sync engine by Q3.\n";
const QUOTE = "Ship the sync engine by Q3.";

const BOB: AuthorStamp = {
  marker: { author: "Bob", principalId: "01BOB", principalKind: "user" },
  commitAuthor: { name: "Bob", email: "bob@e.local" },
  usedFallback: true,
};
const BOT: AuthorStamp = {
  marker: {
    author: "release-bot",
    principalId: "agent-01abc",
    principalKind: "agent",
    onBehalfOf: { name: "Dana", principalId: "01OWNER" },
  },
  commitAuthor: { name: "release-bot", email: "agent-01abc@draftmesh.agent" },
  commitCommitter: { name: "Dana", email: "01OWNER@draftmesh.internal" },
  usedFallback: true,
};

const ALICE: PrincipalRef = { name: "Alice", principalId: "01ALICE" };
const AGENT_X: PrincipalRef = { name: "X", principalId: "agent-x" };

function question(over: Partial<AddMarkerBody> = {}): AddMarkerBody {
  return {
    type: "question",
    baseVersionId: "v-base",
    anchor: { quote: QUOTE, spliceByteOffset: DOC.indexOf(QUOTE) + QUOTE.length },
    payload: { prompt: "Q2 or Q3?" },
    ...over,
  } as AddMarkerBody;
}

function request(assignedTo: PrincipalRef | undefined, over: Partial<AddMarkerBody> = {}): AddMarkerBody {
  return {
    type: "approval_request",
    baseVersionId: "v-base",
    anchor: { quote: "", spliceByteOffset: 0 },
    payload: {},
    ...(assignedTo !== undefined ? { assignedTo } : {}),
    ...over,
  } as AddMarkerBody;
}

function added(body: AddMarkerBody, stamp: AuthorStamp = BOB): { content: string; marker: Annotation } {
  const result = computeAddMarker(DOC, body, stamp, "plan.md");
  if (!result.ok) throw new Error(`add failed: ${result.code} ${result.detail ?? ""}`);
  return { content: result.newContent, marker: result.marker };
}

function patch(content: string, id: string, body: Omit<PatchMarkerBody, "baseVersionId">, stamp: AuthorStamp = BOB) {
  return computePatchMarker(content, id, { baseVersionId: "v-base", ...body }, stamp, "plan.md");
}

/** The one marker envelope in `content`, as raw JSON text. */
function envelopeJson(content: string): string {
  const m = /<!-- @draftmesh(\{.*?\}) -->/.exec(content);
  if (m === null) throw new Error("no marker");
  return m[1]!;
}

describe("checkRequirementShape", () => {
  const user = { principalId: "01BOB", principalKind: "user" };
  const agent = { principalId: "agent-01abc", principalKind: "agent" };
  it.each([
    ["undefined is ok", "question", undefined, undefined, user, { ok: true, requires: undefined }],
    ["comment refuses", "comment", "human", undefined, user, { ok: false, detail: REQUIRES_WRONG_TYPE_DETAIL }],
    ["suggestion refuses", "suggestion", "human", undefined, user, { ok: false, detail: REQUIRES_WRONG_TYPE_DETAIL }],
    ["invalid value", "question", "robot", undefined, user, { ok: false, detail: REQUIRES_INVALID_DETAIL }],
    ["null is invalid on the shape check", "question", null, undefined, user, { ok: false, detail: REQUIRES_INVALID_DETAIL }],
    ["human, no addressee", "question", "human", undefined, user, { ok: true, requires: "human" }],
    ["human, person addressee", "approval_request", "human", ALICE, user, { ok: true, requires: "human" }],
    ["human, name-only addressee", "approval_request", "human", { name: "Raj" }, user, { ok: true, requires: "human" }],
    ["human, agent- addressee", "approval_request", "human", AGENT_X, user, { ok: false, detail: REQUIRES_HUMAN_AGENT_DETAIL }],
    ["human, agent kind hint", "question", "human", { name: "S", principalId: "01S", principalKind: "agent" }, user, { ok: false, detail: REQUIRES_HUMAN_AGENT_DETAIL }],
    ["human, agent writer addressing itself", "question", "human", { name: "bot", principalId: "agent-01abc" }, agent, { ok: false, detail: REQUIRES_HUMAN_AGENT_DETAIL }],
    ["addressee, person", "approval_request", "addressee", ALICE, user, { ok: true, requires: "addressee" }],
    ["addressee, person, agent writer", "question", "addressee", ALICE, agent, { ok: true, requires: "addressee" }],
    ["addressee, none", "question", "addressee", undefined, user, { ok: false, detail: REQUIRES_ADDRESSEE_DETAIL }],
    ["addressee, name only", "question", "addressee", { name: "Raj" }, user, { ok: false, detail: REQUIRES_ADDRESSEE_DETAIL }],
    ["addressee, blank id", "question", "addressee", { name: "Raj", principalId: " " }, user, { ok: false, detail: REQUIRES_ADDRESSEE_DETAIL }],
    ["addressee, agent", "approval_request", "addressee", AGENT_X, user, { ok: false, detail: REQUIRES_ADDRESSEE_DETAIL }],
  ] as const)("%s", (_name, type, requires, assignedTo, writer, want) => {
    expect(checkRequirementShape(type, requires, assignedTo as PrincipalRef | undefined, writer)).toEqual(want);
  });
});

describe("computeAddMarker: requires", () => {
  it("a question with requires human and no addressee serializes requires before payload", () => {
    const { content, marker } = added(question({ requires: "human" }));
    expect(marker.requires).toBe("human");
    expect(envelopeJson(content)).toMatch(/"status":"open","requires":"human","payload":/);
    expect(parseMarkers(content).annotations[0]!.requires).toBe("human");
  });

  it("an approval_request with requires addressee sits right after assignedTo", () => {
    const { content, marker } = added(request(ALICE, { requires: "addressee" }));
    expect(marker.requires).toBe("addressee");
    expect(envelopeJson(content)).toContain(
      '"assignedTo":{"name":"Alice","principalId":"01ALICE"},"requires":"addressee","payload":'
    );
  });

  it("no requires writes no key", () => {
    const { content } = added(question());
    expect(envelopeJson(content)).not.toContain("requires");
  });

  it.each([
    ["on a comment", { type: "comment", payload: { text: "hi" }, requires: "human" }, REQUIRES_WRONG_TYPE_DETAIL],
    ["an invalid value", { requires: "robot" }, REQUIRES_INVALID_DETAIL],
    ["addressee with no addressee", { requires: "addressee" }, REQUIRES_ADDRESSEE_DETAIL],
    ["addressee to an agent", { requires: "addressee", assignedTo: AGENT_X }, REQUIRES_ADDRESSEE_DETAIL],
    ["human to an agent", { requires: "human", assignedTo: AGENT_X }, REQUIRES_HUMAN_AGENT_DETAIL],
  ] as const)("refuses requires %s as bad_request", (_name, over, detail) => {
    const result = computeAddMarker(DOC, question(over as Partial<AddMarkerBody>), BOB, "plan.md");
    expect(result).toEqual({ ok: false, code: "bad_request", detail });
  });

  it("an approval_request addressed to an agent with requires human is refused", () => {
    const result = computeAddMarker(DOC, request(AGENT_X, { requires: "human" }), BOB, "plan.md");
    expect(result).toEqual({ ok: false, code: "bad_request", detail: REQUIRES_HUMAN_AGENT_DETAIL });
  });
});

describe("onBehalfOf from the stamp", () => {
  it("computeAddMarker writes onBehalfOf right after principalKind", () => {
    const { content, marker } = added(question(), BOT);
    expect(marker.onBehalfOf).toEqual({ name: "Dana", principalId: "01OWNER" });
    expect(envelopeJson(content)).toContain(
      '"principalKind":"agent","onBehalfOf":{"name":"Dana","principalId":"01OWNER"},"timestamp":'
    );
  });

  it("a stamp without onBehalfOf writes no key", () => {
    const { content } = added(question());
    expect(envelopeJson(content)).not.toContain("onBehalfOf");
  });

  it("a reply added by a patch carries onBehalfOf (raw canonical path)", () => {
    const { content, marker } = added(question());
    const result = patch(content, marker.id, { addReply: { text: "Q3." } }, BOT);
    if (!result.ok || result.kind !== "write") throw new Error("patch failed");
    expect(result.marker.replies[0]!.onBehalfOf).toEqual({ name: "Dana", principalId: "01OWNER" });
    expect(envelopeJson(result.newContent)).toMatch(
      /"principalKind":"agent","onBehalfOf":\{"name":"Dana","principalId":"01OWNER"\},"timestamp":"[^"]+","text":"Q3\."/
    );
  });

  it("a reply on a legacy (typed-path) marker carries onBehalfOf", () => {
    // md-redline form: not a canonical envelope, so the patch takes the typed path.
    const legacy = '# Plan\n\nShip it. <!-- @comment{"id":"m1","text":"looks risky"} -->\n';
    const target = parseMarkers(legacy).annotations[0]!;
    expect(target.id).toBe("m1");
    const result = patch(legacy, target.id, { addReply: { text: "agreed" } }, BOT);
    if (!result.ok || result.kind !== "write") throw new Error("patch failed");
    expect(result.marker.replies.at(-1)!.onBehalfOf).toEqual({ name: "Dana", principalId: "01OWNER" });
  });

  it("a reply on an approval_request carries onBehalfOf", () => {
    const { content, marker } = added(request(ALICE));
    const result = patch(content, marker.id, { addReply: { text: "nudge" } }, BOT);
    if (!result.ok || result.kind !== "write") throw new Error("patch failed");
    expect(result.marker.replies[0]!.onBehalfOf).toEqual({ name: "Dana", principalId: "01OWNER" });
  });

  it("computeApproval's decision record carries onBehalfOf", () => {
    const result = computeApproval(DOC, "plan.md", { decision: "approved", baseVersionId: "v-base" }, BOT);
    if (!result.ok) throw new Error("approval failed");
    const approval = result.approvals[0]!;
    expect(approval.principalKind).toBe("agent");
    expect(approval.onBehalfOf).toEqual({ name: "Dana", principalId: "01OWNER" });
  });
});

describe("computePatchMarker: requires", () => {
  it("raises human to addressee with a person addressee, then null lifts (key gone)", () => {
    const { content, marker } = added(question({ requires: "human" }));
    const raised = patch(content, marker.id, { requires: "addressee", assignedTo: ALICE });
    if (!raised.ok || raised.kind !== "write") throw new Error(`raise failed ${JSON.stringify(raised)}`);
    expect(raised.marker.requires).toBe("addressee");
    // The stored key is replaced where it sits; the newly named assignee
    // lands where the raw path has always put it.
    expect(envelopeJson(raised.newContent)).toMatch(/"status":"open","requires":"addressee","payload":/);
    expect(raised.marker.assignedTo).toEqual(ALICE);
    const lifted = patch(raised.newContent, marker.id, { requires: null });
    if (!lifted.ok || lifted.kind !== "write") throw new Error("lift failed");
    expect(lifted.marker.requires).toBeUndefined();
    expect(envelopeJson(lifted.newContent)).not.toContain("requires");
  });

  it("adding requires to an envelope without it inserts it before payload", () => {
    const { content, marker } = added(question());
    const result = patch(content, marker.id, { requires: "human" });
    if (!result.ok || result.kind !== "write") throw new Error("patch failed");
    expect(envelopeJson(result.newContent)).toMatch(/"status":"open","requires":"human","payload":/);
    // Exactly the one key was added.
    expect(result.newContent.replace(',"requires":"human"', "")).toBe(content);
  });

  it("an invalid value is bad_request and nothing is written", () => {
    const { content, marker } = added(question());
    const result = patch(content, marker.id, { requires: "robot" as unknown as "human" });
    expect(result).toEqual({ ok: false, code: "bad_request", detail: REQUIRES_INVALID_DETAIL });
  });

  it("requires on a comment is bad_request", () => {
    const { content, marker } = added(question({ type: "comment", payload: { text: "hi" } } as Partial<AddMarkerBody>));
    const result = patch(content, marker.id, { requires: "human" });
    expect(result).toEqual({ ok: false, code: "bad_request", detail: REQUIRES_WRONG_TYPE_DETAIL });
  });

  it("lowering addressee to human while reassigning to an agent is refused", () => {
    const { content, marker } = added(question({ requires: "addressee", assignedTo: ALICE }));
    const result = patch(content, marker.id, { requires: "human", assignedTo: AGENT_X });
    expect(result).toEqual({ ok: false, code: "bad_request", detail: REQUIRES_HUMAN_AGENT_DETAIL });
  });

  it("clearing the addressee of an addressee-required question is refused", () => {
    const { content, marker } = added(question({ requires: "addressee", assignedTo: ALICE }));
    const result = patch(content, marker.id, { assignedTo: null });
    expect(result).toEqual({ ok: false, code: "bad_request", detail: REQUIRES_ADDRESSEE_DETAIL });
  });

  it("reassigning a human-required question to an agent is refused", () => {
    const { content, marker } = added(question({ requires: "human" }));
    const result = patch(content, marker.id, { assignedTo: AGENT_X });
    expect(result).toEqual({ ok: false, code: "bad_request", detail: REQUIRES_HUMAN_AGENT_DETAIL });
  });

  it("setting the same requires is a no-op", () => {
    const { content, marker } = added(question({ requires: "human" }));
    const result = patch(content, marker.id, { requires: "human" });
    expect(result.ok && result.kind).toBe("noop");
  });

  it("an approval_request's requires can be set and lifted in place", () => {
    const { content, marker } = added(request(ALICE));
    const set = patch(content, marker.id, { requires: "addressee" });
    if (!set.ok || set.kind !== "write") throw new Error(`set failed ${JSON.stringify(set)}`);
    expect(set.marker.requires).toBe("addressee");
    expect(envelopeJson(set.newContent)).toContain('"principalId":"01ALICE"},"requires":"addressee","payload":');
    const lifted = patch(set.newContent, marker.id, { requires: null });
    if (!lifted.ok || lifted.kind !== "write") throw new Error("lift failed");
    expect(lifted.newContent).toBe(content);
  });

  it("requires cannot ride along with editReply", () => {
    const { content, marker } = added(question());
    const result = patch(content, marker.id, { requires: "human", editReply: { replyId: "r-1", text: "x" } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("bad_request");
  });

  it("a legacy marker patched without requires stays byte-identical apart from the patched field", () => {
    const legacy =
      '# Plan\n\nShip it.<!-- @draftmesh{"type":"question","id":"c-1","author":"Bob","anchor":"Ship it.","status":"open","payload":{"prompt":"When?"}} -->\n';
    const result = patch(legacy, "c-1", { status: "resolved" });
    if (!result.ok || result.kind !== "write") throw new Error("patch failed");
    expect(result.newContent).toBe(legacy.replace('"status":"open"', '"status":"resolved"'));
  });

  it("a stored unrecognised requires is kept verbatim by a patch that does not name it", () => {
    const stored =
      '# Plan\n\nShip it.<!-- @draftmesh{"type":"question","id":"c-1","author":"Bob","anchor":"Ship it.","status":"open","requires":"robots","payload":{"prompt":"When?"}} -->\n';
    expect(parseMarkers(stored).annotations[0]!.requires).toBe("human");
    const result = patch(stored, "c-1", { status: "resolved" });
    if (!result.ok || result.kind !== "write") throw new Error("patch failed");
    expect(result.newContent).toBe(stored.replace('"status":"open"', '"status":"resolved"'));
  });
});
