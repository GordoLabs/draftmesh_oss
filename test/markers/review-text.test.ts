import { describe, it, expect } from "vitest";
import {
  composeChoiceAnswer,
  normalizeRejectReason,
  SUGGESTION_REJECT_REASON_MAX,
} from "@draftmesh/contracts";

// Issues #1173 (a choice answer's "because…" line) and #1171 (a reject reason).

describe("composeChoiceAnswer", () => {
  it("returns the label alone when because is absent or blank", () => {
    expect(composeChoiceAnswer("Slips — new date below")).toBe("Slips — new date below");
    expect(composeChoiceAnswer("Slips — new date below", "")).toBe("Slips — new date below");
    expect(composeChoiceAnswer("Slips — new date below", "  \n\t ")).toBe("Slips — new date below");
  });

  it("puts the trimmed line after a blank line, keeping the label as the exact first line", () => {
    const text = composeChoiceAnswer("Slips — new date below", "  Dec 1  ");
    expect(text).toBe("Slips — new date below\n\nDec 1");
    expect(text.split("\n")[0]).toBe("Slips — new date below");
  });

  it("keeps a multi-line because intact (only the outer whitespace is trimmed)", () => {
    expect(composeChoiceAnswer("Yes", "\nfirst\nsecond\n")).toBe("Yes\n\nfirst\nsecond");
  });
});

describe("normalizeRejectReason", () => {
  it("treats undefined and blank as absent", () => {
    expect(normalizeRejectReason(undefined)).toEqual({ ok: true });
    expect(normalizeRejectReason("")).toEqual({ ok: true });
    expect(normalizeRejectReason("   \n ")).toEqual({ ok: true });
  });

  it("refuses a non-string", () => {
    for (const raw of [null, 42, true, {}, ["x"]]) {
      const out = normalizeRejectReason(raw);
      expect(out.ok).toBe(false);
    }
  });

  it("trims and keeps a reason within the cap", () => {
    expect(normalizeRejectReason("  Out of scope for v1 ")).toEqual({ ok: true, value: "Out of scope for v1" });
    const atCap = "x".repeat(SUGGESTION_REJECT_REASON_MAX);
    expect(normalizeRejectReason(atCap)).toEqual({ ok: true, value: atCap });
    // The cap applies after trimming.
    expect(normalizeRejectReason(`  ${atCap}  `)).toEqual({ ok: true, value: atCap });
  });

  it("refuses a reason over the cap", () => {
    const out = normalizeRejectReason("x".repeat(SUGGESTION_REJECT_REASON_MAX + 1));
    expect(out.ok).toBe(false);
  });

  it("caps at 1000 characters", () => {
    expect(SUGGESTION_REJECT_REASON_MAX).toBe(1000);
  });
});
