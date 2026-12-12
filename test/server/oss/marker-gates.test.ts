// Phase 2 policy-store: the pure marker gates (re-rating by target type,
// not_author, not_addressee) and the refusal shapes of p2-interfaces §5.1.

import { describe, expect, it } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import type { PatchMarkerBody } from "@draftmesh/engine/docs/doc-store";
import type { PolicyEvaluator, PolicyPrincipal } from "@draftmesh/engine/policy/types";
import {
  addMarkerAction,
  capabilityAction,
  gateMarkerPatch,
  heldRequirements,
  humanRequiredFactsFor,
  POLICY_DENIED_DETAIL,
  refusalFor,
  requirementsKept,
} from "@draftmesh/server/docs/marker-gates";
import { requiredCapabilityForMarkerPatch as fromChokePointPath } from "@draftmesh/engine/docs/marker-patch-rating";
import { roleDefaultEvaluator, scriptedEvaluator } from "./policy-test-evaluator.js";

const ME = "01MEMEMEMEMEMEMEMEMEMEMEME";
const OTHER = "01OTHEROTHEROTHEROTHEROTH";
const RAJ = "01RAJRAJRAJRAJRAJRAJRAJRA";

const commenter: PolicyPrincipal = { kind: "member", id: ME, role: "commenter" };
const editor: PolicyPrincipal = { kind: "member", id: ME, role: "editor" };
const reviewerAgent: PolicyPrincipal = { kind: "agent", id: ME, name: "Rex", role: "reviewer" };

function marker(over: Partial<Annotation> = {}): Annotation {
  return {
    type: "comment",
    id: "m1",
    author: "Other",
    principalId: OTHER,
    principalKind: "user",
    status: "open",
    replies: [],
    payload: { text: "their words" } as never,
    spliceByteOffset: 0,
    ...over,
  };
}

function gate(
  caller: PolicyPrincipal,
  target: Annotation,
  patch: Omit<PatchMarkerBody, "baseVersionId">,
  opts: { callerIds?: readonly string[]; policy?: PolicyEvaluator } = {}
) {
  return gateMarkerPatch({
    target,
    input: { baseVersionId: "v", ...patch },
    path: "notes/a.md",
    caller,
    callerIds: opts.callerIds ?? [caller.id],
    policy: opts.policy ?? roleDefaultEvaluator(),
  });
}

describe("gateMarkerPatch — re-rating by the TARGET's type", () => {
  it("a commenter patching a suggestion's payload is capability_too_low (required suggest)", () => {
    const target = marker({ type: "suggestion", principalId: ME, payload: { op: "replace", replacement: "x" } as never });
    expect(gate(commenter, target, { payload: { op: "replace", replacement: "y" } as never })).toEqual({
      code: "forbidden",
      reason: "capability_too_low",
      capability: "comment",
      required: "suggest",
    });
  });

  it("a commenter patching an approval marker's status is capability_too_low (required edit)", () => {
    const target = marker({ type: "approval", payload: { decision: "approved", contentHash: "sha256:x" } as never });
    expect(gate(commenter, target, { status: "resolved" })).toEqual({
      code: "forbidden",
      reason: "capability_too_low",
      capability: "comment",
      required: "edit",
    });
  });

  it("a reply is allowed on every marker type", () => {
    for (const type of ["comment", "question", "answer", "suggestion", "approval", "approval_request"] as const) {
      expect(gate(commenter, marker({ type }), { addReply: { text: "ok" } }), type).toBeNull();
    }
  });

  it("an accept/reject riding a patch is gated at decide", () => {
    const target = marker({ type: "suggestion" });
    expect(gate(commenter, target, { action: "accept" })).toEqual({
      code: "forbidden",
      reason: "capability_too_low",
      capability: "comment",
      required: "edit",
    });
    expect(gate(editor, target, { action: "accept" })).toBeNull();
  });

  it("the rating is the engine's (moved verbatim from the choke-point)", () => {
    expect(fromChokePointPath("suggestion", { addReply: { text: "x" } })).toBe("comment");
    expect(fromChokePointPath("suggestion", { status: "resolved" })).toBe("suggest");
    expect(fromChokePointPath("approval", { assignedTo: null })).toBe("edit");
    expect(fromChokePointPath("approval_request", { status: "resolved" })).toBe("comment");
  });
});

describe("gateMarkerPatch — not_author", () => {
  it("a commenter rewriting another author's comment payload is not_author", () => {
    expect(gate(commenter, marker(), { payload: { text: "my words now" } as never })).toEqual({
      code: "forbidden",
      reason: "not_author",
      capability: "comment",
      required: "edit",
    });
  });

  it("the author (target principalId among callerIds) may rewrite their own comment", () => {
    expect(gate(commenter, marker({ principalId: ME }), { payload: { text: "fixed" } as never })).toBeNull();
    // Known by a second host-vouched id.
    expect(
      gate(commenter, marker({ principalId: "alias-1" }), { payload: { text: "fixed" } as never }, {
        callerIds: [ME, "alias-1"],
      })
    ).toBeNull();
  });

  it("an editor may rewrite anyone's payload", () => {
    expect(gate(editor, marker(), { payload: { text: "edited" } as never })).toBeNull();
  });

  it("a reviewer agent rewriting another's comment is not_author at its own capability", () => {
    expect(gate(reviewerAgent, marker(), { payload: { text: "x" } as never })).toEqual({
      code: "forbidden",
      reason: "not_author",
      capability: "suggest",
      required: "edit",
    });
  });

  it("a marker with no creator stamp admits nobody below edit", () => {
    const target = marker();
    delete target.principalId;
    expect(gate(commenter, target, { payload: { text: "x" } as never })?.reason).toBe("not_author");
  });
});

describe("gateMarkerPatch — not_addressee", () => {
  const addressedToRaj = () => marker({ assignedTo: { name: "Raj", principalId: RAJ } });

  it("a commenter resolving a thread assigned to someone else is not_addressee", () => {
    expect(gate(commenter, addressedToRaj(), { status: "resolved" })).toEqual({
      code: "forbidden",
      reason: "not_addressee",
      capability: "comment",
      required: "edit",
    });
  });

  it("resolving a thread assigned to themself is allowed", () => {
    expect(gate(commenter, marker({ assignedTo: { name: "Me", principalId: ME } }), { status: "resolved" })).toBeNull();
  });

  it("the creator may resolve their own addressed thread", () => {
    expect(gate(commenter, marker({ principalId: ME, assignedTo: { name: "Raj", principalId: RAJ } }), { status: "resolved" })).toBeNull();
  });

  it("resolving an unaddressed thread is allowed", () => {
    expect(gate(commenter, marker(), { status: "resolved" })).toBeNull();
  });

  it("a thread whose envelope mentions another human is addressed too", () => {
    const target = marker({ mentions: [{ name: "Raj", principalId: RAJ }] });
    expect(gate(commenter, target, { status: "resolved" })?.reason).toBe("not_addressee");
  });

  it("changing assignedTo on an addressed thread they are not party to is not_addressee", () => {
    expect(gate(commenter, addressedToRaj(), { assignedTo: null })?.reason).toBe("not_addressee");
    expect(gate(commenter, addressedToRaj(), { assignedTo: { name: "Me", principalId: ME } })?.reason).toBe(
      "not_addressee"
    );
  });

  it("reopening is allowed", () => {
    expect(gate(commenter, addressedToRaj(), { status: "open" })).toBeNull();
  });

  it("an editor may resolve any addressed thread", () => {
    expect(gate(editor, addressedToRaj(), { status: "resolved" })).toBeNull();
  });
});

describe("gateMarkerPatch — identity is callerIds only", () => {
  it("whatever principalId the patch body claims, the result is the same", () => {
    const payloadPatch = (claimed: string) =>
      gate(commenter, marker(), {
        payload: { text: "x" } as never,
        addReply: { text: "r", principalId: claimed, author: "Other", principalKind: "user" },
      });
    expect(payloadPatch(OTHER)).toEqual(payloadPatch(ME));
    expect(payloadPatch(OTHER)?.reason).toBe("not_author");

    const resolvePatch = (claimed: string) =>
      gate(commenter, marker({ assignedTo: { name: "Raj", principalId: RAJ } }), {
        status: "resolved",
        addReply: { text: "done", principalId: claimed },
      });
    expect(resolvePatch(RAJ)).toEqual(resolvePatch(ME));
    expect(resolvePatch(RAJ)?.reason).toBe("not_addressee");
  });

  it("with no caller ids nobody is a party", () => {
    expect(gate(commenter, marker({ principalId: ME }), { payload: { text: "x" } as never }, { callerIds: [] })?.reason).toBe(
      "not_author"
    );
  });
});

describe("gateMarkerPatch — human_required", () => {
  it("a human-gated required action answers the human shape", () => {
    const policy = scriptedEvaluator({ human: ["comment"] });
    const refused = gate(commenter, marker(), { addReply: { text: "x" } }, { policy });
    expect(refused).toMatchObject({
      code: "human_required",
      humanRequired: { source: "rule", action: "comment", roles: ["owner", "editor", "commenter"], ruleIndex: 0 },
    });
    expect(String(refused?.detail)).toMatch(/^A person must/);
  });

  it("a human-gated edit on another's payload answers the human shape, not not_author", () => {
    const policy = scriptedEvaluator({ human: ["edit"] });
    const refused = gate(editor, marker(), { payload: { text: "x" } as never }, { policy });
    expect(refused).toMatchObject({
      code: "human_required",
      humanRequired: { source: "rule", action: "edit", roles: ["owner", "editor"] },
    });
    expect(String(refused?.detail)).toMatch(/^A person must/);
  });
});

describe("refusalFor / addMarkerAction / capabilityAction", () => {
  it("shapes §5.1", () => {
    const role = { decision: "deny", source: "role", role: "commenter" } as const;
    expect(refusalFor(role, "read", commenter)).toEqual({ code: "not_found" });
    expect(refusalFor(role, "edit", commenter, { readHides: true })).toEqual({ code: "not_found" });
    expect(refusalFor(role, "rollback", commenter)).toEqual({
      code: "forbidden",
      reason: "capability_too_low",
      capability: "comment",
      required: "edit",
    });
    expect(refusalFor({ decision: "deny", source: "rule", ruleIndex: 0, role: "reader" }, "comment", reviewerAgent)).toEqual({
      code: "forbidden",
      detail: POLICY_DENIED_DETAIL,
    });
    expect(refusalFor({ decision: "deny", source: "floor", role: "collaborator" }, "manage_members", reviewerAgent)).toEqual({
      code: "forbidden",
      detail: POLICY_DENIED_DETAIL,
    });
    const human = refusalFor({ decision: "human_required", source: "rule", ruleIndex: 2, role: "collaborator" }, "edit", reviewerAgent);
    expect(human).toMatchObject({
      code: "human_required",
      humanRequired: {
        source: "rule",
        action: "edit",
        roles: ["owner", "editor"],
        ruleIndex: 2,
        policyPath: "draftmesh.policy.yml",
      },
    });
    expect(String(human.detail)).toMatch(/^A person must edit this: rule 3 of draftmesh.policy.yml/);
    // The roles follow the action: approve is owners and editors; comment includes commenters.
    expect(
      refusalFor({ decision: "human_required", source: "rule", role: "collaborator" }, "comment", reviewerAgent)
        .humanRequired?.roles
    ).toEqual(["owner", "editor", "commenter"]);
    // An invalid policy file and a marker requirement map to their own sources.
    expect(
      refusalFor(
        { decision: "human_required", source: "invalid_policy", role: "collaborator", policyError: "x".repeat(400) },
        "edit",
        reviewerAgent
      ).humanRequired
    ).toMatchObject({ source: "policy_invalid", policyPath: "draftmesh.policy.yml", policyError: "x".repeat(300) });
    expect(
      refusalFor({ decision: "human_required", source: "marker", role: "collaborator" }, "approve", reviewerAgent, {
        marker: { id: "R1", type: "approval_request", requires: "human", assignedTo: { name: "Dana", principalId: OTHER } },
      }).humanRequired
    ).toEqual({
      source: "request",
      action: "approve",
      roles: ["owner", "editor"],
      markerId: "R1",
      requires: "human",
      addressee: { name: "Dana", principalId: OTHER },
    });
    // A member's marker deny names the addressee.
    expect(
      refusalFor({ decision: "deny", source: "marker", role: "editor" }, "answer", editor, {
        marker: { id: "Q1", type: "question", requires: "addressee", assignedTo: { name: "Raj", principalId: RAJ } },
      })
    ).toEqual({ code: "forbidden", reason: "not_addressee", detail: 'Only "Raj" can close this request.' });
    expect(refusalFor({ decision: "deny", source: "marker", role: "editor" }, "answer", editor)).toEqual({
      code: "forbidden",
      reason: "not_addressee",
      detail: "Only its addressee can close this request.",
    });
  });

  it("maps marker types and capabilities", () => {
    expect(addMarkerAction("comment")).toBe("comment");
    expect(addMarkerAction("question")).toBe("comment");
    expect(addMarkerAction("answer")).toBe("comment");
    expect(addMarkerAction("approval_request")).toBe("comment");
    expect(addMarkerAction("suggestion")).toBe("suggest");
    expect(addMarkerAction("approval")).toBe("approve");
    expect(addMarkerAction("mystery" as never)).toBe("edit");
    expect(capabilityAction("view")).toBe("read");
    expect(capabilityAction("comment")).toBe("comment");
    expect(capabilityAction("suggest")).toBe("suggest");
    expect(capabilityAction("edit")).toBe("edit");
  });
});

describe("heldRequirements / requirementsKept (p4 §9.1)", () => {
  const req = (over: Partial<Annotation> = {}): Annotation =>
    marker({ id: "R", type: "approval_request", requires: "human", ...over });

  it("holds only open question / approval_request markers with a requirement", () => {
    expect(heldRequirements([req()]).map((m) => m.id)).toEqual(["R"]);
    expect(heldRequirements([req({ status: "resolved" })])).toEqual([]);
    expect(heldRequirements([req({ requires: undefined })])).toEqual([]);
    expect(heldRequirements([marker({ id: "C", type: "comment", requires: "human" })])).toEqual([]);
    // A junk stored value fails closed to "human".
    expect(heldRequirements([req({ requires: "Humann" as never })])[0]?.requires).toBe("human");
  });

  it("reports the first held requirement lost", () => {
    const before = [req({ requires: "addressee", assignedTo: { name: "Raj", principalId: RAJ } })];
    expect(requirementsKept(before, before)).toBeNull();
    expect(requirementsKept(before, [])?.id).toBe("R");
    expect(requirementsKept(before, [{ ...before[0]!, status: "resolved" }])?.id).toBe("R");
    expect(requirementsKept(before, [{ ...before[0]!, type: "question" }])?.id).toBe("R");
    expect(requirementsKept(before, [{ ...before[0]!, requires: "human" }])?.id).toBe("R");
    expect(requirementsKept(before, [{ ...before[0]!, assignedTo: { name: "Me", principalId: ME } }])?.id).toBe("R");
    // Raising is kept.
    expect(requirementsKept([req()], [req({ requires: "addressee", assignedTo: { name: "Raj", principalId: RAJ } })])).toBeNull();
  });

  it("a resolved copy beside the original cannot shadow it (duplicate ids fail closed)", () => {
    expect(requirementsKept([req()], [req(), req({ status: "resolved" })])?.id).toBe("R");
    expect(requirementsKept([req()], [req({ status: "resolved" }), req()])?.id).toBe("R");
  });

  it("a resolved request's requirement may not be lowered, dropped or retyped; it may reopen or go", () => {
    const resolved = req({ status: "resolved", requires: "addressee", assignedTo: { name: "Raj", principalId: RAJ } });
    expect(requirementsKept([resolved], [resolved])).toBeNull();
    expect(requirementsKept([resolved], [{ ...resolved, status: "open" }])).toBeNull();
    expect(requirementsKept([resolved], [])).toBeNull();
    expect(requirementsKept([resolved], [{ ...resolved, requires: undefined }])?.id).toBe("R");
    expect(requirementsKept([resolved], [{ ...resolved, requires: "human" }])?.id).toBe("R");
    expect(requirementsKept([resolved], [{ ...resolved, type: "question" }])?.id).toBe("R");
    expect(requirementsKept([resolved], [{ ...resolved, assignedTo: { name: "Me", principalId: ME } }])?.id).toBe("R");
  });

  it("facts: roles follow the action, lift_requirement and unknown actions use edit", () => {
    expect(humanRequiredFactsFor({ source: "request", action: "lift_requirement" }).roles).toEqual(["owner", "editor"]);
    expect(humanRequiredFactsFor({ source: "request", action: "no_such_action" }).roles).toEqual(["owner", "editor"]);
    expect(humanRequiredFactsFor({ source: "request", action: "comment" }).roles).toEqual(["owner", "editor", "commenter"]);
    expect(humanRequiredFactsFor({ source: "request", action: "toString" }).roles).toEqual(["owner", "editor"]);
  });
});

describe("gateMarkerPatch — requirement block (p4 §9.2)", () => {
  const agent: PolicyPrincipal = { kind: "agent", id: OTHER, name: "Bot", role: "collaborator" };
  const q = (over: Partial<Annotation> = {}): Annotation =>
    marker({ id: "Q", type: "question", principalId: ME, requires: "addressee", assignedTo: { name: "Bot", principalId: OTHER }, ...over });

  it("an agent that IS the addressee still may not close a held request", () => {
    expect(gate(agent, q(), { status: "resolved" }, { callerIds: [OTHER] })).toMatchObject({
      code: "human_required",
      humanRequired: { source: "request", action: "answer", markerId: "Q" },
    });
  });

  it("an agent may not decide on a held request either, and a reply passes", () => {
    expect(gate(agent, q(), { action: "accept" }, { callerIds: [OTHER] })?.code).toBe("human_required");
    expect(gate(agent, q(), { addReply: { text: "my view" } }, { callerIds: [OTHER] })).toBeNull();
  });

  it("reopening a resolved request is allowed for anyone", () => {
    expect(gate(agent, q({ status: "resolved" }), { status: "open" }, { callerIds: [OTHER] })).toBeNull();
  });

  it("an agent may not lower or lift a resolved request's requirement", () => {
    expect(gate(agent, q({ status: "resolved" }), { status: "open", requires: null }, { callerIds: [OTHER] })).toMatchObject({
      code: "human_required",
      humanRequired: { action: "lift_requirement", markerId: "Q", requires: "addressee" },
    });
    expect(gate(agent, q({ status: "resolved", requires: "human" }), { requires: null })?.code).toBe("human_required");
  });

  it("the detail names a question a question and a sign-off request one", () => {
    const lift = gate(agent, q(), { requires: null }, { callerIds: [OTHER] });
    expect(lift?.detail).toContain("question Q");
    const r = marker({ id: "R", type: "approval_request", principalId: ME, requires: "human" });
    const close = gate(agent, r, { status: "resolved" }, { callerIds: [OTHER] });
    expect(close?.detail).toContain("sign-off request R");
  });
});
