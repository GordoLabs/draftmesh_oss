// The refused decision's sentence, for an auditor (#285 AUD-6).
//
// `approvalFailureMessage`'s forbidden arm sends the reader to negotiate: "Ask
// the person who shared it with you for edit access." That is true for
// `capability_too_low` and FALSE for `auditor_read_only` — a grant naming a
// homed auditor is refused, and the choke point would not read one if it
// existed, so the recovery the copy names cannot happen. The MCP surface
// already says this correctly (`packages/mcp/src/errors.ts`); this is the web
// saying the same thing.
//
// Node environment — pure function.

import { describe, expect, it } from "vitest";
import {
  classifyError,
  humanRequiredDetail,
  humanRequiredFactsOf,
  SYNC_ERRORS,
} from "@draftmesh/contracts";
import type { ErrorEnvelope } from "@draftmesh/contracts";
import {
  approvalFailureMessage,
  humanCanRetry,
  markerRefusalMessage,
} from "../src/workspaces/approval-failure-message";

/** A REAL envelope, contract-derived — never a hand-rolled shape. */
function forbidden(reason?: string): ErrorEnvelope {
  const policy = classifyError("forbidden");
  return {
    code: "forbidden",
    action: policy.action,
    message: "forbidden",
    retryable: policy.retryable,
    ...(reason !== undefined ? { reason } : {}),
  } as ErrorEnvelope;
}

describe("approvalFailureMessage on an auditor_read_only refusal", () => {
  it("names the role and rules out the grant, for a decision", () => {
    const said = approvalFailureMessage(
      { kind: "envelope", envelope: forbidden("auditor_read_only") },
      "decision"
    );
    expect(said).toContain("auditor role");
    // The point of the arm: it must NOT send her to ask for edit access.
    expect(said).not.toContain("edit access");
    expect(said).toContain("admin");
  });

  it("names the role for a sign-off REQUEST too", () => {
    const said = approvalFailureMessage(
      { kind: "envelope", envelope: forbidden("auditor_read_only") },
      "request"
    );
    expect(said).toContain("auditor role");
    expect(said).not.toContain("comment access");
  });

  it("leaves every other forbidden refusal saying 'ask for access'", () => {
    // The control: `capability_too_low` really is "ask for more access", and
    // that sentence must survive — the arm keys on the reason, not the code.
    for (const envelope of [forbidden(), forbidden("capability_too_low")]) {
      expect(approvalFailureMessage({ kind: "envelope", envelope }, "decision")).toContain(
        "edit access"
      );
    }
    // And the status itself is unchanged — 403 either way.
    expect(SYNC_ERRORS["forbidden"].status).toBe(403);
  });
});

// Phase 4: a person must make this decision (`human_required`). The server's
// sentence says who can act; the web shows it as said, and never offers a retry.
function humanRequired(extra: Partial<ErrorEnvelope> = {}): ErrorEnvelope {
  const policy = classifyError("human_required");
  return {
    code: "human_required",
    action: policy.action,
    message: "human required",
    retryable: policy.retryable,
    ...extra,
  } as ErrorEnvelope;
}

describe("a human_required refusal (Phase 4)", () => {
  const SERVER_DETAIL =
    "A person must approve this: sign-off request m-1 requires a human. Owners or editors can do it. " +
    "Reply in the thread with your reasoning and hand it to them.";

  it("shows the server's detail verbatim, with no retry, for every write kind", () => {
    for (const kind of ["decision", "request", "cancel"] as const) {
      const said = approvalFailureMessage(
        { kind: "envelope", envelope: humanRequired({ detail: SERVER_DETAIL }) },
        kind
      );
      expect(said).toBe(SERVER_DETAIL);
      expect(said).not.toMatch(/try again/i);
    }
    expect(humanCanRetry("human_required")).toBe(false);
  });

  it("rebuilds the sentence from the facts when there is no detail", () => {
    const facts = { source: "request", action: "approve", roles: ["owner", "editor"], markerId: "m-1" };
    const said = approvalFailureMessage(
      { kind: "envelope", envelope: humanRequired({ humanRequired: facts as never }) },
      "decision"
    );
    expect(said).toBe(humanRequiredDetail(humanRequiredFactsOf(facts)!));
    expect(said).toContain("Owners or editors can do it.");
  });

  it("falls back to a plain sentence with neither detail nor valid facts", () => {
    const said = approvalFailureMessage(
      { kind: "envelope", envelope: humanRequired({ humanRequired: { bogus: true } as never }) },
      "decision"
    );
    expect(said).toBe("A person needs to make this decision.");
  });

  it("a refused answer on a question says the same", () => {
    const said = markerRefusalMessage(
      { kind: "envelope", envelope: humanRequired({ detail: SERVER_DETAIL }) },
      "answer"
    );
    expect(said).toBe(SERVER_DETAIL);
  });
});
