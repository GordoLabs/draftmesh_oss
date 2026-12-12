// ---------------------------------------------------------------------------
// `approvalReviewerKey` / `standingApprovals` — one live decision per reviewer
// (issue #276, spec D1/D3). The engine supersedes on write and every surface
// collapses on read through these two functions, so the rule is pinned once.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import type { Annotation } from "../src/markers/types.js";
import { approvalReviewerKey, guestIdFromPrincipalId, standingApprovals } from "../src/reviewer-key.js";

const LINK_A = "01J9Z7Q8W4K3N2M1P0V9X8Y7Z6";
const LINK_B = "01J9Z7Q8W4K3N2M1P0V9X8Y7Z5";

let seq = 0;
function approval(opts: {
  principalId?: string;
  decision?: "approved" | "changes_requested";
  timestamp?: string;
  id?: string;
}): Annotation {
  seq += 1;
  return {
    type: "approval",
    id: opts.id ?? `a-${seq}`,
    author: "Someone",
    ...(opts.principalId !== undefined ? { principalId: opts.principalId } : {}),
    ...(opts.timestamp !== undefined ? { timestamp: opts.timestamp } : {}),
    status: "open",
    replies: [],
    payload: { decision: opts.decision ?? "approved", contentHash: "sha256:x" },
    spliceByteOffset: seq,
  };
}

describe("approvalReviewerKey", () => {
  it("keys a guest stamp by its LINK, whatever the session nonce", () => {
    expect(approvalReviewerKey(`gl_${LINK_A}_abcdefgh`)).toBe(`guest:${LINK_A}`);
    expect(approvalReviewerKey(`gl_${LINK_A}_ZZZZZZZZ`)).toBe(`guest:${LINK_A}`);
    expect(approvalReviewerKey(`gl_${LINK_B}_abcdefgh`)).toBe(`guest:${LINK_B}`);
  });

  it("keys a member stamp by the exact principal id — no alias widening", () => {
    expect(approvalReviewerKey("p1")).toBe("p:p1");
    expect(approvalReviewerKey("user_01ABC")).toBe("p:user_01ABC");
    expect(approvalReviewerKey("p1")).not.toBe(approvalReviewerKey("P1"));
  });

  it("is null for an absent, empty, or malformed guest stamp", () => {
    expect(approvalReviewerKey(undefined)).toBeNull();
    expect(approvalReviewerKey(null)).toBeNull();
    expect(approvalReviewerKey("")).toBeNull();
    expect(approvalReviewerKey("gl_short_nonce")).toBeNull();
    expect(approvalReviewerKey(`gl_${LINK_A}`)).toBeNull();
  });

  it("guestIdFromPrincipalId recovers a 26-char guest id and refuses anything else", () => {
    expect(guestIdFromPrincipalId(`gl_${LINK_A}_nonce123`)).toBe(LINK_A);
    expect(guestIdFromPrincipalId(`gl_${LINK_A}`)).toBeNull();
    expect(guestIdFromPrincipalId("gl_abc_def")).toBeNull();
    expect(guestIdFromPrincipalId("p1")).toBeNull();
    expect(guestIdFromPrincipalId(undefined)).toBeNull();
  });
});

describe("standingApprovals", () => {
  it("keeps the newest decision per reviewer and drops the rest", () => {
    const older = approval({ principalId: "p1", decision: "changes_requested", timestamp: "2026-09-13T10:00:00Z" });
    const newer = approval({ principalId: "p1", decision: "approved", timestamp: "2026-09-13T11:00:00Z" });
    const other = approval({ principalId: "p2", decision: "changes_requested", timestamp: "2026-09-13T09:00:00Z" });
    expect(standingApprovals([older, other, newer])).toEqual([other, newer]);
  });

  it("collapses a guest link's decisions across two session nonces", () => {
    const first = approval({ principalId: `gl_${LINK_A}_sessionA1`, decision: "changes_requested", timestamp: "2026-09-13T10:00:00Z" });
    const second = approval({ principalId: `gl_${LINK_A}_sessionB2`, decision: "approved", timestamp: "2026-09-13T12:00:00Z" });
    const otherLink = approval({ principalId: `gl_${LINK_B}_sessionC3`, decision: "approved", timestamp: "2026-09-13T11:00:00Z" });
    expect(standingApprovals([first, otherLink, second])).toEqual([otherLink, second]);
  });

  it("returns standing markers in DOCUMENT order, not decision order", () => {
    const late = approval({ principalId: "p1", timestamp: "2026-09-13T12:00:00Z" });
    const early = approval({ principalId: "p2", timestamp: "2026-09-13T08:00:00Z" });
    expect(standingApprovals([late, early])).toEqual([late, early]);
  });

  it("a timestamp tie goes to the later marker in document order; an unparseable timestamp sorts oldest", () => {
    const a = approval({ principalId: "p1", decision: "changes_requested", timestamp: "2026-09-13T10:00:00Z" });
    const b = approval({ principalId: "p1", decision: "approved", timestamp: "2026-09-13T10:00:00Z" });
    expect(standingApprovals([a, b])).toEqual([b]);
    const dated = approval({ principalId: "p3", decision: "approved", timestamp: "2026-09-13T10:00:00Z" });
    const undated = approval({ principalId: "p3", decision: "changes_requested" });
    expect(standingApprovals([dated, undated])).toEqual([dated]);
    expect(standingApprovals([undated, dated])).toEqual([dated]);
  });

  it("keeps every key-less (unstamped) approval as its own record", () => {
    const one = approval({ decision: "approved", timestamp: "2026-09-13T10:00:00Z" });
    const two = approval({ decision: "changes_requested", timestamp: "2026-09-13T11:00:00Z" });
    const stamped = approval({ principalId: "p1" });
    expect(standingApprovals([one, stamped, two])).toEqual([one, stamped, two]);
  });

  it("ignores non-approval markers and never invents one", () => {
    const request: Annotation = {
      type: "approval_request",
      id: "r-1",
      author: "Dana",
      principalId: "p1",
      status: "open",
      replies: [],
      payload: {},
      spliceByteOffset: 0,
    };
    const comment: Annotation = {
      type: "comment",
      id: "c-1",
      author: "Dana",
      principalId: "p1",
      status: "open",
      replies: [],
      payload: { text: "hi" },
      spliceByteOffset: 1,
    };
    expect(standingApprovals([request, comment])).toEqual([]);
    const mine = approval({ principalId: "p1" });
    expect(standingApprovals([request, mine, comment])).toEqual([mine]);
  });
});
