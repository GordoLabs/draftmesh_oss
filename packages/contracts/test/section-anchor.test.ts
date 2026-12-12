import { describe, expect, it } from "vitest";
import {
  headingDisplayTextAtOffset,
  headingTextAtOffset,
  listSectionHeadings,
  resolveSectionAnchor,
  slugForHeadingAtOffset,
  type SectionAnchor,
} from "../src/markers/section-anchor.js";

// ---------------------------------------------------------------------------
// kind: "heading"
// ---------------------------------------------------------------------------

describe("resolveSectionAnchor — heading", () => {
  it("resolves an exact slug match to the section range up to the next same-level heading", () => {
    const source = "# Intro\ntext1\n\n## Foo\ntext2\n\n## Bar\ntext3\n";
    const anchor: SectionAnchor = { kind: "heading", slug: "foo", quote: "## Foo" };
    const result = resolveSectionAnchor(source, anchor);
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.approximate).toBe(false);
    expect(source.slice(result.start, result.start + 5)).toBe("## Fo");
    expect(source.slice(result.start, result.end)).toBe("## Foo\ntext2\n\n");
  });

  it("resolves a section to end-of-doc when it is the last heading", () => {
    const source = "# Intro\ntext1\n\n## Last\ntext2\n";
    const anchor: SectionAnchor = { kind: "heading", slug: "last", quote: null };
    const result = resolveSectionAnchor(source, anchor);
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.end).toBe(source.length);
  });

  it("disambiguates duplicate heading text using rehype-slug's -1 suffix convention", () => {
    const source = "# Intro\n## Foo\ntext-first\n\n## Foo\ntext-second\n";
    const anchorFirst: SectionAnchor = { kind: "heading", slug: "foo", quote: null };
    const anchorSecond: SectionAnchor = { kind: "heading", slug: "foo-1", quote: null };

    const resultFirst = resolveSectionAnchor(source, anchorFirst);
    const resultSecond = resolveSectionAnchor(source, anchorSecond);

    expect(resultFirst.status).toBe("resolved");
    expect(resultSecond.status).toBe("resolved");
    if (resultFirst.status !== "resolved" || resultSecond.status !== "resolved") return;

    expect(source.slice(resultFirst.start, resultFirst.end)).toContain("text-first");
    expect(source.slice(resultSecond.start, resultSecond.end)).toContain("text-second");
  });

  it("falls back to the quote when the heading slug is gone but the heading text survives elsewhere", () => {
    const source = "Some intro.\n\nRenamed Section still has this exact quote text nearby.\n";
    const anchor: SectionAnchor = {
      kind: "heading",
      slug: "old-heading-name",
      quote: "this exact quote text",
    };
    const result = resolveSectionAnchor(source, anchor);
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.approximate).toBe(false);
    expect(source.slice(result.start, result.end)).toBe("this exact quote text");
  });

  it("returns unresolved when neither the slug nor the fallback quote survive", () => {
    const source = "Completely different content now, nothing recognizable remains.\n";
    const anchor: SectionAnchor = {
      kind: "heading",
      slug: "old-heading-name",
      quote: "this quote text is gone entirely and does not survive",
    };
    const result = resolveSectionAnchor(source, anchor);
    expect(result.status).toBe("unresolved");
  });

  it("returns unresolved when the slug is gone and there is no fallback quote", () => {
    const source = "# Something Else\ntext\n";
    const anchor: SectionAnchor = { kind: "heading", slug: "vanished", quote: null };
    const result = resolveSectionAnchor(source, anchor);
    expect(result.status).toBe("unresolved");
  });
});

// ---------------------------------------------------------------------------
// kind: "quote"
// ---------------------------------------------------------------------------

describe("resolveSectionAnchor — quote", () => {
  it("resolves an exact quote match", () => {
    const source = "Paragraph one.\n\nThe quick brown fox jumps.\n";
    const anchor: SectionAnchor = { kind: "quote", quote: "quick brown fox" };
    const result = resolveSectionAnchor(source, anchor);
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.approximate).toBe(false);
    expect(source.slice(result.start, result.end)).toBe("quick brown fox");
  });

  it("resolves with approximate:true when only a partial (eroded) span survives", () => {
    const original =
      "This block has a fairly long sentence that will be partially edited later on.";
    const edited =
      "This block has a totally different long sentence that will be partially edited later on.";
    const anchor: SectionAnchor = { kind: "quote", quote: original };
    const result = resolveSectionAnchor(edited, anchor);
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.approximate).toBe(true);
    expect(edited.slice(result.start, result.end).length).toBeGreaterThan(0);
    expect(edited.slice(result.start, result.end).length).toBeLessThan(original.length);
  });

  it("returns unresolved when the quoted block was edited away entirely", () => {
    const source = "Nothing here resembles the original text at all.";
    const anchor: SectionAnchor = {
      kind: "quote",
      quote: "this specific phrase does not exist anywhere in the source",
    };
    const result = resolveSectionAnchor(source, anchor);
    expect(result.status).toBe("unresolved");
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe("resolveSectionAnchor — edge cases", () => {
  it("returns unresolved for an empty document with a heading anchor", () => {
    const anchor: SectionAnchor = { kind: "heading", slug: "anything", quote: null };
    expect(resolveSectionAnchor("", anchor)).toEqual({ status: "unresolved" });
  });

  it("returns unresolved for an empty document with a quote anchor", () => {
    const anchor: SectionAnchor = { kind: "quote", quote: "anything" };
    expect(resolveSectionAnchor("", anchor)).toEqual({ status: "unresolved" });
  });

  it("does not throw on malformed/empty quote input", () => {
    const anchor: SectionAnchor = { kind: "quote", quote: "" };
    expect(() => resolveSectionAnchor("some source text", anchor)).not.toThrow();
    expect(resolveSectionAnchor("some source text", anchor)).toEqual({ status: "unresolved" });
  });
});

// ---------------------------------------------------------------------------
// headingTextAtOffset (issue #180)
//
// The consume-side name lookup: exact start-offset match over the SAME
// findHeadings scan the slug mint and the resolver run. It must agree with
// resolveSectionAnchor about what counts as a heading (fences and comment
// regions excluded), and must never invent a heading for a non-heading offset.
// ---------------------------------------------------------------------------

describe("headingTextAtOffset", () => {
  it("returns the stripped heading text at an exact heading line start", () => {
    const source = "# Intro\ntext\n\n## Plain Title\nbody\n";
    const offset = source.indexOf("## Plain Title");
    expect(headingTextAtOffset(source, offset)).toBe("Plain Title");
  });

  it("strips inline markdown link syntax from the heading text", () => {
    const source = "# Intro\n\n## See [docs](https://x)\nbody\n";
    const offset = source.indexOf("## See [docs](https://x)");
    expect(headingTextAtOffset(source, offset)).toBe("See docs");
  });

  it("leaves an autolink's angle-bracket form intact (no autolink rule in the stripper)", () => {
    const source = "## See <https://example.com>\nbody\n";
    const offset = source.indexOf("## See");
    // stripInlineMarkdown only unwraps code spans, images, inline links and
    // emphasis — `<...>` autolinks pass through verbatim.
    expect(headingTextAtOffset(source, offset)).toBe("See <https://example.com>");
  });

  it("returns the emphasis-stripped text for a decorated heading", () => {
    const source = "## **Bold** and `code`\nbody\n";
    expect(headingTextAtOffset(source, 0)).toBe("Bold and code");
  });

  it("returns an empty string — not null — for an image-only title", () => {
    const source = "# Intro\n\n## ![](x.png)\nbody\n";
    const offset = source.indexOf("## ![](x.png)");
    const text = headingTextAtOffset(source, offset);
    expect(text).toBe("");
    expect(text).not.toBeNull();
  });

  it("returns null for a non-heading offset", () => {
    const source = "# Intro\nplain paragraph text\n\n## Foo\nbody\n";
    expect(headingTextAtOffset(source, source.indexOf("plain paragraph text"))).toBeNull();
  });

  it("returns null for a mid-line offset inside a real heading", () => {
    const source = "# Intro\n\n## Foo\nbody\n";
    const start = source.indexOf("## Foo");
    expect(headingTextAtOffset(source, start)).toBe("Foo");
    expect(headingTextAtOffset(source, start + 3)).toBeNull();
  });

  it("returns null for a heading-looking line inside a fenced code block", () => {
    const source = "# Intro\n\n```md\n## Not A Heading\n```\n\n## Real\nbody\n";
    expect(headingTextAtOffset(source, source.indexOf("## Not A Heading"))).toBeNull();
    expect(headingTextAtOffset(source, source.indexOf("## Real"))).toBe("Real");
  });

  it("returns null for a heading-looking line inside an HTML comment region", () => {
    const source = "# Intro\n\n<!--\n## Hidden\n-->\n\n## Visible\nbody\n";
    expect(headingTextAtOffset(source, source.indexOf("## Hidden"))).toBeNull();
    expect(headingTextAtOffset(source, source.indexOf("## Visible"))).toBe("Visible");
  });

  it("resolves each duplicate heading at its own start offset", () => {
    const source = "# Intro\n## Foo\ntext-first\n\n## Foo\ntext-second\n\n## Bar\ntext-third\n";
    const firstStart = source.indexOf("## Foo");
    const secondStart = source.indexOf("## Foo", firstStart + 1);
    expect(secondStart).toBeGreaterThan(firstStart);
    // Unlike the slug mint, the TEXT carries no -1 disambiguation.
    expect(headingTextAtOffset(source, firstStart)).toBe("Foo");
    expect(headingTextAtOffset(source, secondStart)).toBe("Foo");
    expect(headingTextAtOffset(source, source.indexOf("## Bar"))).toBe("Bar");
  });

  it("agrees with resolveSectionAnchor's resolved start for the same heading", () => {
    const source = "# Intro\ntext1\n\n## Foo\ntext2\n\n## Bar\ntext3\n";
    const anchor: SectionAnchor = { kind: "heading", slug: "bar", quote: null };
    const result = resolveSectionAnchor(source, anchor);
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(headingTextAtOffset(source, result.start)).toBe("Bar");
  });

  it("returns null for a non-string source", () => {
    expect(headingTextAtOffset(undefined as unknown as string, 0)).toBeNull();
    expect(headingTextAtOffset(null as unknown as string, 0)).toBeNull();
    expect(headingTextAtOffset(42 as unknown as string, 0)).toBeNull();
  });

  it("returns null for an empty document", () => {
    expect(headingTextAtOffset("", 0)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Issue #161 — setext / blockquoted / list-nested headings
//
// findHeadings was ATX-only, so three shapes a renderer emits a real <hN> for
// could never be named by a fragment. Widening a SHARED
// produce+consume+server contract carries exactly one serious risk —
// over-exposure — so these cases are organised around the two invariants that
// keep it out: legacy slugs never move, and no legacy anchor ever resolves to
// MORE bytes than it did before.
// ---------------------------------------------------------------------------

describe("findHeadings — setext headings (#161)", () => {
  it("recognizes a `===` underline as a level-1 heading starting at the paragraph line", () => {
    // `# After` and not `## After`: a setext `===` heading is LEVEL 1, so only
    // another level-1 heading terminates its section.
    const source = "Setext Title\n===\nbody text\n\n# After\nmore\n";
    const result = resolveSectionAnchor(source, {
      kind: "heading",
      slug: "setext-title",
      quote: null,
    });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.start).toBe(0);
    expect(source.slice(result.start, result.end)).toBe("Setext Title\n===\nbody text\n\n");
  });

  it("recognizes a `---` underline as a level-2 heading", () => {
    const source = "# Doc\n\nSecond One\n---\nbody\n";
    const headings = listSectionHeadings(source);
    expect(headings.map((h) => [h.level, h.text, h.slug])).toEqual([
      [1, "Doc", "doc"],
      [2, "Second One", "second-one"],
    ]);
    expect(headings[1]?.start).toBe(source.indexOf("Second One"));
  });

  it("starts a MULTI-LINE setext heading at the first line of its paragraph", () => {
    const source = "# Doc\n\nMulti line\ncontinued\n---\ntail\n";
    const headings = listSectionHeadings(source);
    expect(headings[1]?.text).toBe("Multi line continued");
    expect(headings[1]?.start).toBe(source.indexOf("Multi line"));
  });

  it("does NOT treat a `---` after a blank line as an underline (it is a thematic break)", () => {
    const source = "Some prose.\n\n---\n\nMore prose.\n";
    expect(listSectionHeadings(source)).toEqual([]);
  });

  it("does NOT treat `***` or `___` as underlines", () => {
    expect(listSectionHeadings("Prose\n***\n")).toEqual([]);
    expect(listSectionHeadings("Prose\n___\n")).toEqual([]);
  });

  it("does NOT read a GFM table's delimiter row as a paragraph under a `---`", () => {
    // The walk-back hazard: if `| --- | --- |` counted as paragraph prose, the
    // trailing `---` would mint an H2 starting at the table header.
    const source = "| Col | Two |\n| --- | --- |\n| a   | b   |\n---\n";
    expect(listSectionHeadings(source)).toEqual([]);
  });

  it("does NOT read a closing code fence as the paragraph under a `---`", () => {
    const source = "# Doc\n\n```\ncode\n```\n---\n";
    expect(listSectionHeadings(source).map((h) => h.text)).toEqual(["Doc"]);
  });

  it("does NOT mint a heading from YAML frontmatter's closing `---`", () => {
    const source = "---\ntitle: Foo\n---\n\n# Real Title\nbody\n";
    expect(listSectionHeadings(source).map((h) => h.text)).toEqual(["Real Title"]);
  });

  it("does NOT mint a setext heading inside a blockquote or a list item", () => {
    expect(listSectionHeadings("> Quoted\n> ---\n")).toEqual([]);
    expect(listSectionHeadings("- Item\n  ---\n")).toEqual([]);
  });

  it("does NOT mint a setext heading from an INDENTED paragraph inside a list item", () => {
    // Adversarial-verify regression. `  Para inside item\n  ---` is a setext
    // heading of the LIST ITEM, but a setext heading is recorded with
    // `containerId: 0`, so recognizing it handed `#para-inside-item` a section
    // running past the list all the way to the next top-level heading —
    // "TOP LEVEL SECRET" below was inside the slice a sharer would have granted.
    const source = "- item\n\n  Para inside item\n  ---\n  more\n\nTOP LEVEL SECRET\n";
    expect(listSectionHeadings(source)).toEqual([]);
    expect(
      resolveSectionAnchor(source, { kind: "heading", slug: "para-inside-item", quote: null })
    ).toEqual({ status: "unresolved" });
  });

  it("does NOT mint a setext heading from a LAZY continuation of a list item or quote", () => {
    // `- item\nPara lazy\n---` renders a list plus a thematic break — no <hN>
    // at all — so minting one here would break renderer parity outright.
    expect(listSectionHeadings("- item\nPara lazy\n---\nafter\n")).toEqual([]);
    expect(listSectionHeadings("> quote\nPara lazy\n---\nafter\n")).toEqual([]);
  });

  it("reads a bare `-` above a paragraph as an UNDERLINE, not an empty list marker", () => {
    // `Foo\n-\nBar\n---` is two setext headings to the renderer. The
    // lazy-continuation guard must not mistake the single-dash underline for
    // the empty list item `LIST_MARKER_RE` also matches, or the second heading
    // vanishes and the parity corpus's single-dash case stops holding.
    expect(listSectionHeadings("Foo\n-\nBar\n---\n").map((h) => h.text)).toEqual(["Foo", "Bar"]);
  });

  it("still mints a top-level setext heading directly after a list or a quote", () => {
    expect(listSectionHeadings("- item\n\nReal Title\n===\nbody\n").map((h) => h.text)).toEqual([
      "Real Title",
    ]);
    expect(listSectionHeadings("> quote\n\nReal Title\n===\nbody\n").map((h) => h.text)).toEqual([
      "Real Title",
    ]);
  });

  it("ignores a setext underline inside a fenced code block", () => {
    const source = "# Doc\n\n```md\nFake Title\n===\n```\n\nReal Title\n===\nbody\n";
    expect(listSectionHeadings(source).map((h) => h.text)).toEqual(["Doc", "Real Title"]);
  });
});

describe("findHeadings — headings inside blockquotes and list items (#161)", () => {
  const DOC = [
    "# Doc",
    "",
    "> ## Quoted Heading",
    "> quoted body",
    "",
    "- ## Listed Heading",
    "  listed body",
    "",
    "trailing prose",
    "",
  ].join("\n");

  it("finds both nested headings at their LINE start (prefix included)", () => {
    const headings = listSectionHeadings(DOC);
    expect(headings.map((h) => [h.level, h.text])).toEqual([
      [1, "Doc"],
      [2, "Quoted Heading"],
      [2, "Listed Heading"],
    ]);
    expect(headings[1]?.start).toBe(DOC.indexOf("> ## Quoted"));
    expect(headings[2]?.start).toBe(DOC.indexOf("- ## Listed"));
  });

  it("reports a distinct, non-zero containerId per container", () => {
    const headings = listSectionHeadings(DOC);
    expect(headings[0]?.containerId).toBe(0);
    expect(headings[1]?.containerId).not.toBe(0);
    expect(headings[2]?.containerId).not.toBe(0);
    expect(headings[1]?.containerId).not.toBe(headings[2]?.containerId);
  });

  it("ends a blockquoted heading's section at the blockquote, not at the next heading", () => {
    const result = resolveSectionAnchor(DOC, {
      kind: "heading",
      slug: "quoted-heading",
      quote: null,
    });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    const slice = DOC.slice(result.start, result.end);
    expect(slice).toBe("> ## Quoted Heading\n> quoted body\n");
    expect(slice).not.toContain("Listed Heading");
    expect(slice).not.toContain("trailing prose");
  });

  it("ends a list-nested heading's section at the list item", () => {
    const result = resolveSectionAnchor(DOC, {
      kind: "heading",
      slug: "listed-heading",
      quote: null,
    });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    const slice = DOC.slice(result.start, result.end);
    expect(slice).toBe("- ## Listed Heading\n  listed body\n");
    expect(slice).not.toContain("trailing prose");
  });

  it("does NOT let a nested heading truncate the top-level section containing it", () => {
    const result = resolveSectionAnchor(DOC, { kind: "heading", slug: "doc", quote: null });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.end).toBe(DOC.length);
    expect(DOC.slice(result.start, result.end)).toContain("trailing prose");
  });

  it("keeps two headings in the SAME blockquote terminating each other", () => {
    const source = "> ## First\n> a\n> ## Second\n> b\n\nafter\n";
    const first = resolveSectionAnchor(source, { kind: "heading", slug: "first", quote: null });
    expect(first.status).toBe("resolved");
    if (first.status !== "resolved") return;
    expect(source.slice(first.start, first.end)).toBe("> ## First\n> a\n");
  });

  it("refuses a nested prefix WIDER than the consumers' 3-char reveal window", () => {
    // Not a markdown rule — MAX_NESTED_HEADING_PREFIX exists because the web
    // app matches a rendered heading's sourcepos start (at the `#`) against the
    // resolver's line start through a fixed 3-character window. Recognizing a
    // wider prefix would mint links whose reveal highlights the PRECEDING
    // heading. Under-recognizing leaves the heading inside its enclosing
    // section, exactly as before #161.
    for (const line of ["> > ## Deep", "10. ## Deep", "  - ## Deep", "- > ## Deep"]) {
      const source = `# Doc\n\n${line}\n  body\n`;
      expect(listSectionHeadings(source).map((h) => h.text)).toEqual(["Doc"]);
    }
  });

  it("confines a NESTED quote's heading to its own depth, not the parent quote", () => {
    // Adversarial-verify regression. The container was the whole contiguous
    // `>` run regardless of depth, so `#inner` resolved through the parent
    // quote's own lines — a slice wider than the section the sharer picked.
    const source = "> public intro\n>> ## Inner\n>> inner body\n> OUTER SECRET\n\nend\n";
    const result = resolveSectionAnchor(source, { kind: "heading", slug: "inner", quote: null });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    const slice = source.slice(result.start, result.end);
    expect(slice).toBe(">> ## Inner\n>> inner body\n");
    expect(slice).not.toContain("OUTER SECRET");
  });

  it("gives a parent-quote heading and a nested one DISTINCT containers", () => {
    // Both runs start on the same line, so an arithmetic id keyed on that line
    // alone collided and let the inner heading terminate the outer section.
    const source = "> ## Outer\n>> ## Inner\n>> deep\n> outer tail\n";
    const headings = listSectionHeadings(source);
    expect(headings.map((h) => h.text)).toEqual(["Outer", "Inner"]);
    expect(headings[0]?.containerId).not.toBe(headings[1]?.containerId);
    const outer = resolveSectionAnchor(source, { kind: "heading", slug: "outer", quote: null });
    expect(outer.status).toBe("resolved");
    if (outer.status !== "resolved") return;
    expect(source.slice(outer.start, outer.end)).toBe(source);
  });

  it("still recognizes a prefix that FITS the window (`>> `, `1. `)", () => {
    expect(listSectionHeadings("# Doc\n\n>> ## Two Deep\n>> body\n").map((h) => h.text)).toEqual([
      "Doc",
      "Two Deep",
    ]);
    expect(listSectionHeadings("# Doc\n\n1. ## Numbered\n   body\n").map((h) => h.text)).toEqual([
      "Doc",
      "Numbered",
    ]);
  });

  it("recognizes an ordered-list marker too", () => {
    const source = "1. ## Ordered Heading\n   body\n\nafter\n";
    const headings = listSectionHeadings(source);
    expect(headings.map((h) => h.text)).toEqual(["Ordered Heading"]);
    const result = resolveSectionAnchor(source, {
      kind: "heading",
      slug: "ordered-heading",
      quote: null,
    });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(source.slice(result.start, result.end)).toBe("1. ## Ordered Heading\n   body\n");
  });
});

// ---------------------------------------------------------------------------
// The two invariants that make widening safe.
// ---------------------------------------------------------------------------

describe("#161 widening invariants — legacy slugs and legacy extents", () => {
  it("keeps the ATX slug when a newly-recognized setext heading shares its text", () => {
    // THE over-exposure case. A single document-order slugger pass would hand
    // `foo` to the EARLIER setext heading and demote the ATX one to `foo-1` —
    // silently re-pointing every shipped `#foo` link (and every guest section
    // token minted with `quote: null`) at bytes it was never granted.
    const source = "Foo\n===\nsetext body\n\n## Foo\natx body\n";
    const headings = listSectionHeadings(source);
    expect(headings.map((h) => [h.text, h.slug])).toEqual([
      ["Foo", "foo-1"],
      ["Foo", "foo"],
    ]);

    const result = resolveSectionAnchor(source, { kind: "heading", slug: "foo", quote: null });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(source.slice(result.start, result.end)).toBe("## Foo\natx body\n");
    expect(source.slice(result.start, result.end)).not.toContain("setext body");
  });

  it("keeps the ATX slug when a newly-recognized NESTED heading shares its text", () => {
    const source = "> ## Notes\n> quoted\n\n## Notes\nreal\n";
    const headings = listSectionHeadings(source);
    expect(headings.map((h) => h.slug)).toEqual(["notes-1", "notes"]);
    const result = resolveSectionAnchor(source, { kind: "heading", slug: "notes", quote: null });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(source.slice(result.start, result.end)).toBe("## Notes\nreal\n");
  });

  it("preserves the pre-#161 slug sequence for an all-ATX document", () => {
    const source = "# A\n## B\n## B\n### B\n#### C\n";
    expect(listSectionHeadings(source).map((h) => h.slug)).toEqual(["a", "b", "b-1", "b-2", "c"]);
  });

  it("never widens a legacy section: a new top-level setext heading only moves `end` earlier", () => {
    const source = "## Legacy\nbody\n\nNew Setext\n---\nafter\n";
    const result = resolveSectionAnchor(source, { kind: "heading", slug: "legacy", quote: null });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.end).toBe(source.indexOf("New Setext"));
    expect(source.slice(result.start, result.end)).not.toContain("after");
  });
});

describe("headingTextAtOffset — widened shapes (#161)", () => {
  const DOC = "# Doc\n\nSetext\n---\nbody\n\n> ### Quoted\n> q\n";

  it("names a setext heading at its paragraph start", () => {
    expect(headingTextAtOffset(DOC, DOC.indexOf("Setext"))).toBe("Setext");
  });

  it("names a blockquoted heading at the `>` line start, not at the `#`", () => {
    const lineStart = DOC.indexOf("> ### Quoted");
    expect(headingTextAtOffset(DOC, lineStart)).toBe("Quoted");
    expect(headingTextAtOffset(DOC, lineStart + 2)).toBeNull();
  });

  it("returns null at a setext UNDERLINE offset", () => {
    expect(headingTextAtOffset(DOC, DOC.indexOf("---"))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Issue #230 — the display-text / slug-text split.
//
// Two halves, and the whole point is that they move independently:
//
//   * `text` (and therefore `slug`) is FROZEN. A marker comment glued to a
//     heading line stays in it, byte for byte. The corpus below pins the slugs
//     LITERALLY — the strings were captured from `origin/main` BEFORE this
//     change, so this is a genuine before/after, not a snapshot of the new
//     implementation agreeing with itself. Shipped links and `quote: null`
//     guest tokens resolve through those slugs and have no fallback if they
//     move, which is why #161 D1 calls slug stability a security rule.
//   * `displayText` is what a person reads: every closed HTML comment span
//     removed, whitespace collapsed.
// ---------------------------------------------------------------------------

/** A canonical marker envelope carrying an author and a body nobody outside
 *  the marker's own scope should ever be shown. */
const GLUED_MARKER =
  '<!-- @draftmesh{"v":1,"type":"comment","id":"m1","author":"Mallory Vex","text":"BUDGET_SECRET 4.2M"} -->';

/** Every heading SHAPE the scan recognizes, each carrying a glued marker, plus
 *  one clean sibling so the disambiguation interplay is covered too. */
const GLUED_CORPUS = [
  `# Product Spec ${GLUED_MARKER}`,
  "",
  "intro",
  "",
  "## Scope of work",
  "",
  "body",
  "",
  `## Scope of work ${GLUED_MARKER}`,
  "",
  "dupe body",
  "",
  `Setext Title ${GLUED_MARKER}`,
  "---",
  "",
  `> ## Quoted ${GLUED_MARKER}`,
  "> qbody",
  "",
  `- ## Listed ${GLUED_MARKER}`,
  "  lbody",
  "",
].join("\n");

/**
 * Captured from `origin/main` before the split existed. DO NOT regenerate these
 * from the current implementation to make a failure go away — a diff here means
 * a shipped section link has been re-pointed.
 */
const GLUED_CORPUS_SLUGS_BEFORE = [
  "product-spec----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
  "scope-of-work",
  "scope-of-work----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
  "setext-title----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
  "quoted----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
  "listed----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
];

describe("display-text / slug-text split (#230) — slug stability", () => {
  it("mints byte-identical slugs for a corpus of headings with glued markers", () => {
    expect(listSectionHeadings(GLUED_CORPUS).map((h) => h.slug)).toEqual(GLUED_CORPUS_SLUGS_BEFORE);
  });

  it("keeps the marker bytes in the SLUG text of every shape", () => {
    for (const heading of listSectionHeadings(GLUED_CORPUS)) {
      if (heading.slug === "scope-of-work") continue; // the clean sibling
      expect(heading.text).toContain("@draftmesh");
      expect(heading.text).toContain("Mallory Vex");
    }
  });

  it("the produce-side helper agrees with the list, heading for heading", () => {
    for (const heading of listSectionHeadings(GLUED_CORPUS)) {
      expect(slugForHeadingAtOffset(GLUED_CORPUS, heading.start)).toBe(heading.slug);
    }
  });

  it("still resolves each glued-marker slug back to its own heading", () => {
    for (const heading of listSectionHeadings(GLUED_CORPUS)) {
      const result = resolveSectionAnchor(GLUED_CORPUS, {
        kind: "heading",
        slug: heading.slug,
        quote: null,
      });
      expect(result.status).toBe("resolved");
      if (result.status !== "resolved") continue;
      expect(result.start).toBe(heading.start);
    }
  });
});

describe("display-text / slug-text split (#230) — displayText", () => {
  it("removes the glued marker from every shape's display text", () => {
    expect(listSectionHeadings(GLUED_CORPUS).map((h) => h.displayText)).toEqual([
      "Product Spec",
      "Scope of work",
      "Scope of work",
      "Setext Title",
      "Quoted",
      "Listed",
    ]);
  });

  it("leaks neither the marker author nor its text through any display field", () => {
    const shown = listSectionHeadings(GLUED_CORPUS)
      .map((h) => h.displayText)
      .join("\n");
    expect(shown).not.toContain("Mallory Vex");
    expect(shown).not.toContain("BUDGET_SECRET");
    expect(shown).not.toContain("@draftmesh");
    expect(shown).not.toContain("<!--");
  });

  it("removes PLAIN comments too — the renderer drops every comment, not just markers", () => {
    const source = "## Release Notes <!-- reviewer note -->\nbody\n";
    const [heading] = listSectionHeadings(source);
    expect(heading?.displayText).toBe("Release Notes");
    expect(heading?.text).toBe("Release Notes <!-- reviewer note -->");
  });

  it("collapses the whitespace a mid-line comment leaves behind", () => {
    const source = "## Ship <!-- note --> It\nbody\n";
    expect(listSectionHeadings(source)[0]?.displayText).toBe("Ship It");
  });

  it("strips comments BEFORE inline markdown, so a marker payload cannot eat prose", () => {
    // The payload's lone `*` would otherwise pair with the emphasis marker in
    // the visible title and swallow everything between them.
    const source = '## Ship *now* <!-- @draftmesh{"text":"maybe * later"} --> please\nbody\n';
    expect(listSectionHeadings(source)[0]?.displayText).toBe("Ship now please");
  });

  it("leaves an UNTERMINATED comment opener alone, exactly as the renderer does", () => {
    const source = "## Draft <!-- unterminated\nbody\n";
    expect(listSectionHeadings(source)[0]?.displayText).toBe("Draft <!-- unterminated");
  });

  // Issue #253 proposed treating a comment that OPENS on an ATX/blockquoted/
  // list heading's own line but CLOSES on a LATER line as hidden, on the
  // premise that "the renderer never shows those bytes". Measured against
  // this repo's own render oracle (computeBlocks + renderBlockHtml, the same
  // pipeline section-anchor-parity.test.tsx uses — see apps/web/test/
  // section-anchor-parity.test.tsx), that premise is false for these three
  // shapes: an ATX heading (and a blockquote/list-nested one) is a ONE-LINE
  // leaf block in CommonMark, so an unterminated `<!--` in its inline content
  // can never pair with a `-->` that belongs to a later, separate block — the
  // rendered `<hN>` shows the raw bytes verbatim, marker JSON included. This
  // case is therefore the SAME as the plain "unterminated" case below, not a
  // new one: pinning it here guards against re-introducing a document-global
  // `findCommentRegions` pass for these three shapes.
  it("does NOT strip a comment that opens on an ATX/blockquoted/list heading line but closes on a later line — the renderer shows it raw (#253)", () => {
    const atx = `# Doc <!-- @draftmesh{"v":1,"text":"a > b SECRET"\n-->\n\nbody\n`;
    expect(listSectionHeadings(atx)[0]?.displayText).toBe(`Doc <!-- @draftmesh{"v":1,"text":"a > b SECRET"`);

    const quoted = '> ## Quoted <!-- @draftmesh{"text":"SECRET"\n> -->\n> body\n';
    expect(listSectionHeadings(quoted)[0]?.displayText).toBe('Quoted <!-- @draftmesh{"text":"SECRET"');

    const listed = '- ## Listed <!-- @draftmesh{"text":"SECRET"\n  -->\n  body\n';
    expect(listSectionHeadings(listed)[0]?.displayText).toBe('Listed <!-- @draftmesh{"text":"SECRET"');
  });

  // A setext heading's title is a (possibly multi-line) PARAGRAPH, which
  // CommonMark inline-parses as one contiguous span — so a comment that opens
  // on the title's first line and closes on its second is genuinely closed
  // within the same rendered heading, and already-shipped behavior (the
  // lines are joined with " " before the comment scan) strips it correctly
  // with no code change needed.
  it("already strips a comment that opens and closes across a setext title's own two lines", () => {
    const setext = 'Setext Title <!-- @draftmesh{"text":"SECRET"\n-->\n---\nbody\n';
    expect(listSectionHeadings(setext)[0]?.displayText).toBe("Setext Title");
  });

  it("is empty when the whole line past the `#` is a marker — the caller owns the fallback", () => {
    const source = `## ${GLUED_MARKER}\nbody\n`;
    const [heading] = listSectionHeadings(source);
    expect(heading?.displayText).toBe("");
    expect(heading?.slug).not.toBe("");
  });
});

describe("headingDisplayTextAtOffset (#230)", () => {
  const DOC = `# Doc\n\n## Release ${GLUED_MARKER}\nbody\n`;
  const offset = DOC.indexOf("## Release");

  it("returns the display text where headingTextAtOffset returns the slug text", () => {
    expect(headingDisplayTextAtOffset(DOC, offset)).toBe("Release");
    expect(headingTextAtOffset(DOC, offset)).toContain("Mallory Vex");
  });

  it("matches exactly, like its slug-text twin", () => {
    expect(headingDisplayTextAtOffset(DOC, offset + 1)).toBeNull();
    expect(headingDisplayTextAtOffset(DOC, DOC.indexOf("body"))).toBeNull();
  });

  it("is total on junk input", () => {
    expect(headingDisplayTextAtOffset(undefined as unknown as string, 0)).toBeNull();
    expect(headingDisplayTextAtOffset(42 as unknown as string, 0)).toBeNull();
    expect(headingDisplayTextAtOffset("", 0)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Issue #230 — setext headings in a CRLF document.
//
// `scanLines` splits on `\n`, so every CRLF line carries a trailing `\r`.
// `ATX_HEADING_RE` absorbs it via `\s*$`; `SETEXT_UNDERLINE_RE` did not, so a
// CRLF file had NO setext headings at all while the renderer drew them (the
// renderer half of that parity claim is pinned in apps/web's
// section-anchor-parity spec, which is where the Lezer/ReactMarkdown pass
// lives).
// ---------------------------------------------------------------------------

describe("setext headings in CRLF documents (#230)", () => {
  const CRLF = "# Intro\r\n\r\nSetext One\r\n===\r\n\r\nbody\r\n\r\nSetext Two\r\n---\r\n\r\ntail\r\n";

  it("recognizes both underline flavours and trims the carriage return out of the text", () => {
    expect(listSectionHeadings(CRLF).map((h) => [h.level, h.text, h.slug])).toEqual([
      [1, "Intro", "intro"],
      [1, "Setext One", "setext-one"],
      [2, "Setext Two", "setext-two"],
    ]);
  });

  it("resolves a CRLF setext section to its own bytes", () => {
    // `===` is level 1 and `---` is level 2, so the H1's section legitimately
    // spans the H2 below it — the terminator rule is "same or higher level".
    const one = resolveSectionAnchor(CRLF, { kind: "heading", slug: "setext-one", quote: null });
    expect(one.status).toBe("resolved");
    if (one.status !== "resolved") return;
    expect(one.start).toBe(CRLF.indexOf("Setext One"));
    expect(one.end).toBe(CRLF.length);

    const two = resolveSectionAnchor(CRLF, { kind: "heading", slug: "setext-two", quote: null });
    expect(two.status).toBe("resolved");
    if (two.status !== "resolved") return;
    expect(two.start).toBe(CRLF.indexOf("Setext Two"));
    expect(CRLF.slice(two.start, two.end)).not.toContain("Setext One");
  });

  it("still refuses a CRLF thematic break after a blank line", () => {
    expect(listSectionHeadings("prose\r\n\r\n---\r\n\r\nmore\r\n")).toEqual([]);
  });

  it("still refuses the delimiter row of a CRLF table as a setext underline", () => {
    const table = "| a | b |\r\n| - | - |\r\n---\r\n";
    expect(listSectionHeadings(table)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Issue #230, adversarial verify — the CRLF widening is a SECOND widening, and
// it owes #161's own headings the slug-stability protection #161 owed ATX.
//
// `slugHeadings` mints in phases, one per widening, oldest first. Without a
// third phase for the CRLF-only setext headings, a document whose setext
// heading precedes a same-text blockquoted or list-nested heading re-points
// that heading's SHIPPED slug — the exact failure the two-phase mint was
// written to prevent, one widening later. Measured against `origin/main`
// before the fix: `dup` moved from the blockquoted heading to the setext one.
// ---------------------------------------------------------------------------

describe("CRLF setext headings never take a shipped slug (#230)", () => {
  it("leaves a BLOCKQUOTED heading's slug where it was and takes the -1", () => {
    const source = "Dup\r\n---\r\n\r\nsetext body\r\n\r\n> ## Dup\r\n> quoted body\r\n";
    expect(listSectionHeadings(source).map((h) => [h.start, h.slug])).toEqual([
      [0, "dup-1"],
      [source.indexOf("> ## Dup"), "dup"],
    ]);
  });

  it("leaves a LIST-NESTED heading's slug where it was and takes the -1", () => {
    const source = "Dup\r\n---\r\n\r\nsetext body\r\n\r\n- ## Dup\r\n  list body\r\n";
    expect(listSectionHeadings(source).map((h) => [h.start, h.slug])).toEqual([
      [0, "dup-1"],
      [source.indexOf("- ## Dup"), "dup"],
    ]);
  });

  it("leaves a legacy ATX heading's slug where it was, as phase 1 already did", () => {
    const source = "Dup\r\n---\r\n\r\nsetext body\r\n\r\n## Dup\r\n\r\natx body\r\n";
    expect(listSectionHeadings(source).map((h) => [h.start, h.slug])).toEqual([
      [0, "dup-1"],
      [source.indexOf("## Dup"), "dup"],
    ]);
  });

  it("still resolves the shipped slug to the heading that always answered to it", () => {
    const source = "Dup\r\n---\r\n\r\nsetext body\r\n\r\n> ## Dup\r\n> quoted body\r\n";
    const result = resolveSectionAnchor(source, { kind: "heading", slug: "dup", quote: null });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.start).toBe(source.indexOf("> ## Dup"));
    expect(source.slice(result.start, result.end)).not.toContain("setext body");
  });

  it("leaves an LF document alone — the setext heading still wins its own phase there", () => {
    // Same shape, LF spelling: the setext heading was ALWAYS visible here, so
    // `dup` is ITS shipped slug and phase 2 keeps plain document order.
    const source = "Dup\n---\n\nsetext body\n\n> ## Dup\n> quoted body\n";
    expect(listSectionHeadings(source).map((h) => [h.start, h.slug])).toEqual([
      [0, "dup"],
      [source.indexOf("> ## Dup"), "dup-1"],
    ]);
  });
});

describe("CRLF thematic breaks still block a setext walk-back (#230)", () => {
  it("refuses a thematic break sitting DIRECTLY above a CRLF underline", () => {
    // No blank line, so only THEMATIC_BREAK_RE's own `\r?` keeps `***\r` out of
    // the paragraph — the renderer draws a paragraph and two thematic breaks
    // here, no <hN> at all.
    expect(listSectionHeadings("para\r\n***\r\n---\r\n")).toEqual([]);
  });

  it("refuses an underscore rule directly above a CRLF underline too", () => {
    expect(listSectionHeadings("para\r\n___\r\n===\r\n")).toEqual([]);
  });

  it("refuses a CRLF table's delimiter row as the last line of a setext paragraph", () => {
    // Only TABLE_DELIMITER_RE's own `\r?` marks these rows as a table; without
    // it the walk-back swallows both rows and mints a heading nobody renders.
    expect(listSectionHeadings("| a | b |\r\n| - | - |\r\n---\r\n")).toEqual([]);
  });
});
