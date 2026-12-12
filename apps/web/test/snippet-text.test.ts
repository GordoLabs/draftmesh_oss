// Markdown → the one line of prose a phone card shows (epic #406 Phase 2).
//
// The case that matters most is the ORDER: fences have to go before the inline
// strip, because the inline strip eats backtick and tilde runs and would leave
// a code block's contents behind as prose.

import { describe, expect, it } from "vitest";
import { SNIPPET_MAX, clampSnippet, snippetPlainText } from "../src/inbox/snippet-text";

describe("snippetPlainText", () => {
  it("removes a fenced code block whole, keeping the prose around it", () => {
    const raw = ["Before the block.", "```ts", "const x = 1;", "```", "After the block."].join("\n");
    expect(snippetPlainText(raw)).toBe("Before the block. After the block.");
  });

  it("removes a tilde fence too", () => {
    const raw = ["Intro.", "~~~", "raw ~~ stuff", "~~~", "Outro."].join("\n");
    expect(snippetPlainText(raw)).toBe("Intro. Outro.");
  });

  it("does not let a longer inner fence close the block early", () => {
    const raw = ["A.", "````", "```", "still code", "````", "B."].join("\n");
    expect(snippetPlainText(raw)).toBe("A. B.");
  });

  it("does not let an info string close the block", () => {
    const raw = ["A.", "```", "code", "``` js", "more code", "```", "B."].join("\n");
    expect(snippetPlainText(raw)).toBe("A. B.");
  });

  it("drops the rest of the string on an unclosed fence", () => {
    const raw = ["Readable prose.", "```sh", "rm -rf /tmp/x"].join("\n");
    expect(snippetPlainText(raw)).toBe("Readable prose.");
  });

  it("strips inline markdown, block prefixes and marker bytes", () => {
    const raw = [
      "# The **big** heading",
      "",
      "- a [linked](https://example.com) item <!-- @draftmesh{\"id\":\"c-1\"} -->",
      "> quoted `code` span",
    ].join("\n");
    expect(snippetPlainText(raw)).toBe("The big heading a linked item quoted code span");
  });

  it("reads a table row line as its cells (#1294)", () => {
    const shown = snippetPlainText("| Boss wall at port | 2.60 mm | | **TBD** |");
    expect(shown).toContain("Boss wall at port · 2.60 mm · TBD");
    expect(shown).not.toContain("|");
    expect(shown).not.toContain("**");
  });

  it("keeps the pipes of a comment body that is prose, not a table (#1294)", () => {
    expect(snippetPlainText("try `ls | grep foo | wc -l` here")).toBe("try ls | grep foo | wc -l here");
    expect(snippetPlainText("- Free | Team | Enterprise")).toBe("Free | Team | Enterprise");
  });

  it("collapses whitespace and trims", () => {
    expect(snippetPlainText("  lots\n\n\tof   space  ")).toBe("lots of space");
  });

  it("returns an empty string for empty input", () => {
    expect(snippetPlainText("")).toBe("");
    expect(snippetPlainText("\n\n```\nonly code\n```\n")).toBe("");
  });
});

describe("clampSnippet", () => {
  it("leaves a short snippet alone", () => {
    expect(clampSnippet("short enough", 40)).toBe("short enough");
    expect(clampSnippet("exactly ten", 11)).toBe("exactly ten");
  });

  it("cuts on a word boundary and appends an ellipsis inside the budget", () => {
    const out = clampSnippet("one two three four five", 14);
    expect(out).toBe("one two three…");
    expect(out.length).toBeLessThanOrEqual(14);
  });

  it("hard-cuts a single token longer than the budget", () => {
    const out = clampSnippet("aaaaaaaaaaaaaaaaaaaa", 8);
    expect(out).toBe("aaaaaaa…");
    expect(out.length).toBe(8);
  });

  it("defaults to SNIPPET_MAX", () => {
    expect(SNIPPET_MAX).toBe(180);
    const long = "word ".repeat(100).trim();
    const out = clampSnippet(long);
    expect(out.length).toBeLessThanOrEqual(SNIPPET_MAX);
    expect(out.endsWith("…")).toBe(true);
  });

  it("refuses a non-positive budget rather than returning a bare ellipsis", () => {
    expect(clampSnippet("anything", 0)).toBe("");
  });
});
