// ---------------------------------------------------------------------------
// `signoffStanding` — the ONE aggregate rule DraftMesh applies to sign-offs
// (ADR-008 Amendment 2026-09-06 §B): a decision recorded from outside the
// owning organization never stands alone. Every surface that says "awaiting
// an internal sign-off" — the toolbar, the reviewer strip, the guest page —
// derives it from this helper, so its four cases are pinned once, here.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { signoffStanding } from "../src/signoff-standing.js";

const internal = (decision: "approved" | "changes_requested") => ({ decision, external: false });
const external = (decision: "approved" | "changes_requested") => ({ decision, external: true });
const reviewer = (decision: "approved" | "changes_requested") => ({ decision, external: false, reviewer: true });

describe("signoffStanding", () => {
  it("a stale internal approval cannot endorse current external approvals", () => {
    expect(signoffStanding([{ ...internal("approved"), stale: true }, external("approved")])).toBe("awaiting_internal");
    expect(signoffStanding([{ ...internal("approved"), stale: true }])).toBe("none");
  });
  it("is 'none' with no approvals at all, or only requests for changes", () => {
    expect(signoffStanding([])).toBe("none");
    expect(signoffStanding([internal("changes_requested"), external("changes_requested")])).toBe("none");
  });

  it("an internal approval stands — alone or beside external ones", () => {
    expect(signoffStanding([internal("approved")])).toBe("approved");
    expect(signoffStanding([external("approved"), internal("approved")])).toBe("approved");
    expect(signoffStanding([internal("approved"), external("changes_requested")])).toBe("approved");
  });

  it("external approvals alone are 'awaiting_internal', however many there are", () => {
    expect(signoffStanding([external("approved")])).toBe("awaiting_internal");
    expect(signoffStanding([external("approved"), external("approved")])).toBe("awaiting_internal");
  });

  it("an internal request for changes does not satisfy the internal-approval requirement", () => {
    expect(signoffStanding([external("approved"), internal("changes_requested")])).toBe("awaiting_internal");
  });

  // Issue #887 spec D10.1: "an author must approve". A reviewer-stamped
  // approval is recorded but never approves on its own.
  describe("reviewer seats (D10.1)", () => {
    it("author-only approval is 'approved'", () => {
      expect(signoffStanding([internal("approved")])).toBe("approved");
    });

    it("reviewer-only approval is 'awaiting_author', however many reviewers", () => {
      expect(signoffStanding([reviewer("approved")])).toBe("awaiting_author");
      expect(signoffStanding([reviewer("approved"), reviewer("approved")])).toBe("awaiting_author");
    });

    it("reviewer + external approval is 'awaiting_author' (reviewer outranks external-only)", () => {
      expect(signoffStanding([reviewer("approved"), external("approved")])).toBe("awaiting_author");
      expect(signoffStanding([external("approved"), reviewer("approved")])).toBe("awaiting_author");
    });

    it("an external reviewer-stamped approval is 'awaiting_author' too", () => {
      expect(signoffStanding([{ decision: "approved" as const, external: true, reviewer: true }])).toBe("awaiting_author");
    });

    it("external-only approval is still 'awaiting_internal'", () => {
      expect(signoffStanding([external("approved")])).toBe("awaiting_internal");
    });

    it("author + reviewer is 'approved' in either order", () => {
      expect(signoffStanding([internal("approved"), reviewer("approved")])).toBe("approved");
      expect(signoffStanding([reviewer("approved"), internal("approved")])).toBe("approved");
      expect(signoffStanding([reviewer("approved"), external("approved"), internal("approved")])).toBe("approved");
    });

    it("a stale author approval beside a fresh reviewer approval is 'awaiting_author'", () => {
      expect(signoffStanding([{ ...internal("approved"), stale: true }, reviewer("approved")])).toBe("awaiting_author");
      expect(signoffStanding([reviewer("approved"), { ...internal("approved"), stale: true }])).toBe("awaiting_author");
    });

    it("a stale reviewer approval counts for nothing", () => {
      expect(signoffStanding([{ ...reviewer("approved"), stale: true }])).toBe("none");
      expect(signoffStanding([{ ...reviewer("approved"), stale: true }, external("approved")])).toBe("awaiting_internal");
    });

    it("changes_requested only — reviewer, author or external — is 'none'", () => {
      expect(signoffStanding([reviewer("changes_requested")])).toBe("none");
      expect(signoffStanding([reviewer("changes_requested"), internal("changes_requested"), external("changes_requested")])).toBe("none");
    });

    it("a reviewer's request for changes does not block an author's approval", () => {
      expect(signoffStanding([internal("approved"), reviewer("changes_requested")])).toBe("approved");
    });

    it("an explicit reviewer:false is an author's approval", () => {
      expect(signoffStanding([{ decision: "approved" as const, external: false, reviewer: false }])).toBe("approved");
    });

    it("empty is 'none'", () => {
      expect(signoffStanding([])).toBe("none");
    });
  });
});
