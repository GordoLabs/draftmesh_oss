/**
 * B-N5 — parser negative-case tests for tryParseAddMarkerBody / tryParsePatchMarkerBody.
 *
 * Covers:
 *  add-marker:
 *    - principalId = "" → error
 *    - principalId with control char/newline → error (iter-1 control-char validation)
 *    - principalId with normal value → ok
 *  addReply:
 *    - author wrong type (number) → error
 *    - addReply principalKind = "banana" → error
 *    - addReply principalId = "" → error
 *    - addReply author containing "\n" → error
 *    - valid addReply → ok
 */

import { describe, expect, it } from "vitest";
import {
  tryParseAddMarkerBody,
  tryParsePatchMarkerBody,
} from "@draftmesh/daemon/parse";

// ---------------------------------------------------------------------------
// Minimal valid add-marker base (no principal fields) — used as a template
// ---------------------------------------------------------------------------

const VALID_ADD_MARKER_BASE = {
  baseVersionId: "abc123",
  type: "comment",
  anchor: { quote: "hello world", spliceByteOffset: 11 },
  payload: { text: "A comment." },
} as const;

// ---------------------------------------------------------------------------
// add-marker: principalId negative cases
// ---------------------------------------------------------------------------

describe("tryParseAddMarkerBody — principalId validation", () => {
  it("rejects principalId = '' (empty string)", () => {
    const result = tryParseAddMarkerBody({ ...VALID_ADD_MARKER_BASE, principalId: "" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/principalId/i);
    }
  });

  it("rejects principalId containing a newline character", () => {
    const result = tryParseAddMarkerBody({
      ...VALID_ADD_MARKER_BASE,
      principalId: "valid\ninjected",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/principalId/i);
    }
  });

  it("rejects principalId containing a carriage-return (\\r)", () => {
    const result = tryParseAddMarkerBody({
      ...VALID_ADD_MARKER_BASE,
      principalId: "valid\rinjected",
    });
    expect(result.ok).toBe(false);
  });

  it("rejects principalId containing a C0 control char (\\x01)", () => {
    const result = tryParseAddMarkerBody({
      ...VALID_ADD_MARKER_BASE,
      principalId: "valid\x01injected",
    });
    expect(result.ok).toBe(false);
  });

  it("accepts a normal principalId value", () => {
    const result = tryParseAddMarkerBody({
      ...VALID_ADD_MARKER_BASE,
      principalId: "01ABCDEFGHJKMNPQRSTVWXYZ01",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.principalId).toBe("01ABCDEFGHJKMNPQRSTVWXYZ01");
    }
  });
});

// ---------------------------------------------------------------------------
// Minimal valid patch base — used as a template for addReply tests
// ---------------------------------------------------------------------------

const VALID_PATCH_BASE = {
  baseVersionId: "v1",
} as const;

// ---------------------------------------------------------------------------
// addReply negative cases
// ---------------------------------------------------------------------------

describe("tryParsePatchMarkerBody — addReply validation", () => {
  it("rejects addReply.author whose type is number", () => {
    const result = tryParsePatchMarkerBody({
      ...VALID_PATCH_BASE,
      addReply: { text: "reply", author: 42 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/author/i);
    }
  });

  it("rejects addReply.principalKind = 'banana' (invalid kind)", () => {
    const result = tryParsePatchMarkerBody({
      ...VALID_PATCH_BASE,
      addReply: { text: "reply", principalKind: "banana" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/principalKind/i);
    }
  });

  it("rejects addReply.principalId = '' (empty string)", () => {
    const result = tryParsePatchMarkerBody({
      ...VALID_PATCH_BASE,
      addReply: { text: "reply", principalId: "" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/principalId/i);
    }
  });

  it("rejects addReply.author containing '\\n' (newline)", () => {
    const result = tryParsePatchMarkerBody({
      ...VALID_PATCH_BASE,
      addReply: { text: "reply", author: "agent\ninjected" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/author/i);
    }
  });

  it("rejects addReply.author containing '\\r' (carriage return)", () => {
    const result = tryParsePatchMarkerBody({
      ...VALID_PATCH_BASE,
      addReply: { text: "reply", author: "agent\rinjected" },
    });
    expect(result.ok).toBe(false);
  });

  it("accepts a valid addReply with all optional fields set to good values", () => {
    const result = tryParsePatchMarkerBody({
      ...VALID_PATCH_BASE,
      addReply: {
        text: "LGTM",
        author: "research-agent",
        principalKind: "agent",
        principalId: "01ABCDE",
      },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.addReply?.author).toBe("research-agent");
      expect(result.value.addReply?.principalKind).toBe("agent");
      expect(result.value.addReply?.principalId).toBe("01ABCDE");
    }
  });

  it("accepts a minimal valid addReply (text only)", () => {
    const result = tryParsePatchMarkerBody({
      ...VALID_PATCH_BASE,
      addReply: { text: "Looks good." },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.addReply?.text).toBe("Looks good.");
    }
  });
});

// ---------------------------------------------------------------------------
// action (accept/reject) negative and positive cases
// ---------------------------------------------------------------------------

describe("tryParsePatchMarkerBody — action (accept/reject)", () => {
  it("parses { baseVersionId, action: 'accept' }", () => {
    const result = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, action: "accept" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.action).toBe("accept");
    }
  });

  it("parses { baseVersionId, action: 'reject' }", () => {
    const result = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, action: "reject" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.action).toBe("reject");
    }
  });

  it("rejects an invalid action string", () => {
    const result = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, action: "approve" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/action/i);
    }
  });

  it("rejects action combined with status", () => {
    const result = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, action: "accept", status: "resolved" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/action/i);
    }
  });

  it("rejects action combined with addReply", () => {
    const result = tryParsePatchMarkerBody({
      ...VALID_PATCH_BASE,
      action: "accept",
      addReply: { text: "hi" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/action/i);
    }
  });

  it("rejects a body with only baseVersionId (at-least-one rule)", () => {
    const result = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/at least one/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #1171: an optional reject reason on the decision PATCH
// ---------------------------------------------------------------------------

describe("tryParsePatchMarkerBody — reject reason (#1171)", () => {
  it("parses a reject with a trimmed reason", () => {
    const result = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, action: "reject", reason: "  Out of scope for v1 " });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.action).toBe("reject");
      expect(result.value.reason).toBe("Out of scope for v1");
    }
  });

  it("accepts a whitespace-only reason and treats it as absent", () => {
    const result = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, action: "reject", reason: " \n\t " });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual({ ...VALID_PATCH_BASE, action: "reject" });
      expect(result.value).not.toHaveProperty("reason");
    }
  });

  it("accepts a reason exactly at the 1000-character cap", () => {
    const result = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, action: "reject", reason: "x".repeat(1000) });
    expect(result.ok).toBe(true);
  });

  it.each([
    ["a non-string reason", { action: "reject", reason: 42 }, /reason/],
    ["a null reason", { action: "reject", reason: null }, /reason/],
    ["an over-cap reason", { action: "reject", reason: "x".repeat(1001) }, /reason/],
    ["a reason with accept", { action: "accept", reason: "because" }, /only to reject/],
    ["a reason without action", { reason: "because" }, /requires/],
    ["a reason with a status change", { status: "resolved", reason: "because" }, /requires/],
  ])("refuses %s", (_label, extra, pattern) => {
    const result = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, ...extra });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(pattern);
  });

  it("a whitespace-only reason is absent everywhere, as on the MCP door", () => {
    const accept = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, action: "accept", reason: "  " });
    expect(accept.ok).toBe(true);
    if (accept.ok) expect(accept.value).toEqual({ ...VALID_PATCH_BASE, action: "accept" });
    // Absent, so a body with nothing else still fails the at-least-one rule.
    const alone = tryParsePatchMarkerBody({ ...VALID_PATCH_BASE, reason: " " });
    expect(alone.ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Issue #469: approval_request payload.dueDate — the HTTP door refuses a
// malformed due date (400) rather than storing one the reader would degrade.
// ---------------------------------------------------------------------------

describe("tryParseAddMarkerBody — approval_request dueDate", () => {
  const ASK = {
    baseVersionId: "abc123",
    type: "approval_request",
    anchor: { quote: "", spliceByteOffset: 0 },
    assignedTo: { name: "Priya", principalId: "p-priya" },
  } as const;

  it("accepts a calendar-date dueDate and keeps it on the payload", () => {
    const result = tryParseAddMarkerBody({ ...ASK, payload: { note: "x", dueDate: "2026-10-01" } });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.payload).toEqual({ note: "x", dueDate: "2026-10-01" });
  });

  it("rejects a dueDate that is not a real day", () => {
    for (const dueDate of ["2026-02-30", "Thursday", "2026-10-01T00:00:00Z"]) {
      const result = tryParseAddMarkerBody({ ...ASK, payload: { dueDate } });
      expect(result.ok, dueDate).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/dueDate/);
    }
  });
});
