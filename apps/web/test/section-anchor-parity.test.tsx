// @vitest-environment jsdom
//
// Slug round-trip parity: proves the produce-side helper
// (`slugForHeadingAtOffset`, fed the heading's source start offset) always
// emits a slug that `resolveSectionAnchor`'s own consume-side approximation
// resolves back to the SAME heading. Both sides run the identical
// `findHeadings` + single-document `GithubSlugger` pass, so they agree by
// construction — this test is the regression guard for that contract.
//
// It also documents (in a clearly-separate, non-failing assertion) a
// rendering QUIRK: the raw per-block-rendered DOM `id` (block-render.ts runs
// a FRESH `github-slugger` per top-level block, so duplicate heading text
// never gets a `-1` suffix in the DOM) is NOT what the app's "copy link to
// section" affordance uses — it uses `slugForHeadingAtOffset` instead,
// specifically to sidestep this collision. See document-view.tsx's
// `handleCopySectionLink`.

import { describe, expect, it } from "vitest";
import { listSectionHeadings } from "@draftmesh/contracts";
import { computeBlocks } from "../src/editor/block-model";
import { renderBlockHtml } from "../src/editor/block-render";
import { parseSourcePos } from "../src/workspaces/selection-anchor";
import { resolveSectionAnchor, slugForHeadingAtOffset } from "../src/workspaces/section-anchor-resolve";

interface RenderedHeading {
  text: string;
  id: string;
  /** Doc offset of the heading line's `#` (start of its section). */
  start: number;
}

/**
 * Render every heading block in `source` through the SAME per-block pipeline
 * the CM6 live-preview/PM-islands surfaces use (computeBlocks + renderBlockHtml,
 * one ReactMarkdown+rehype-slug pass per block — see block-render.ts), and
 * return each heading's real DOM `id` in document order.
 */
function renderHeadingIds(source: string): RenderedHeading[] {
  const blocks = computeBlocks(source);
  const out: RenderedHeading[] = [];
  for (const block of blocks) {
    if (!block.kind.startsWith("ATXHeading") && !block.kind.startsWith("SetextHeading")) continue;
    const html = renderBlockHtml(source.slice(block.from, block.to), block.from);
    const container = document.createElement("div");
    container.innerHTML = html;
    const heading = container.querySelector("h1, h2, h3, h4, h5, h6");
    if (heading == null) continue;
    out.push({ text: heading.textContent ?? "", id: heading.id, start: block.from });
  }
  return out;
}

/**
 * The parity contract, applied uniformly to every heading in every shape
 * below: the PRODUCE-SIDE helper (`slugForHeadingAtOffset`, fed this
 * heading's real source start offset), fed back into `resolveSectionAnchor`,
 * must resolve to a range that starts at THIS heading (not some other
 * heading, and not "unresolved"). Any divergence between produce and
 * consume — or a slug that happens to collide with a different heading — is
 * a real bug and this assertion is meant to fail loudly for it.
 */
function expectRoundTrips(source: string, heading: RenderedHeading): void {
  const slug = slugForHeadingAtOffset(source, heading.start);
  expect(slug).not.toBeNull();
  const result = resolveSectionAnchor(source, { kind: "heading", slug: slug as string, quote: null });
  expect(result.status).toBe("resolved");
  if (result.status !== "resolved") return;
  expect(result.start).toBe(heading.start);
}

// ---------------------------------------------------------------------------
// Single-heading shapes: each shape gets its own isolated document so the
// heading's DOM id is unambiguous.
// ---------------------------------------------------------------------------

describe("section-anchor-parity: single heading shapes", () => {
  const shapes: Array<{ name: string; heading: string }> = [
    { name: "plain text", heading: "## Overview" },
    { name: "inline code", heading: "## The `foo()` Function" },
    { name: "inline link", heading: "## See [the docs](https://example.com/x)" },
    { name: "emphasis (bold + italic)", heading: "## **Bold** and *Italic* Heading" },
    { name: "punctuation + unicode", heading: "## Café — 100% Done!" },
  ];

  for (const shape of shapes) {
    it(`produce-side helper round-trips through resolveSectionAnchor: ${shape.name}`, () => {
      const source = `# Intro\nintro text\n\n${shape.heading}\nbody text\n`;
      const rendered = renderHeadingIds(source);
      const target = rendered[rendered.length - 1];
      expect(target).toBeDefined();
      expectRoundTrips(source, target as RenderedHeading);
    });
  }
});

// ---------------------------------------------------------------------------
// Duplicate heading text ("Foo" twice): rehype-slug's documented
// disambiguation convention (github-slugger) is foo / foo-1 within a SINGLE
// document-wide slugger pass — which is exactly what BOTH the consume-side
// resolver (section-anchor-resolve.ts's resolveSectionAnchor) and the
// produce-side helper (slugForHeadingAtOffset) implement: each slugs the
// WHOLE document with one GithubSlugger instance, so they agree on "foo" for
// the first heading and "foo-1" for the second.
// ---------------------------------------------------------------------------

describe("section-anchor-parity: duplicate heading text", () => {
  const source = "# Intro\n## Foo\ntext-first\n\n## Foo\ntext-second\n";
  const rendered = renderHeadingIds(source);
  const fooHeadings = rendered.filter((h) => h.text === "Foo");

  it("renders both duplicate headings", () => {
    expect(fooHeadings.length).toBe(2);
  });

  it("first occurrence round-trips via the produce-side helper (slug 'foo')", () => {
    const heading = fooHeadings[0] as RenderedHeading;
    const slug = slugForHeadingAtOffset(source, heading.start);
    expect(slug).toBe("foo");
    expectRoundTrips(source, heading);
  });

  it("second occurrence round-trips via the produce-side helper (slug 'foo-1') — the bug fix", () => {
    const heading = fooHeadings[1] as RenderedHeading;
    const slug = slugForHeadingAtOffset(source, heading.start);
    expect(slug).toBe("foo-1");
    expectRoundTrips(source, heading);
  });

  // FINDING (rendering quirk, not a bug the app is exposed to): per-block
  // rendering never emits the -1 duplicate suffix, so the raw DOM id for the
  // SECOND "Foo" is also "foo" — identical to the first, and feeding THAT id
  // into resolveSectionAnchor resolves to the FIRST heading. This is exactly
  // why "copy link to section" (document-view.tsx's handleCopySectionLink)
  // never reads the raw DOM id — it always goes through
  // slugForHeadingAtOffset instead. Documented here as a non-failing
  // assertion so the quirk stays visible without blocking the suite.
  it("documents the raw DOM id collision the app deliberately avoids", () => {
    const second = fooHeadings[1] as RenderedHeading;
    expect(second.id).toBe("foo");
    const result = resolveSectionAnchor(source, { kind: "heading", slug: second.id, quote: null });
    expect(result.status).toBe("resolved");
    if (result.status !== "resolved") return;
    expect(result.start).toBe((fooHeadings[0] as RenderedHeading).start);
  });
});

// ---------------------------------------------------------------------------
// Issue #161 — corpus parity across every heading SHAPE.
//
// The contract this file exists for, restated for the widened scan: the set of
// headings `listSectionHeadings` reports must be EXACTLY the set of `<hN>`
// elements the renderer emits — same count, same order, same level, same text.
// Derived from the renderer rather than from hand-reasoned CommonMark rules, so
// the fenced fake heading, the `---` thematic break and the GFM table are
// decided by the parser that actually draws the page.
//
// Offsets are asserted as SAME LINE, not same byte. `findHeadings` reports a
// heading's LINE start (the convention every existing consumer keys off — see
// its doc comment); the renderer's `data-sourcepos` starts at the `#`, i.e.
// after a blockquote's `> ` or a list item's `- `. The two therefore agree on
// the line and differ by the prefix, deliberately.
// ---------------------------------------------------------------------------

/** One `<hN>` as the renderer actually emitted it. */
interface RenderedHN {
  level: number;
  text: string;
  startOffset: number;
}

/**
 * Every heading the renderer emits for `source`, in document order, across ALL
 * top-level blocks — including the ones INSIDE a blockquote or list block,
 * which `renderHeadingIds` above (top-level heading blocks only) never sees.
 */
function renderAllHeadings(source: string): RenderedHN[] {
  const out: RenderedHN[] = [];
  for (const block of computeBlocks(source)) {
    const html = renderBlockHtml(source.slice(block.from, block.to), block.from);
    const container = document.createElement("div");
    container.innerHTML = html;
    for (const el of Array.from(container.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
      const pos = parseSourcePos((el as HTMLElement).dataset.sourcepos ?? "");
      out.push({
        level: Number(el.tagName.slice(1)),
        text: el.textContent ?? "",
        startOffset: pos === null ? -1 : pos.startOffset,
      });
    }
  }
  return out;
}

/** The line `offset` falls on, as `[lineStart, lineEndExclusive)`. */
function lineRangeAt(source: string, offset: number): { start: number; end: number } {
  const start = source.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
  const nl = source.indexOf("\n", offset);
  return { start, end: nl === -1 ? source.length : nl };
}

const CORPUS = [
  "# Corpus Top",
  "",
  "Setext One",
  "===",
  "",
  "intro prose",
  "",
  "Setext Two",
  "---",
  "",
  "> ## Quoted Heading",
  "> quoted body",
  "",
  "- ## Listed Heading",
  "  listed body",
  "",
  "```md",
  "## Fake Heading In A Fence",
  "Fake Setext In A Fence",
  "===",
  "```",
  "",
  "prose before the break",
  "",
  "---",
  "",
  "| Column | Other |",
  "| ------ | ----- |",
  "| a      | b     |",
  "",
  "### Deep ATX",
  "tail",
  "",
  // A SINGLE-dash underline is a real setext H2 (CommonMark: an empty list item
  // cannot interrupt a paragraph). Kept in the corpus because it is the case
  // most likely to be "tidied" away by tightening the underline regex to `-{2,}`.
  "Single Dash Trailer",
  "-",
  "",
].join("\n");

describe("section-anchor-parity: corpus over every heading shape (#161)", () => {
  const rendered = renderAllHeadings(CORPUS);
  const scanned = listSectionHeadings(CORPUS);

  it("finds exactly the headings the renderer emits, in order, at the same levels", () => {
    expect(scanned.map((h) => h.level)).toEqual(rendered.map((h) => h.level));
    // The renderer is compared against DISPLAY text (issue #230). No heading in
    // this corpus carries a comment, so the split is a no-op here — asserted
    // below, and exercised for real in the glued-marker corpus further down.
    expect(scanned.map((h) => h.displayText)).toEqual(rendered.map((h) => h.text));
    expect(scanned.map((h) => h.text)).toEqual(scanned.map((h) => h.displayText));
    expect(scanned.map((h) => h.displayText)).toEqual([
      "Corpus Top",
      "Setext One",
      "Setext Two",
      "Quoted Heading",
      "Listed Heading",
      "Deep ATX",
      "Single Dash Trailer",
    ]);
  });

  it("reports each heading on the SAME LINE as the rendered <hN>'s sourcepos start", () => {
    expect(rendered.every((h) => h.startOffset >= 0)).toBe(true);
    for (let i = 0; i < scanned.length; i++) {
      const scan = scanned[i] as (typeof scanned)[number];
      const dom = rendered[i] as RenderedHN;
      const line = lineRangeAt(CORPUS, scan.start);
      expect(scan.start).toBe(line.start);
      expect(dom.startOffset).toBeGreaterThanOrEqual(line.start);
      expect(dom.startOffset).toBeLessThanOrEqual(line.end);
    }
  });

  it("names no heading inside the fenced block, the thematic break, or the table", () => {
    const texts = scanned.map((h) => h.text);
    expect(texts).not.toContain("Fake Heading In A Fence");
    expect(texts).not.toContain("Fake Setext In A Fence");
    expect(texts).not.toContain("prose before the break");
    expect(texts).not.toContain("Column | Other");
    // The renderer agrees: the `---` is an <hr> and the table is a <table>.
    expect(rendered.map((h) => h.text)).not.toContain("Fake Heading In A Fence");
  });

  it("round-trips every heading in the corpus through produce → consume", () => {
    for (const heading of scanned) {
      const slug = slugForHeadingAtOffset(CORPUS, heading.start);
      expect(slug).toBe(heading.slug);
      const result = resolveSectionAnchor(CORPUS, {
        kind: "heading",
        slug: slug as string,
        quote: null,
      });
      expect(result.status).toBe("resolved");
      if (result.status !== "resolved") continue;
      expect(result.start).toBe(heading.start);
    }
  });
});

// ---------------------------------------------------------------------------
// The measured fact that gates the heading-hover 🔗 lift for setext (#161 item
// 3). `live-preview.ts` hands `BlockWidget`'s Lezer block `from` to the copy
// pipeline, which mints through `verifiedHeadingSlug` — a mint that only stands
// when the resolved section start sits within the ATX indent window of `from`.
// For setext blocks the two offsets are EQUAL, so the affordance is honest;
// this test is what keeps it that way.
// ---------------------------------------------------------------------------

describe("section-anchor-parity: Lezer setext block start == resolver start (#161)", () => {
  const source = "# Intro\n\nSetext One\n===\nbody\n\nMulti line\ncontinued\n---\ntail\n";

  it("agrees on the start offset of every setext block", () => {
    const setextBlocks = computeBlocks(source).filter((b) => b.kind.startsWith("SetextHeading"));
    expect(setextBlocks.length).toBe(2);
    for (const block of setextBlocks) {
      const slug = slugForHeadingAtOffset(source, block.from);
      expect(slug).not.toBeNull();
      const result = resolveSectionAnchor(source, {
        kind: "heading",
        slug: slug as string,
        quote: null,
      });
      expect(result.status).toBe("resolved");
      if (result.status !== "resolved") continue;
      expect(result.start).toBe(block.from);
    }
  });
});

// ---------------------------------------------------------------------------
// The ONE place the scan is deliberately a strict SUBSET of the renderer, and
// the reason it has to stay one until the scan grows real container tracking
// for setext (adversarial verify of #161).
// ---------------------------------------------------------------------------

describe("section-anchor-parity: setext inside a list item is refused ON PURPOSE", () => {
  const source = "- item\n\n  Para inside item\n  ---\n  more\n\nTOP LEVEL SECRET\n";

  it("the renderer DOES emit an <h2> for it", () => {
    expect(renderAllHeadings(source).map((h) => [h.level, h.text])).toEqual([
      [2, "Para inside item"],
    ]);
  });

  it("the scan reports nothing, because it could only report it as TOP-LEVEL", () => {
    // A setext heading is recorded with `containerId: 0`, so recognizing this
    // one would give `#para-inside-item` a section running past the list item
    // to the next top-level heading — "TOP LEVEL SECRET" here — which is wider
    // than the section a sharer picking it from the picker would have seen.
    // Under-recognizing leaves the paragraph inside its enclosing section,
    // exactly as before #161. Widen this ONLY together with a container for it.
    expect(listSectionHeadings(source)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Issue #230 — the display-text / slug-text split, decided by the RENDERER.
//
// The rule this file already applies to shapes, applied to TEXT: what a heading
// READS AS is whatever the renderer put in the `<hN>`'s `textContent`, and that
// is `displayText`'s contract. The renderer drops every HTML comment — marker
// envelope or plain note alike — which is why `displayHeadingText` strips them
// wholesale rather than matching `@draftmesh` specifically.
//
// The other half of the split is pinned in the same breath: `text` and `slug`
// keep the comment bytes, so no shipped section link moves. Whitespace is
// normalized on BOTH sides of the comparison — cutting a glued ` <!-- … -->`
// leaves the space that preceded it in the renderer's textContent too
// ("Product Spec "), and neither side owes the other that space.
// ---------------------------------------------------------------------------

const GLUED_MARKER =
  '<!-- @draftmesh{"v":1,"type":"comment","id":"m1","author":"Mallory Vex","text":"BUDGET_SECRET 4.2M"} -->';

const MARKER_CORPUS = [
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

/** Captured from `origin/main` BEFORE the split existed — a real before/after,
 *  not a snapshot of the new code agreeing with itself. A diff here means a
 *  shipped `#slug` link (and any `quote: null` guest token minted from it) has
 *  been silently re-pointed. */
const MARKER_CORPUS_SLUGS_BEFORE = [
  "product-spec----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
  "scope-of-work",
  "scope-of-work----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
  "setext-title----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
  "quoted----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
  "listed----draftmeshv1typecommentidm1authormallory-vextextbudget_secret-42m---",
];

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

describe("section-anchor-parity: glued markers — displayText matches the renderer (#230)", () => {
  const rendered = renderAllHeadings(MARKER_CORPUS);
  const scanned = listSectionHeadings(MARKER_CORPUS);

  it("still finds exactly the headings the renderer emits, in order and at the same levels", () => {
    expect(scanned.map((h) => h.level)).toEqual(rendered.map((h) => h.level));
  });

  it("displayText equals the rendered heading's own textContent", () => {
    expect(scanned.map((h) => squash(h.displayText))).toEqual(rendered.map((h) => squash(h.text)));
    expect(scanned.map((h) => h.displayText)).toEqual([
      "Product Spec",
      "Scope of work",
      "Scope of work",
      "Setext Title",
      "Quoted",
      "Listed",
    ]);
  });

  it("no display text carries the marker's author, body or envelope", () => {
    const shown = scanned.map((h) => h.displayText).join("\n");
    for (const leak of ["Mallory Vex", "BUDGET_SECRET", "@draftmesh", "<!--"]) {
      expect(shown).not.toContain(leak);
    }
    // The renderer agrees — this is the fact the assertion above rests on.
    expect(rendered.map((h) => h.text).join("\n")).not.toContain("Mallory Vex");
  });

  it("SLUG text keeps the comment bytes, and every slug is byte-identical to what shipped", () => {
    expect(scanned.map((h) => h.slug)).toEqual(MARKER_CORPUS_SLUGS_BEFORE);
    for (const heading of scanned) {
      if (heading.slug === "scope-of-work") continue;
      expect(heading.text).toContain("@draftmesh");
    }
  });

  it("round-trips every glued-marker heading through produce → consume, unchanged", () => {
    for (const heading of scanned) {
      const slug = slugForHeadingAtOffset(MARKER_CORPUS, heading.start);
      expect(slug).toBe(heading.slug);
      const result = resolveSectionAnchor(MARKER_CORPUS, {
        kind: "heading",
        slug: slug as string,
        quote: null,
      });
      expect(result.status).toBe("resolved");
      if (result.status !== "resolved") continue;
      expect(result.start).toBe(heading.start);
    }
  });
});

// ---------------------------------------------------------------------------
// Issue #230 — CRLF setext parity.
//
// The renderer half of the claim the contracts spec makes: Lezer emits real
// `SetextHeading1|2` blocks for CRLF input and the markdown pass draws the
// matching `<hN>`, so the scan refusing them was a parity GAP, not a
// deliberate under-recognition. This test is what makes `SETEXT_UNDERLINE_RE`'s
// `\r?` honest — and what would fail if a future renderer change made CRLF
// setext stop rendering.
// ---------------------------------------------------------------------------

describe("section-anchor-parity: setext headings in a CRLF document (#230)", () => {
  const CRLF = "# Intro\r\n\r\nSetext One\r\n===\r\n\r\nbody\r\n\r\nSetext Two\r\n---\r\n\r\ntail\r\n";

  it("the renderer DOES draw both CRLF setext headings", () => {
    expect(renderAllHeadings(CRLF).map((h) => [h.level, h.text])).toEqual([
      [1, "Intro"],
      [1, "Setext One"],
      [2, "Setext Two"],
    ]);
  });

  it("the scan now reports exactly those, at the same levels and texts", () => {
    const scanned = listSectionHeadings(CRLF);
    const rendered = renderAllHeadings(CRLF);
    expect(scanned.map((h) => h.level)).toEqual(rendered.map((h) => h.level));
    expect(scanned.map((h) => h.displayText)).toEqual(rendered.map((h) => h.text));
  });

  it("agrees with the Lezer block start for each CRLF setext block, and round-trips", () => {
    const setextBlocks = computeBlocks(CRLF).filter((b) => b.kind.startsWith("SetextHeading"));
    expect(setextBlocks.length).toBe(2);
    for (const block of setextBlocks) {
      const slug = slugForHeadingAtOffset(CRLF, block.from);
      expect(slug).not.toBeNull();
      const result = resolveSectionAnchor(CRLF, {
        kind: "heading",
        slug: slug as string,
        quote: null,
      });
      expect(result.status).toBe("resolved");
      if (result.status !== "resolved") continue;
      expect(result.start).toBe(block.from);
    }
  });
});
