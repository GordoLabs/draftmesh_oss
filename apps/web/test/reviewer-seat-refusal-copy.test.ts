// Issue #428 (reviewer-seat spec D7): a write refused `reviewer_seat_ceiling`
// reads "Your seat is a Reviewer seat: …" — never the capability_too_low
// sentence that sends the reader to ask a document's owner for a grant, which
// cannot lift a seat ceiling.
//
// Node environment — pure functions.

import { describe, expect, it } from "vitest";
import { classifyError } from "@draftmesh/contracts";
import type { ErrorEnvelope } from "@draftmesh/contracts";
import {
  approvalFailureMessage,
  isReviewerSeatRefusal,
  markerRefusalMessage,
  REVIEWER_SEAT_REFUSAL,
} from "../src/workspaces/approval-failure-message";

const SENTENCE =
  "Your seat is a Reviewer seat: you can comment, suggest, approve and sign off, but not edit. Editing needs an Author seat — ask an admin to upgrade you.";

/** A REAL envelope, contract-derived — never a hand-rolled shape. */
function forbidden(reason?: string, required?: string): ErrorEnvelope {
  const policy = classifyError("forbidden");
  return {
    code: "forbidden",
    action: policy.action,
    message: "You don't have access to do that",
    retryable: policy.retryable,
    ...(reason !== undefined ? { reason } : {}),
    ...(required !== undefined ? { capability: "suggest", required } : {}),
  } as ErrorEnvelope;
}

describe("the Reviewer seat refusal (issue #428)", () => {
  it("is the spec's sentence", () => {
    expect(REVIEWER_SEAT_REFUSAL).toBe(SENTENCE);
  });

  it("is recognised only on a forbidden envelope carrying the reason", () => {
    expect(isReviewerSeatRefusal({ kind: "envelope", envelope: forbidden("reviewer_seat_ceiling", "edit") })).toBe(true);
    expect(isReviewerSeatRefusal({ kind: "envelope", envelope: forbidden("capability_too_low", "edit") })).toBe(false);
    expect(isReviewerSeatRefusal({ kind: "envelope", envelope: forbidden() })).toBe(false);
    expect(isReviewerSeatRefusal({ kind: "unreachable" })).toBe(false);
    const notForbidden = { ...forbidden("reviewer_seat_ceiling"), code: "not_found" } as ErrorEnvelope;
    expect(isReviewerSeatRefusal({ kind: "envelope", envelope: notForbidden })).toBe(false);
  });

  it("replaces the capability_too_low sentence on a refused suggestion accept", () => {
    const said = markerRefusalMessage(
      { kind: "envelope", envelope: forbidden("reviewer_seat_ceiling", "edit") },
      "accept"
    );
    expect(said).toBe(`The suggestion wasn't accepted. ${SENTENCE}`);
    expect(said).not.toContain("ask the person who shared it");
  });

  it("leaves capability_too_low saying what access it needs", () => {
    const said = markerRefusalMessage(
      { kind: "envelope", envelope: forbidden("capability_too_low", "edit") },
      "accept"
    );
    expect(said).toContain("That needs edit access");
    expect(said).not.toContain("Reviewer seat");
  });

  it("does not send a reviewer to ask for edit access on a refused decision", () => {
    const said = approvalFailureMessage(
      { kind: "envelope", envelope: forbidden("reviewer_seat_ceiling", "edit") },
      "decision"
    );
    expect(said).toContain(SENTENCE);
    expect(said).not.toContain("Ask the person who shared it with you for edit access");
  });
});
