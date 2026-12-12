import { describe, expect, it } from "vitest";
import { documentWantsWideCanvas } from "../src/ui/wide-canvas";

describe("documentWantsWideCanvas (#1276)", () => {
  it("is true for a GFM table, with or without edge pipes and alignment colons", () => {
    expect(documentWantsWideCanvas("# T\n\n| a | b |\n|---|---|\n| 1 | 2 |\n")).toBe(true);
    expect(documentWantsWideCanvas("a | b\n--- | ---\n1 | 2\n")).toBe(true);
    expect(documentWantsWideCanvas("| a | b | c |\n| :-- | :-: | --: |\n")).toBe(true);
    expect(documentWantsWideCanvas("intro\n\n   |-|-|\n")).toBe(true);
  });

  it("is false for prose, thematic breaks, setext headings and one-column tables", () => {
    expect(documentWantsWideCanvas("")).toBe(false);
    expect(documentWantsWideCanvas("# Doc\n\nSome prose.\n")).toBe(false);
    expect(documentWantsWideCanvas("Title\n---\n\ntext\n\n---\n\n- - -\n")).toBe(false);
    expect(documentWantsWideCanvas("| a |\n| --- |\n| 1 |\n")).toBe(false);
    expect(documentWantsWideCanvas("a | b, with a pipe in prose\n")).toBe(false);
  });

  it("ignores a delimiter-looking row indented as a code block", () => {
    expect(documentWantsWideCanvas("text\n\n    |---|---|\n")).toBe(false);
  });
});
