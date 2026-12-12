// Issue #445: the ONE classification of "why can't this viewer decide?" and
// the sentences that name the real remedy — shared by the desktop sign-off
// card, the phone's review bar and its quick Approve — plus the reasoned copy
// for a refused marker write (answering an addressed question).
//
// Node environment — no DOM.

import { describe, expect, it } from "vitest";
import type { Annotation, ErrorEnvelope } from "@draftmesh/contracts";
import {
  approvalFailureMessage,
  approvalPermissionSentence,
  decideBlockSentence,
  markerRefusalMessage,
} from "../src/workspaces/approval-failure-message";
import { decideBlockFor, decideBlockForAsk } from "../src/workspaces/signoff-identity";
import type { ListFailure } from "../src/workspaces/list-failure";

const RAJ = { principalId: "p-raj", displayName: "Raj Mehta" };

function ask(over: Partial<Annotation> = {}): Annotation {
  return {
    type: "approval_request",
    id: "r-1",
    author: "Dana",
    principalId: "p-dana",
    principalKind: "user",
    timestamp: "2026-09-24T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: {},
    spliceByteOffset: 0,
    assignedTo: { name: "Raj Mehta" },
    ...over,
  } as Annotation;
}

function forbidden(extra: Partial<ErrorEnvelope> = {}): ListFailure {
  return {
    kind: "envelope",
    envelope: {
      code: "forbidden",
      action: "forbidden",
      retryable: false,
      message: "You don't have access to do that",
      ...extra,
    } as ErrorEnvelope,
  };
}

describe("decideBlockForAsk", () => {
  it("classes a name-only ask matching the viewer's display name as a re-send, naming the asker", () => {
    expect(decideBlockForAsk(ask(), RAJ)).toEqual({ kind: "name_only", asker: "Dana" });
  });

  it("returns null for an ask that names somebody else", () => {
    expect(decideBlockForAsk(ask({ assignedTo: { name: "Priya" } }), RAJ)).toBeNull();
    expect(
      decideBlockForAsk(ask({ assignedTo: { name: "Raj Mehta", principalId: "p-other" } }), RAJ)
    ).toBeNull();
  });

  it("classes an ask the viewer sent to themselves as own_ask", () => {
    const own = ask({ principalId: "p-raj", assignedTo: { name: "Raj Mehta", principalId: "p-raj" } });
    expect(decideBlockForAsk(own, RAJ)).toEqual({ kind: "own_ask" });
  });

  it("classes the viewer's own ask typed as their own NAME as own_ask, never a re-send from themselves", () => {
    // Raj typed "Raj Mehta" into Someone else's name. "Ask Raj Mehta to send
    // it again" would send him to himself; a re-send he makes still admits
    // nothing (#269).
    const own = ask({ principalId: "p-raj", author: "Raj Mehta", assignedTo: { name: "Raj Mehta" } });
    expect(decideBlockForAsk(own, RAJ)).toEqual({ kind: "own_ask" });
  });

  it("puts the auditor role ahead of every other class", () => {
    expect(decideBlockForAsk(ask(), RAJ, { roleAdmitted: true })).toEqual({ kind: "auditor" });
  });

  it("ignores a resolved ask", () => {
    expect(decideBlockForAsk(ask({ status: "resolved" }), RAJ)).toBeNull();
  });
});

describe("decideBlockFor (document level)", () => {
  it("prefers the re-send over the capability rung", () => {
    expect(decideBlockFor([ask({ id: "a", assignedTo: { name: "Priya" } }), ask({ id: "b" })], RAJ)).toEqual({
      kind: "name_only",
      asker: "Dana",
    });
  });

  it("falls back to the capability rung when nothing names the viewer", () => {
    expect(decideBlockFor([], RAJ)).toEqual({ kind: "capability" });
    expect(decideBlockFor([ask()], null)).toEqual({ kind: "capability" });
  });

  it("answers auditor for a role-admitted read whatever the markers say", () => {
    expect(decideBlockFor([], RAJ, { roleAdmitted: true })).toEqual({ kind: "auditor" });
  });

  it("without a display name (the phone), cannot match by name", () => {
    expect(decideBlockFor([ask()], { principalId: "p-raj" })).toEqual({ kind: "capability" });
  });
});

describe("decideBlockSentence", () => {
  it("keeps the capability sentence identical to the permission sentence", () => {
    expect(decideBlockSentence({ kind: "capability" })).toBe(approvalPermissionSentence("decision"));
  });

  it("names a by-identity re-send, not edit access, for a name-only ask", () => {
    const s = decideBlockSentence({ kind: "name_only", asker: "Dana" });
    expect(s).toContain("ask Dana to send it again and pick you from the list");
    expect(s).not.toContain("edit access");
  });

  it("falls back to 'the person who asked' when the asker is unknown", () => {
    expect(decideBlockSentence({ kind: "name_only", asker: null })).toContain(
      "ask the person who asked to send it again"
    );
  });
});

describe("approvalFailureMessage — per refusal reason (#445)", () => {
  it("not_addressee names a re-send to the account", () => {
    const s = approvalFailureMessage(forbidden({ reason: "not_addressee" }), "decision");
    expect(s).toContain("isn't addressed to your account");
    expect(s).toContain("send it again");
    expect(s).not.toContain("edit access");
  });

  it("capability_too_low still asks for edit access", () => {
    expect(approvalFailureMessage(forbidden({ reason: "capability_too_low" }), "decision")).toContain(
      "edit access"
    );
  });
});

describe("markerRefusalMessage (#445)", () => {
  it("says why an answer to an addressed question was refused, and that a reply is still open", () => {
    const s = markerRefusalMessage(
      forbidden({ reason: "not_addressee", capability: "suggest", required: "edit" }),
      "answer"
    );
    expect(s).not.toBeNull();
    expect(s).toContain("Your answer wasn't recorded.");
    expect(s).toContain("addressed to someone else");
    expect(s).toContain("You can still reply");
    expect(s).not.toContain("You don't have access to do that");
  });

  it("names the rung a capability refusal wanted", () => {
    expect(
      markerRefusalMessage(forbidden({ reason: "capability_too_low", required: "comment" }), "resolve")
    ).toBe("This wasn't resolved. That needs comment access — ask the person who shared it with you.");
  });

  it("names the auditor role", () => {
    expect(markerRefusalMessage(forbidden({ reason: "auditor_read_only" }), "assign")).toContain(
      "auditor role"
    );
  });

  it("keeps the daemon's words, punctuated, when no reason was given", () => {
    expect(markerRefusalMessage(forbidden(), "answer")).toBe(
      "Your answer wasn't recorded. You don't have access to do that."
    );
  });

  it("says a reply already removed elsewhere was removed, for Edit and Withdraw (#1188)", () => {
    const gone = {
      kind: "envelope" as const,
      envelope: {
        code: "precondition_failed",
        action: "repull_reapply",
        retryable: true,
        message: "stale",
        detail: "reply_not_found",
      } as ErrorEnvelope,
    };
    expect(markerRefusalMessage(gone, "editReply")).toBe(
      "Your reply wasn't changed. That reply was already removed — reload to see the latest."
    );
    expect(markerRefusalMessage(gone, "withdrawReply")).toBe(
      "Your reply wasn't removed. That reply was already removed — reload to see the latest."
    );
  });

  it("is null for anything but a forbidden envelope", () => {
    expect(markerRefusalMessage({ kind: "unreachable" }, "answer")).toBeNull();
    expect(
      markerRefusalMessage(
        {
          kind: "envelope",
          envelope: { code: "not_found", action: "forbidden", retryable: false, message: "gone" } as ErrorEnvelope,
        },
        "answer"
      )
    ).toBeNull();
  });
});
