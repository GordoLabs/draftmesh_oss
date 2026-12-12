import { describe, expect, it } from "vitest";
import { toErrorEnvelope, toWriteErrorEnvelope } from "../src/errors.js";
import { isErrorEnvelope } from "@draftmesh/contracts";
import { ANCHOR_QUOTE_NOT_FOUND_DETAIL } from "@draftmesh/engine/docs/marker-ops";

describe("MCP error sentences", () => {
  it.each([200, 3, 0])("carries the existing live-link ceiling %s without changing refusal classification or detail", ceiling => {
    const detail = `This account has reached its limit of ${ceiling} live guest links. Revoke or let some expire, then try again.`;
    const limit = { kind: "live_guest_links", ceiling } as const;
    const existing = toErrorEnvelope({ code: "forbidden", detail });
    const envelope = toErrorEnvelope({ code: "forbidden", detail, limit });
    expect(envelope).toEqual({ ...existing, limit });
    expect(envelope.limit).toBe(limit);
    expect(isErrorEnvelope(envelope)).toBe(true);
    expect(toWriteErrorEnvelope({ code: "forbidden", detail, limit }).limit).toBe(limit);
  });

  it("omits ceiling metadata from ordinary authorization refusals", () => {
    expect(toErrorEnvelope({ code: "forbidden", reason: "capability_too_low", capability: "comment", required: "edit" })).not.toHaveProperty("limit");
  });
  it("separates a forbidden classification from its recovery hint", () => {
    const envelope = toErrorEnvelope({ code: "forbidden", reason: "assistant_decide_not_enabled" });
    expect(envelope.message).toMatch(/^You don't have access to do that\. This DraftMesh/);
  });

  it("leaves a bare forbidden classification unchanged", () => {
    expect(toErrorEnvelope({ code: "forbidden" }).message).toBe("You don't have access to do that");
  });

  it("separates precondition_failed from the write recovery recipe", () => {
    const envelope = toWriteErrorEnvelope({ code: "precondition_failed" });
    expect(envelope.message).toMatch(/\. Recover by calling read_doc again/);
    expect(envelope.message).toContain("Nothing you sent was saved, and nothing was lost.");
  });

  it("base_required says a base is missing, never that the document moved (#1244)", () => {
    const envelope = toWriteErrorEnvelope({ code: "base_required" });
    expect(envelope.action).toBe("recover_base");
    expect(envelope.message).toMatch(/^A base version is required to change a document that already exists\./);
    expect(envelope.message).toContain("send the versionId as baseVersionId");
    expect(envelope.message).not.toMatch(/moved on|changed since/);
  });

  it("a preserveMarkers refusal names its cause and an action that can succeed (#1244)", () => {
    const detail =
      "marker_preservation_conflict: This save would remove or change marker c-1. " +
      "Keep each existing marker envelope byte-for-byte, or omit preserveMarkers.";
    const envelope = toWriteErrorEnvelope({ code: "unprocessable", detail });
    expect(envelope).toMatchObject({ code: "unprocessable", action: "fix_request", retryable: false, detail });
    expect(envelope.message).toContain("This save would remove or change marker c-1.");
    expect(envelope.message).toContain("The document did not change");
    // No re-read recipe: following it would resend the same content.
    expect(envelope.message).not.toMatch(/changed since|read_doc again/);
    expect(isErrorEnvelope(envelope)).toBe(true);
  });

  it("an absent anchor quote is refused with its own recovery, edits keep theirs (#1245)", () => {
    const envelope = toWriteErrorEnvelope({ code: "anchor_not_found", detail: ANCHOR_QUOTE_NOT_FOUND_DETAIL });
    expect(envelope.action).toBe("fix_request");
    expect(envelope.message).toContain("Copy the passage exactly from read_doc's content");
    const edits = toWriteErrorEnvelope({ code: "anchor_not_found" });
    expect(edits.message).not.toContain("anchor.quote");
  });

  it("anchor_not_unique staleness copy tells the agent to lengthen the quote", () => {
    const detail = "anchor_not_unique: the quote occurs 2 times at your base or now";
    const envelope = toWriteErrorEnvelope({ code: "precondition_failed", detail });
    // Classification and detail stay exactly the shared envelope's.
    expect(envelope.code).toBe("precondition_failed");
    expect(envelope.detail).toBe(detail);
    expect(envelope.message).toMatch(/\. The quote is no longer unique/);
    expect(envelope.message).toContain("lengthen anchor.quote to a passage that occurs once");
    expect(envelope.message).toContain("call read_doc again and retry with its versionId");
    expect(envelope.message).toContain("Nothing you sent was saved.");
    // INSTEAD of the generic recipe, not after it.
    expect(envelope.message).not.toContain("Recover by calling read_doc again");
  });

  it("keeps the generic recovery recipe for any other precondition detail", () => {
    const envelope = toWriteErrorEnvelope({ code: "precondition_failed", detail: "something else" });
    expect(envelope.message).toContain("Recover by calling read_doc again");
    expect(envelope.message).not.toContain("no longer unique");
  });
});
