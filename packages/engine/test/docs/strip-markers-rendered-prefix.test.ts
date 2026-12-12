import { describe, expect, it } from "vitest";
import {
  htmlNodeRanges,
  listItemSpans,
  renderedMarkdownPrefix,
  rootBlockSpans,
} from "../../src/docs/strip-markers.js";

describe("renderer-facing Markdown prefix offsets", () => {
  it("keeps BOM document spans in raw coordinates", () => {
    const source = "\uFEFF# Hi\n\n- one\n- two\n\n<!-- note -->";
    expect(renderedMarkdownPrefix(source)).toEqual({
      bomEnd: 1,
      contentStart: 1,
    });

    expect(rootBlockSpans(source)).toEqual([
      { type: "heading", start: source.indexOf("# Hi"), end: source.indexOf("# Hi") + 4 },
      {
        type: "list",
        start: source.indexOf("- one"),
        end: source.indexOf("- two") + "- two".length,
      },
      {
        type: "html",
        start: source.indexOf("<!-- note -->"),
        end: source.length,
      },
    ]);
    expect(listItemSpans(source)).toEqual([
      { start: source.indexOf("- one"), end: source.indexOf("- one") + "- one".length },
      { start: source.indexOf("- two"), end: source.indexOf("- two") + "- two".length },
    ]);
    expect(htmlNodeRanges(source)).toEqual([
      { start: source.indexOf("<!-- note -->"), end: source.length },
    ]);
  });

  it("supports empty frontmatter after a BOM and uses its first closing fence", () => {
    const source = "\uFEFF---\n---\n# Hi\n\n- one\n\n<!-- note -->";
    const frontmatterEnd = source.indexOf("---", 4) + 3;
    expect(renderedMarkdownPrefix(source)).toEqual({
      bomEnd: 1,
      frontmatterEnd,
      contentStart: frontmatterEnd,
    });

    expect(rootBlockSpans(source).map((block) => [block.type, block.start])).toEqual([
      ["heading", source.indexOf("# Hi")],
      ["list", source.indexOf("- one")],
      ["html", source.indexOf("<!-- note -->")],
    ]);
    expect(listItemSpans(source)).toEqual([
      { start: source.indexOf("- one"), end: source.indexOf("- one") + "- one".length },
    ]);
    expect(htmlNodeRanges(source)).toEqual([
      { start: source.indexOf("<!-- note -->"), end: source.length },
    ]);
  });

  it("does not backtrack an empty frontmatter boundary to a later fence", () => {
    const source = "---\n---\na\n---";
    const firstCloseEnd = source.indexOf("---", 4) + 3;
    expect(renderedMarkdownPrefix(source)).toEqual({
      bomEnd: 0,
      frontmatterEnd: firstCloseEnd,
      contentStart: firstCloseEnd,
    });
    expect(rootBlockSpans(source)).toEqual([
      { type: "heading", start: source.indexOf("a"), end: source.length },
    ]);
  });

  it("keeps CRLF frontmatter and following block offsets in raw coordinates", () => {
    const source = "\uFEFF---\r\n---\r\n- one\r\n\r\n<!-- note -->";
    const frontmatterEnd = source.indexOf("---", 4) + 3;
    expect(renderedMarkdownPrefix(source)).toEqual({
      bomEnd: 1,
      frontmatterEnd,
      contentStart: frontmatterEnd,
    });
    expect(rootBlockSpans(source).map((block) => [block.type, block.start])).toEqual([
      ["list", source.indexOf("- one")],
      ["html", source.indexOf("<!-- note -->")],
    ]);
    expect(listItemSpans(source)).toEqual([
      { start: source.indexOf("- one"), end: source.indexOf("- one") + "- one".length },
    ]);
    expect(htmlNodeRanges(source)).toEqual([
      { start: source.indexOf("<!-- note -->"), end: source.length },
    ]);
  });

  it("leaves no rendered blocks for empty frontmatter followed only by whitespace", () => {
    const source = "---\n---\n   ";
    expect(renderedMarkdownPrefix(source).frontmatterEnd).toBe(source.indexOf("---", 4) + 3);
    expect(rootBlockSpans(source)).toEqual([]);
    expect(listItemSpans(source)).toEqual([]);
    expect(htmlNodeRanges(source)).toEqual([]);
  });
});
