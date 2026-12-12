import { describe, expect, it } from "vitest";
import { tryParseApprovalBody } from "@draftmesh/daemon/parse";

describe("tryParseApprovalBody (feat-2026-07-16-signoff)", () => {
  it("parses a minimal approve body", () => {
    const r = tryParseApprovalBody({ decision: "approved", baseVersionId: "abc123" });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toEqual({ decision: "approved", baseVersionId: "abc123" });
    }
  });

  it("parses changes_requested with a note", () => {
    const r = tryParseApprovalBody({ decision: "changes_requested", note: "fix §2", baseVersionId: "abc123" });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.note).toBe("fix §2");
  });

  it("rejects an unknown decision", () => {
    expect(tryParseApprovalBody({ decision: "maybe", baseVersionId: "a" }).ok).toBe(false);
  });

  it("rejects a missing baseVersionId", () => {
    expect(tryParseApprovalBody({ decision: "approved" }).ok).toBe(false);
  });

  it("rejects non-object bodies and unknown keys", () => {
    expect(tryParseApprovalBody(null).ok).toBe(false);
    expect(tryParseApprovalBody({ decision: "approved", baseVersionId: "a", bogus: 1 }).ok).toBe(false);
  });

  it("IGNORES client-supplied author fields (AC7 — accepted on the wire, never parsed out)", () => {
    const r = tryParseApprovalBody({
      decision: "approved",
      baseVersionId: "abc123",
      author: "Forged Name",
      principalId: "forged-id",
      principalKind: "agent",
    });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toEqual({ decision: "approved", baseVersionId: "abc123" });
      expect("author" in r.value).toBe(false);
    }
  });
});
