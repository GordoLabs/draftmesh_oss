import { describe, it, expect } from "vitest";
import { inferSuggestionOp } from "../../src/editor/suggestion-op";

describe("inferSuggestionOp", () => {
  it("returns null when the edited text is unchanged from the original", () => {
    expect(inferSuggestionOp("ship by Q3", "ship by Q3")).toBeNull();
  });

  it("returns a delete op when the edited text is whitespace-only", () => {
    expect(inferSuggestionOp("ship by Q3", "   \n\t ")).toEqual({ op: "delete" });
  });

  it("returns a delete op when the edited text is empty", () => {
    expect(inferSuggestionOp("ship by Q3", "")).toEqual({ op: "delete" });
  });

  it("returns a replace op with the exact edited bytes, no trimming", () => {
    expect(inferSuggestionOp("ship by Q3", "  ship by Q4  ")).toEqual({
      op: "replace",
      replacement: "  ship by Q4  ",
    });
  });

  it("preserves internal whitespace exactly in the replacement", () => {
    const edited = "ship\n\nby   Q4";
    expect(inferSuggestionOp("ship by Q3", edited)).toEqual({ op: "replace", replacement: edited });
  });

  it("returns replace for non-empty edited text even when original is empty", () => {
    expect(inferSuggestionOp("", "new text")).toEqual({ op: "replace", replacement: "new text" });
  });
});
