// @vitest-environment jsdom
//
// DOM-environment unit tests for domSelectionToAnchor (selection-anchor.ts).
//
// These tests require jsdom because they exercise the DOM bridge that walks
// the live DOM tree to find data-sourcepos ancestors. The pure-logic tests
// (parseSourcePos, selectionToAnchor) live in selection-anchor.test.ts (node env).
//
// Key regression guarded here:
//   findSourcePosAncestor must skip inline elements (strong, em, code, a, etc.)
//   that carry data-sourcepos from rehypeSourcePos and walk up to the enclosing
//   block-level element. Before the fix, a selection starting in plain text and
//   ending in a <strong> within the same <p> produced startBlock=<p> and
//   endBlock=<strong> — two different elements → false "multi-block" rejection.

import { describe, expect, it, afterEach } from "vitest";
import { domSelectionToAnchor } from "../src/workspaces/selection-anchor";
import { renderBlockHtml } from "../src/editor/block-render";
import { anchorDisplayText } from "../src/workspaces/anchor-display";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a [data-dm-render-root] > <p data-sourcepos="..."> structure in the
 * document body and return the paragraph element + its render-root wrapper.
 */
function buildBlock(
  sourcepos: string,
  content?: string
): { renderRoot: HTMLElement; para: HTMLElement } {
  const renderRoot = document.createElement("div");
  renderRoot.setAttribute("data-dm-render-root", "");
  const para = document.createElement("p");
  para.setAttribute("data-sourcepos", sourcepos);
  if (content !== undefined) para.textContent = content;
  renderRoot.appendChild(para);
  document.body.appendChild(renderRoot);
  return { renderRoot, para };
}

/**
 * Construct a fake Selection object from a Range and a toString string.
 */
function fakeSelection(range: Range, str: string): Selection {
  return {
    isCollapsed: str.length === 0,
    rangeCount: 1,
    toString: () => str,
    getRangeAt: () => range,
  } as unknown as Selection;
}

afterEach(() => {
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

// ---------------------------------------------------------------------------
// Happy path: plain-text selection within one block
// ---------------------------------------------------------------------------

describe("domSelectionToAnchor — plain text, single block", () => {
  it("returns ok:true with the correct spliceByteOffset for a simple plain-text selection", () => {
    const docSource = "# Plan\n\nship by Q3\n\nOther content.";
    const blockStart = docSource.indexOf("ship by Q3");
    const blockEnd = blockStart + "ship by Q3".length;

    const { para } = buildBlock(`3:1:${blockStart}-3:12:${blockEnd}`, "ship by Q3");

    const textNode = para.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, "ship by Q3".length);

    const result = domSelectionToAnchor(fakeSelection(range, "ship by Q3"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("ship by Q3");
    expect(result.hint.spliceByteOffset).toBe(blockStart);
  });
});

// ---------------------------------------------------------------------------
// CROSS-INLINE selection in one paragraph — SOURCE-DERIVED QUOTE (iter-3 fix)
//
// Mechanism: each selection endpoint is resolved independently to a JS-string
// index into the raw source (the endpoint's nearest data-sourcepos ancestor —
// inline elements ALLOWED — gives the tightest source slice in which to locate
// the endpoint text node). The quote is then the RAW SOURCE between the two
// resolved indices, naturally including inline syntax like ** and []().
//
// This REPLACES the prior behavior, which took sel.toString() (rendered text,
// markup stripped) and ran blockSource.indexOf(quote) — that never matched any
// selection crossing inline markup and silently disabled the Comment button.
//
// Fixture: "Hello **bold** world" renders as
//   <p data-sourcepos="1:1:0-1:21:20">
//     "Hello "
//     <strong data-sourcepos="1:7:6-1:15:14">bold</strong>  // source span "**bold**" (offsets 6..14)
//     " world"
//   </p>
// ---------------------------------------------------------------------------

describe("domSelectionToAnchor — cross-inline selection yields a source-derived quote", () => {
  function buildBoldPara(docSource: string): {
    para: HTMLElement;
    textBefore: Text;
    strong: HTMLElement;
    textAfter: Text;
  } {
    const blockEnd = docSource.length;
    const { para } = buildBlock(`1:1:0-1:${blockEnd + 1}:${blockEnd}`);

    const textBefore = document.createTextNode("Hello ");
    const strong = document.createElement("strong");
    // Inline element also gets data-sourcepos (rehypeSourcePos stamps ALL elements).
    // "**bold**" occupies source offsets 6..14.
    strong.setAttribute("data-sourcepos", "1:7:6-1:15:14");
    strong.textContent = "bold";
    const textAfter = document.createTextNode(" world");
    para.appendChild(textBefore);
    para.appendChild(strong);
    para.appendChild(textAfter);

    return { para, textBefore: textBefore as Text, strong, textAfter: textAfter as Text };
  }

  it("selection from plain text into a <strong> child yields the raw source slice (markup included), not quote-not-found", () => {
    const docSource = "Hello **bold** world";
    const { textBefore, strong } = buildBoldPara(docSource);

    // Rendered selection is "Hello bold". Endpoints:
    //  start = (textBefore "Hello ", offset 0) → source index 0
    //  end   = (strong text "bold", offset 4)  → strong slice "**bold**" (6..14),
    //          indexOf("bold")=2, +offset 4 → 6+2+4 = 12
    // quote = docSource.slice(0, 12) = "Hello **bold"  (ends mid-inline: before closing **)
    const range = document.createRange();
    range.setStart(textBefore, 0);
    range.setEnd(strong.firstChild!, 4);

    const result = domSelectionToAnchor(fakeSelection(range, "Hello bold"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("Hello **bold");
    expect(result.hint.spliceByteOffset).toBe(0);
  });

  it("selection ending past the closing ** (boundary after <strong>) yields the full 'Hello **bold**'", () => {
    const docSource = "Hello **bold** world";
    const { textBefore, textAfter } = buildBoldPara(docSource);

    // end endpoint at the START of the trailing " world" text node → source
    // index 14 (just past the closing **). quote = slice(0,14) = "Hello **bold**".
    const range = document.createRange();
    range.setStart(textBefore, 0);
    range.setEnd(textAfter, 0);

    const result = domSelectionToAnchor(
      fakeSelection(range, "Hello bold"),
      docSource
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("Hello **bold**");
    expect(result.hint.spliceByteOffset).toBe(0);
  });

  it("selection wholly inside a <strong> child resolves against the inline source span ('**bold**')", () => {
    const docSource = "Hello **bold** world";
    const { strong } = buildBoldPara(docSource);

    // Both endpoints inside <strong> text "bold": offsets 0..4.
    // strong slice "**bold**" (6..14): indexOf("bold")=2.
    //   start = 6+2+0 = 8 ; end = 6+2+4 = 12.
    // quote = docSource.slice(8, 12) = "bold". spliceByteOffset = 8.
    const range = document.createRange();
    range.setStart(strong.firstChild!, 0);
    range.setEnd(strong.firstChild!, 4);

    const result = domSelectionToAnchor(fakeSelection(range, "bold"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("bold");
    expect(result.hint.spliceByteOffset).toBe(8); // docSource.indexOf("bold") === 8
    expect(result.hint.spliceByteOffset).toBe(docSource.indexOf("bold"));
  });

  it("UTF-8 multi-byte + inline-markup combined: offsets are JS-string code-unit indices, not UTF-8 bytes", () => {
    // "Café **bold** ☕" — "é" is 1 JS char / 2 UTF-8 bytes; "☕" is 1 JS char / 3 UTF-8 bytes.
    // Layout (JS-string indices):
    //   C(0) a(1) f(2) é(3) space(4) *(5) *(6) b(7) o(8) l(9) d(10) *(11) *(12) space(13) ☕(14)
    // <strong> "**bold**" spans offsets 5..13.
    const docSource = "Café **bold** ☕";
    const blockEnd = docSource.length;
    const { para } = buildBlock(`1:1:0-1:${blockEnd + 1}:${blockEnd}`);

    const textBefore = document.createTextNode("Café ");
    const strong = document.createElement("strong");
    strong.setAttribute("data-sourcepos", `1:6:5-1:14:13`);
    strong.textContent = "bold";
    const textAfter = document.createTextNode(" ☕");
    para.appendChild(textBefore);
    para.appendChild(strong);
    para.appendChild(textAfter);

    // Select rendered "Café bold": start at "Café " offset 0 → source 0;
    // end at start of trailing " ☕" node → source 13 (past closing **).
    // quote = docSource.slice(0, 13) = "Café **bold**".
    const range = document.createRange();
    range.setStart(textBefore, 0);
    range.setEnd(textAfter, 0);

    const result = domSelectionToAnchor(fakeSelection(range, "Café bold"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("Café **bold**");
    expect(result.hint.spliceByteOffset).toBe(0);

    // Guard: the resolved end index (13) is the JS-string index, NOT the UTF-8
    // byte count of the preceding text (which would be larger because é=2 bytes).
    const utf8Bytes = new TextEncoder().encode(docSource.slice(0, 13)).length;
    expect(result.hint.quote.length).toBe(13);
    expect(utf8Bytes).not.toBe(13); // 14 bytes (é adds one) — proves we are NOT counting bytes
  });
});

// ---------------------------------------------------------------------------
// TABLE CELL tests for domSelectionToAnchor
//
// Tables rendered by remark-gfm + rehypeSourcePos look like:
//
//   <table data-sourcepos="1:1:0-3:29:87">
//     <thead data-sourcepos="1:1:0-1:29:28">
//       <tr data-sourcepos="1:1:0-1:29:28">
//         <th data-sourcepos="1:3:2-1:5:4">Col A</th>
//         <th data-sourcepos="1:8:7-1:14:13">Col B</th>
//       </tr>
//     </thead>
//     <tbody data-sourcepos="3:1:58-3:29:87">
//       <tr data-sourcepos="3:1:58-3:29:87">
//         <td data-sourcepos="3:3:60-3:11:68">cell one</td>
//         <td data-sourcepos="3:14:71-3:22:79">cell two</td>
//       </tr>
//     </tbody>
//   </table>
//
// <td> and <th> are in BLOCK_SOURCEPOS_TAGS, so findSourcePosAncestor returns
// the cell element itself. Endpoint resolution then works exactly as for a <p>.
// ---------------------------------------------------------------------------

/** Build a [data-dm-render-root] > <table> > <tbody> > <tr> > <td> structure
 * and return the <td> element. `sourcepos` should be the cell's data-sourcepos
 * in "L:C:startOffset-L:C:endOffset" format. */
function buildTableCell(
  sourcepos: string,
  tag: "td" | "th" = "td"
): { renderRoot: HTMLElement; cell: HTMLElement } {
  const renderRoot = document.createElement("div");
  renderRoot.setAttribute("data-dm-render-root", "");
  const table = document.createElement("table");
  const tbody = document.createElement("tbody");
  const tr = document.createElement("tr");
  const cell = document.createElement(tag);
  cell.setAttribute("data-sourcepos", sourcepos);
  tr.appendChild(cell);
  tbody.appendChild(tr);
  table.appendChild(tbody);
  renderRoot.appendChild(table);
  document.body.appendChild(renderRoot);
  return { renderRoot, cell };
}

describe("domSelectionToAnchor — table cell selections", () => {
  // -------------------------------------------------------------------------
  // Padded cell: markdown source " foo " (with padding spaces, GFM pipe-table
  // cell). The <td> text content is "foo" (renderer trims), but the raw source
  // slice "| foo |" or equivalent retains the spaces. We test that the
  // resolved source slice contains the rendered text and the anchor is correct.
  // -------------------------------------------------------------------------
  it("padded cell: selection of 'foo' inside a <td> resolves to the correct source offset", () => {
    // Markdown: "| foo |" — source offsets 0..7; the cell text "foo" sits at
    // source positions 2..5 within that span.
    // We model the <td> as covering source offsets 0..7 (the whole cell column
    // including pipes and spaces in the slice). The rendered text is "foo".
    const docSource = "| foo |";
    // Cell sourcepos: offsets 0 to 7 (whole line)
    const { cell } = buildTableCell("1:1:0-1:8:7");
    cell.textContent = "foo";

    const textNode = cell.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 3); // "foo"

    const result = domSelectionToAnchor(fakeSelection(range, "foo"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The source slice "| foo |" contains "foo" at index 2 → spliceByteOffset = 0+2 = 2
    expect(result.hint.quote).toBe("foo");
    expect(result.hint.spliceByteOffset).toBe(2);
  });

  // -------------------------------------------------------------------------
  // Code child: <td> containing inline <code data-sourcepos="...">. The
  // selection endpoint is inside the <code> text node. The inline sourcepos
  // gives the tightest source slice ("`val`" in the raw source).
  // -------------------------------------------------------------------------
  it("code child: selection inside an inline <code> within a <td> resolves via the inline sourcepos", () => {
    // Markdown: "| `val` |" — cell source 0..9
    // The <code> wraps "`val`" = offsets 2..7 (backtick-to-backtick inclusive).
    // Rendered text inside <code> is "val"; source slice is "`val`".
    const docSource = "| `val` |";
    const { cell } = buildTableCell("1:1:0-1:10:9");
    const code = document.createElement("code");
    // inline <code> gets data-sourcepos from rehypeSourcePos; "`val`" = 2..7
    code.setAttribute("data-sourcepos", "1:3:2-1:8:7");
    code.textContent = "val";
    cell.appendChild(code);

    const textNode = code.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 3); // "val"

    const result = domSelectionToAnchor(fakeSelection(range, "val"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Inline anchor "`val`" slice (2..7) = "`val`"; indexOf("val") = 1 →
    // spliceByteOffset = 2 + 1 = 3
    expect(result.hint.quote).toBe("val");
    expect(result.hint.spliceByteOffset).toBe(3);
  });

  // -------------------------------------------------------------------------
  // Link child: <td> containing an inline <a> whose LABEL also appears in its
  // URL — e.g. `[STORY-001](…/STORY-001-….md)`. The <a> source slice contains
  // the rendered label text twice, but the second occurrence is the
  // (non-rendered) href. Regression: the disambiguation guard used to bail to
  // "unmappable" here, surfacing "This selection can't be commented on" for
  // every requirement-doc link whose label matches its filename.
  // -------------------------------------------------------------------------
  it("link child: selecting a link label that also appears in its URL resolves to the label, not unmappable", () => {
    const linkSource =
      "[STORY-001](web-delivery-performance/STORY-001-code-split-vendor-chunks.md)";
    const docSource = `| ${linkSource} |`;
    const aStart = docSource.indexOf("[");
    const aEnd = aStart + linkSource.length;

    const { cell } = buildTableCell(`1:1:0-1:${docSource.length + 1}:${docSource.length}`);
    const link = document.createElement("a");
    // Inline <a> gets data-sourcepos from rehypeSourcePos spanning the full
    // `[label](url)` source.
    link.setAttribute(
      "data-sourcepos",
      `1:${aStart + 1}:${aStart}-1:${aEnd + 1}:${aEnd}`
    );
    link.setAttribute("href", "web-delivery-performance/STORY-001-code-split-vendor-chunks.md");
    link.textContent = "STORY-001";
    cell.appendChild(link);

    const textNode = link.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, "STORY-001".length);

    const result = domSelectionToAnchor(fakeSelection(range, "STORY-001"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("STORY-001");
    // The FIRST "STORY-001" (the label), not the copy inside the URL.
    expect(result.hint.spliceByteOffset).toBe(docSource.indexOf("STORY-001"));
  });

  // -------------------------------------------------------------------------
  // Escaped pipe: a cell whose raw source contains "\|" (backslash-escaped pipe).
  // The markdown processor strips the backslash, so the rendered <td> text node
  // contains "a|b", but the source slice is "a\|b". The cell-normalized fallback
  // in resolveEndpointOffset unescapes \| → | and resolves the position, so the
  // result is ok:true and the raw source quote "a\|b" is returned.
  // -------------------------------------------------------------------------
  it("escaped pipe: selection in a cell with '\\|' source resolves via cell-normalized fallback", () => {
    // Raw source: "a\|b" (JS string "a\\|b", 4 chars: a, \, |, b).
    // Rendered cell text: "a|b" (markdown strips the backslash).
    // Primary indexOf("a|b") on "a\|b" → -1; cell-normalized fallback unescapes
    // \| and finds the match, returning the raw source slice "a\|b".
    const docSource = "a\\|b";
    const { cell } = buildTableCell("1:1:0-1:5:4");
    cell.textContent = "a|b";

    const textNode = cell.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 3);

    const result = domSelectionToAnchor(fakeSelection(range, "a|b"), docSource);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The raw source slice (with the backslash escape intact) is returned as the quote.
    expect(result.hint.quote).toBe("a\\|b");
    expect(result.hint.spliceByteOffset).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Collapsed empty selection in a table cell → "empty"
  // -------------------------------------------------------------------------
  it("collapsed empty selection inside a <td> returns ok:false, reason:'empty'", () => {
    const docSource = "| cell |";
    const { cell } = buildTableCell("1:1:0-1:9:8");
    cell.textContent = "cell";

    const textNode = cell.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 2);
    range.setEnd(textNode, 2); // collapsed

    // isCollapsed = true → empty
    const sel: Selection = {
      isCollapsed: true,
      rangeCount: 1,
      toString: () => "",
      getRangeAt: () => range,
    } as unknown as Selection;

    const result = domSelectionToAnchor(sel, docSource);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("empty");
  });

  // -------------------------------------------------------------------------
  // Chip not-prose: selection inside an annotation chip that lives OUTSIDE
  // [data-dm-render-root] → "not-prose". Chips are rendered outside the prose
  // area; findSourcePosAncestor must return null.
  // -------------------------------------------------------------------------
  it("chip not-prose: selection outside [data-dm-render-root] returns ok:false, reason:'not-prose'", () => {
    // Build a chip element that is NOT inside [data-dm-render-root].
    const chip = document.createElement("span");
    chip.setAttribute("data-sourcepos", "1:1:0-1:5:4"); // sourcepos present but no render-root ancestor
    chip.textContent = "chip";
    document.body.appendChild(chip);

    const textNode = chip.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 4);

    const result = domSelectionToAnchor(fakeSelection(range, "chip"), "chip");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("not-prose");

    chip.remove();
  });

  // -------------------------------------------------------------------------
  // Inline-only ok:false: selection where the endpoint is inside an inline
  // element that has NO block-level data-sourcepos ancestor within the render
  // root (e.g. a bare <strong> appended directly to the render root with no
  // enclosing block). findSourcePosAncestor skips inline elements and reaches
  // the render root → returns null → "not-prose".
  // -------------------------------------------------------------------------
  it("inline-only: selection inside a bare inline element with no block ancestor returns ok:false, reason:'not-prose'", () => {
    // A <strong> directly under [data-dm-render-root], no enclosing <p>/<td>.
    // <strong> is NOT in BLOCK_SOURCEPOS_TAGS so findSourcePosAncestor skips it.
    const renderRoot = document.createElement("div");
    renderRoot.setAttribute("data-dm-render-root", "");
    const strong = document.createElement("strong");
    strong.setAttribute("data-sourcepos", "1:1:0-1:7:6");
    strong.textContent = "inline";
    renderRoot.appendChild(strong);
    document.body.appendChild(renderRoot);

    const textNode = strong.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 6);

    const result = domSelectionToAnchor(fakeSelection(range, "inline"), "**inline**");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("not-prose");

    renderRoot.remove();
  });
});

// ---------------------------------------------------------------------------
// Multi-block selection across TWO distinct <p> elements — relaxed gate
// (STORY-002: cross-block selections are ACCEPTED; quote = raw source slice
// from start of first selected text to end of last, spliceByteOffset = startIdx)
// ---------------------------------------------------------------------------

describe("domSelectionToAnchor — multi-block selection across two <p> elements is accepted", () => {
  it("selection spanning two distinct block-level <p> elements returns ok:true with the cross-block raw source slice", () => {
    const docSource = "# Plan\n\nfirst paragraph\n\nsecond paragraph";
    const p1Start = docSource.indexOf("first paragraph");
    const p1End = p1Start + "first paragraph".length;
    const p2Start = docSource.indexOf("second paragraph");
    const p2End = p2Start + "second paragraph".length;

    const renderRoot = document.createElement("div");
    renderRoot.setAttribute("data-dm-render-root", "");

    const para1 = document.createElement("p");
    para1.setAttribute("data-sourcepos", `3:1:${p1Start}-3:16:${p1End}`);
    para1.textContent = "first paragraph";

    const para2 = document.createElement("p");
    para2.setAttribute("data-sourcepos", `5:1:${p2Start}-5:17:${p2End}`);
    para2.textContent = "second paragraph";

    renderRoot.appendChild(para1);
    renderRoot.appendChild(para2);
    document.body.appendChild(renderRoot);

    const range = document.createRange();
    range.setStart(para1.firstChild!, 0); // start at beginning of para1 text
    range.setEnd(para2.firstChild!, 6);   // end 6 chars into para2 text ("second")

    const result = domSelectionToAnchor(fakeSelection(range, "first paragraphsecond"), docSource);

    // Cross-block selection is now ACCEPTED.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // quote = raw source slice from startIdx (p1Start+0) to endIdx (p2Start+6)
    // = "first paragraph\n\nsecond"
    expect(result.hint.quote).toBe("first paragraph\n\nsecond");
    expect(result.hint.spliceByteOffset).toBe(p1Start);
  });
});

// ---------------------------------------------------------------------------
// Multi-block selection across THREE <p> elements — relaxed gate
// (start partway into p1, all of p2, end partway into p3)
// ---------------------------------------------------------------------------

describe("domSelectionToAnchor — multi-block selection across three <p> elements is accepted", () => {
  it("selection spanning three block-level <p> elements returns ok:true with the full cross-block source slice", () => {
    // docSource layout:
    //   "intro text\n\nmiddle block\n\nfinal content"
    //            0           11           24          37
    const docSource = "intro text\n\nmiddle block\n\nfinal content";
    const p1Start = docSource.indexOf("intro text");
    const p1End = p1Start + "intro text".length;
    const p2Start = docSource.indexOf("middle block");
    const p2End = p2Start + "middle block".length;
    const p3Start = docSource.indexOf("final content");
    const p3End = p3Start + "final content".length;

    const renderRoot = document.createElement("div");
    renderRoot.setAttribute("data-dm-render-root", "");

    const para1 = document.createElement("p");
    para1.setAttribute("data-sourcepos", `1:1:${p1Start}-1:11:${p1End}`);
    para1.textContent = "intro text";

    const para2 = document.createElement("p");
    para2.setAttribute("data-sourcepos", `3:1:${p2Start}-3:13:${p2End}`);
    para2.textContent = "middle block";

    const para3 = document.createElement("p");
    para3.setAttribute("data-sourcepos", `5:1:${p3Start}-5:14:${p3End}`);
    para3.textContent = "final content";

    renderRoot.appendChild(para1);
    renderRoot.appendChild(para2);
    renderRoot.appendChild(para3);
    document.body.appendChild(renderRoot);

    // Start 6 chars into p1 ("text"), end 5 chars into p3 ("final")
    const range = document.createRange();
    range.setStart(para1.firstChild!, 6); // "intro " → startIdx = p1Start + 6
    range.setEnd(para3.firstChild!, 5);   // "final" → endIdx = p3Start + 5

    const result = domSelectionToAnchor(
      fakeSelection(range, "textmiddle blockfinal"),
      docSource
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // startIdx = p1Start + 6 = 6; endIdx = p3Start + 5 = 30
    // quote = docSource.slice(6, 30) = "text\n\nmiddle block\n\nfinal"
    expect(result.hint.quote).toBe("text\n\nmiddle block\n\nfinal");
    expect(result.hint.spliceByteOffset).toBe(p1Start + 6);
  });
});

// ---------------------------------------------------------------------------
// Honest rejections are NOT relaxed by the cross-block gate
// (collapsed/empty selection and endpoint outside render root must still fail)
// ---------------------------------------------------------------------------

describe("domSelectionToAnchor — honest rejections remain unaffected by cross-block relaxation", () => {
  it("collapsed selection inside prose still returns ok:false, reason:'empty'", () => {
    const docSource = "# Plan\n\nsome text";
    const pStart = docSource.indexOf("some text");
    const pEnd = pStart + "some text".length;

    const { para } = buildBlock(`3:1:${pStart}-3:10:${pEnd}`, "some text");

    const textNode = para.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 4);
    range.setEnd(textNode, 4); // collapsed

    const sel: Selection = {
      isCollapsed: true,
      rangeCount: 1,
      toString: () => "",
      getRangeAt: () => range,
    } as unknown as Selection;

    const result = domSelectionToAnchor(sel, docSource);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("empty");
  });

  it("selection with endpoint outside [data-dm-render-root] still returns ok:false, reason:'not-prose'", () => {
    // Build a node OUTSIDE any render root (no data-dm-render-root ancestor).
    const outsideEl = document.createElement("span");
    outsideEl.setAttribute("data-sourcepos", "1:1:0-1:5:4");
    outsideEl.textContent = "bare";
    document.body.appendChild(outsideEl);

    const textNode = outsideEl.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 4);

    const result = domSelectionToAnchor(fakeSelection(range, "bare"), "bare");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("not-prose");

    outsideEl.remove();
  });
});

// ---------------------------------------------------------------------------
// GFM table cell selections — cell-normalized fallback
//
// GFM table cells strip leading/trailing whitespace and resolve \| escape
// sequences when rendering. The primary slice.indexOf(text) therefore fails
// for cells with padding or escaped pipes. resolveEndpointOffset falls back to
// cellNormalizedOffset when the sourcepos ancestor is a td or th.
//
// Table structure used in these tests (raw markdown):
//   | Name       | Value   |
//   |------------|---------|
//   | foo        | bar     |
//   | pipe\|col  | content |
//
// rehypeSourcePos stamps data-sourcepos on the <td> elements covering the
// raw cell content between pipes (including surrounding spaces).
// ---------------------------------------------------------------------------

describe("domSelectionToAnchor — table cell selections with cell-normalized fallback", () => {
  /**
   * Build a minimal table-cell DOM fixture inside a render root.
   *
   * `cellSourcepos` is the `data-sourcepos` of the <td> covering the raw cell
   * text in `docSource`. `renderedText` is what the browser displays (trimmed,
   * \| unescaped).
   */
  function buildTableCell(
    docSource: string,
    cellSourcepos: string,
    renderedText: string,
    tag: "td" | "th" = "td"
  ): { renderRoot: HTMLElement; cell: HTMLElement; textNode: Text } {
    const renderRoot = document.createElement("div");
    renderRoot.setAttribute("data-dm-render-root", "");

    const table = document.createElement("table");
    const tbody = document.createElement("tbody");
    const tr = document.createElement("tr");
    const cell = document.createElement(tag);
    cell.setAttribute("data-sourcepos", cellSourcepos);
    const textNode = document.createTextNode(renderedText);
    cell.appendChild(textNode);
    tr.appendChild(cell);
    tbody.appendChild(tr);
    table.appendChild(tbody);
    renderRoot.appendChild(table);
    document.body.appendChild(renderRoot);

    return { renderRoot, cell, textNode };
  }

  it("plain cell text with padding resolves correctly (cell has leading/trailing spaces in source)", () => {
    // Source: "| foo        | bar     |"
    // The <td> sourcepos covers " foo        " (with spaces around "foo").
    // Rendered textNode = "foo" (trimmed by the browser/renderer).
    // Primary indexOf("foo") in " foo        " succeeds at index 1 — this
    // exercises the existing path but also confirms padding doesn't break it.
    const docSource = "| Name | Value |\n|------|-------|\n| foo  | bar   |\n";
    const fooStart = docSource.indexOf("| foo  |") + 2; // index of space before "foo"
    const fooEnd = docSource.indexOf("| bar   |") - 2;   // index past "foo  "

    const { textNode } = buildTableCell(
      docSource,
      `3:1:${fooStart}-3:8:${fooEnd}`,
      "foo"
    );

    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 3);

    const result = domSelectionToAnchor(fakeSelection(range, "foo"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toContain("foo");
  });

  it("cell with escaped pipe \\| resolves via cell-normalized fallback", () => {
    // Source: "| foo\\|bar |"  → rendered text "foo|bar"
    // Primary indexOf("foo|bar") fails because source has "foo\\|bar".
    // The cell-normalized fallback unescapes \| → | and finds the match.
    //
    // Layout (0-indexed within docSource):
    //   docSource = "| foo\\|bar |\n"
    //                0123456789...
    //   <td> sourcepos covers " foo\\|bar " (indices 1..11 of the row).
    //   The cell starts at index 2 in the overall string (after "| ").
    const row = "| foo\\|bar |";
    const docSource = row + "\n";
    // The <td> source slice is " foo\\|bar " — from after the opening "|" to
    // before the closing "|".  We model the sourcepos as covering the whole
    // row for simplicity (the cell-normalized search handles whitespace trim).
    const cellStart = 0;
    const cellEnd = row.length;

    const { textNode } = buildTableCell(
      docSource,
      `1:1:${cellStart}-1:${cellEnd + 1}:${cellEnd}`,
      "foo|bar" // rendered: backslash stripped
    );

    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 7); // "foo|bar".length

    const result = domSelectionToAnchor(fakeSelection(range, "foo|bar"), docSource);

    // The fallback should resolve — result.ok must be true.
    expect(result.ok).toBe(true);
  });

  it("cell-normalized fallback: offset within escaped-pipe text maps to correct source position", () => {
    // Source slice:  " foo\\|bar "
    //   Rendered:    "foo|bar"
    //   Rendered index 4 ('b') maps to source index 6 (after the \| escape).
    //
    // We use a standalone docSource that exactly mirrors the slice so
    // pos.startOffset = 0 and the returned absolute index equals the slice index.
    const docSource = " foo\\|bar ";
    //                  0123456789
    // Rendered "foo|bar":
    //   r[0]='f' → src[1]   r[1]='o' → src[2]   r[2]='o' → src[3]
    //   r[3]='|' → src[5]   (src[4] is '\', consumed as escape)
    //   r[4]='b' → src[6]   r[5]='a' → src[7]   r[6]='r' → src[8]
    const cellStart = 0;
    const cellEnd = docSource.length;

    const { textNode } = buildTableCell(
      docSource,
      `1:1:${cellStart}-1:${cellEnd + 1}:${cellEnd}`,
      "foo|bar"
    );

    // Start endpoint: rendered offset 0 in "foo|bar" → source index 1 (after leading space).
    // End endpoint:   rendered offset 4 in "foo|bar" → source index 6 (after \|).
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 4); // "foo|" → up to 'b'

    const result = domSelectionToAnchor(fakeSelection(range, "foo|"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // quote = docSource.slice(startIdx, endIdx)
    // startIdx: rendered[0] → src[1] → absolute 1
    // endIdx:   rendered[4] → src[6] → absolute 6
    // quote = docSource.slice(1, 6) = "foo\\|"
    expect(result.hint.quote).toBe("foo\\|");
    expect(result.hint.spliceByteOffset).toBe(1);
  });

  it("cell-normalized fallback does NOT fire for non-td/th elements (keeps existing rejection)", () => {
    // A <p> element whose rendered text has a | but no \| in the source — the
    // primary indexOf should find it, and the cell-normalized path must not
    // interfere. Verify that a plain paragraph still works.
    const docSource = "foo | bar";
    const { para } = buildBlock(`1:1:0-1:10:${docSource.length}`, docSource);

    const textNode = para.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, docSource.length);

    const result = domSelectionToAnchor(fakeSelection(range, docSource), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("foo | bar");
  });

  it("genuinely absent text in a td cell returns unmappable (not a false positive)", () => {
    // Even with the cell-normalized fallback, text that does not appear in the
    // cell at all must still produce an unmappable failure, not ok:true.
    const docSource = "| alpha |";
    const { textNode } = buildTableCell(
      docSource,
      `1:1:0-1:${docSource.length + 1}:${docSource.length}`,
      "alpha"
    );

    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, 5);

    // Lie to fakeSelection: claim the selected text is something entirely absent.
    // The endpoint resolution will locate "alpha" (it IS present), so we need a
    // separate scenario: a text node whose content is genuinely not in the slice.
    // We achieve this by swapping the textNode content after building the fixture.
    (textNode as Text).data = "zzzzzz"; // not in docSource at all

    const result = domSelectionToAnchor(fakeSelection(range, "zzzzzz"), docSource);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("unmappable");
  });
});

// ---------------------------------------------------------------------------
// MULTI-CELL TABLE SELECTIONS
//
// Cross-<td>/<th> selections within one table row or across multiple rows.
// Both endpoints land in different cells; the raw source quote spans pipes,
// spaces, newlines, and markup between the cells exactly as it appears in
// the markdown source string.
//
// Fixture helper: buildTableRow builds a render root containing
//   <table> > <tbody> > <tr> with multiple <td> cells, each with an
//   explicit data-sourcepos derived from a known docSource string.
//
// Index notation throughout: all offsets are JS-string code-unit indices
// (UTF-16). No TextEncoder — see file header.
// ---------------------------------------------------------------------------

/**
 * Build a [data-dm-render-root] > <table> > <tbody> > <tr> > <td>* structure
 * and return the <tr> element and each <td> as an array. Each `cells` entry
 * provides the data-sourcepos and rendered text content of one <td>.
 */
function buildTableRow(
  cells: Array<{ sourcepos: string; text: string; tag?: "td" | "th" }>
): { renderRoot: HTMLElement; row: HTMLElement; cellEls: HTMLElement[] } {
  const renderRoot = document.createElement("div");
  renderRoot.setAttribute("data-dm-render-root", "");
  const table = document.createElement("table");
  const tbody = document.createElement("tbody");
  const tr = document.createElement("tr");

  const cellEls: HTMLElement[] = cells.map(({ sourcepos, text, tag = "td" }) => {
    const cell = document.createElement(tag);
    cell.setAttribute("data-sourcepos", sourcepos);
    cell.textContent = text;
    tr.appendChild(cell);
    return cell;
  });

  tbody.appendChild(tr);
  table.appendChild(tbody);
  renderRoot.appendChild(table);
  document.body.appendChild(renderRoot);
  return { renderRoot, row: tr, cellEls };
}

/**
 * Build a [data-dm-render-root] > <table> > <tbody> with multiple <tr> rows.
 * Each row is an array of cell descriptors. Returns all cell elements in row-major order.
 */
function buildMultiRowTable(
  rows: Array<Array<{ sourcepos: string; text: string; tag?: "td" | "th" }>>
): { renderRoot: HTMLElement; cellEls: HTMLElement[][] } {
  const renderRoot = document.createElement("div");
  renderRoot.setAttribute("data-dm-render-root", "");
  const table = document.createElement("table");
  const tbody = document.createElement("tbody");

  const cellEls: HTMLElement[][] = rows.map((rowCells) => {
    const tr = document.createElement("tr");
    const row: HTMLElement[] = rowCells.map(({ sourcepos, text, tag = "td" }) => {
      const cell = document.createElement(tag);
      cell.setAttribute("data-sourcepos", sourcepos);
      cell.textContent = text;
      tr.appendChild(cell);
      return cell;
    });
    tbody.appendChild(tr);
    return row;
  });

  table.appendChild(tbody);
  renderRoot.appendChild(table);
  document.body.appendChild(renderRoot);
  return { renderRoot, cellEls };
}

describe("domSelectionToAnchor — cross-cell multi-cell selections within one table row", () => {
  // -------------------------------------------------------------------------
  // Test 1: three-cell one-row selection
  //
  // docSource = '| CHAT-010 | Adapter read-failure | 🔵 |'
  //
  // Character map (JS-string indices, 🔵 = 2 code units):
  //   0  '|'
  //   1  ' '   <- cell 1 start
  //   2  'C'   <- CHAT-010 start (rendered text start)
  //   3  'H'
  //   4  'A'
  //   5  'T'
  //   6  '-'
  //   7  '0'
  //   8  '1'
  //   9  '0'
  //   10 ' '   <- cell 1 end
  //   11 '|'
  //   12 ' '   <- cell 2 start
  //   13 'A'   ... 'Adapter read-failure'
  //   33 ' '
  //   34 '|'
  //   35 ' '   <- cell 3 start
  //   36 🔵[0] (high surrogate)
  //   37 🔵[1] (low surrogate)
  //   38 ' '
  //   39 '|'
  //
  // Cell sourcepos:
  //   cell 1: covers indices 1..11  (startOffset=1, endOffset=11)
  //   cell 2: covers indices 12..34 (startOffset=12, endOffset=34)
  //   cell 3: covers indices 35..39 (startOffset=35, endOffset=39)
  //
  // Range: cell-1 text 'CHAT-010' at rendered-offset 0 → to cell-3 text '🔵' at rendered-offset 2.
  //
  // Endpoint resolution:
  //   startIdx: cell1 slice=' CHAT-010 ', indexOf('CHAT-010')=1, within=0 → 1+1+0=2
  //   endIdx:   cell3 slice=' 🔵 ',       indexOf('🔵')=1,        within=2 → 35+1+2=38
  //   quote = docSource.slice(2, 38) = 'CHAT-010 | Adapter read-failure | 🔵'
  //   spliceByteOffset = 2
  // -------------------------------------------------------------------------
  it("three-cell one-row: Range from cell-1-text-start to cell-3-text-end yields raw source slice", () => {
    const docSource = "| CHAT-010 | Adapter read-failure | 🔵 |";
    // Verify the docSource matches the expected layout.
    const cell1TextStart = docSource.indexOf("CHAT-010"); // 2
    const cell3Text = "🔵"; // '🔵'
    const cell3TextEnd = docSource.indexOf(cell3Text) + cell3Text.length; // 36+2=38

    const { cellEls } = buildTableRow([
      { sourcepos: "1:2:1-1:12:11",  text: "CHAT-010" },
      { sourcepos: "1:13:12-1:35:34", text: "Adapter read-failure" },
      { sourcepos: "1:36:35-1:40:39", text: cell3Text },
    ]);

    const cell1 = cellEls[0]!;
    const cell3 = cellEls[2]!;

    const range = document.createRange();
    range.setStart(cell1.firstChild!, 0);                  // start of 'CHAT-010'
    range.setEnd(cell3.firstChild!, cell3Text.length);     // end of '🔵'

    const result = domSelectionToAnchor(
      fakeSelection(range, "CHAT-010 | Adapter read-failure | " + cell3Text),
      docSource
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // The quote must be the raw source slice between the two resolved indices.
    const startIdx = docSource.indexOf("CHAT-010");
    const endIdx = docSource.indexOf(cell3Text) + cell3Text.length;
    expect(result.hint.quote).toBe(docSource.slice(startIdx, endIdx));
    expect(result.hint.spliceByteOffset).toBe(startIdx);
  });

  // -------------------------------------------------------------------------
  // Test 2: whole-row selection at cell boundaries (element container offsets)
  //
  // Same docSource as test 1. The Range startContainer is the cell-1 element
  // with offset 0 (before first child), and endContainer is the cell-3 element
  // with offset 1 (after its only child). resolveEndpointOffset descends to
  // the first/last text nodes of the cells, producing the same startIdx/endIdx
  // as test 1. Result: one accepted hint covering three cells.
  // -------------------------------------------------------------------------
  it("whole-row selection at cell element boundaries yields one accepted hint covering all three cells", () => {
    const docSource = "| CHAT-010 | Adapter read-failure | 🔵 |";
    const cell3Text = "🔵";

    const { cellEls } = buildTableRow([
      { sourcepos: "1:2:1-1:12:11",   text: "CHAT-010" },
      { sourcepos: "1:13:12-1:35:34", text: "Adapter read-failure" },
      { sourcepos: "1:36:35-1:40:39", text: cell3Text },
    ]);

    const cell1 = cellEls[0]!;
    const cell3 = cellEls[2]!;

    // Use element containers: offset 0 of cell1 (before its only text child)
    // and offset 1 of cell3 (after its only text child).
    const range = document.createRange();
    range.setStart(cell1, 0);  // resolves to first text node of cell1, offset 0
    range.setEnd(cell3, 1);    // resolves to last text node of cell3, offset text.length

    const result = domSelectionToAnchor(
      fakeSelection(range, "CHAT-010 Adapter read-failure " + cell3Text),
      docSource
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // The quote spans all three cells: raw source from CHAT-010 start to 🔵 end.
    const startIdx = docSource.indexOf("CHAT-010");
    const endIdx = docSource.indexOf(cell3Text) + cell3Text.length;
    expect(result.hint.quote).toBe(docSource.slice(startIdx, endIdx));
    expect(result.hint.spliceByteOffset).toBe(startIdx);
  });
});

describe("domSelectionToAnchor — cross-row selection in a multi-<tr> table", () => {
  // -------------------------------------------------------------------------
  // Test 3: across-rows selection spanning two <tr> elements
  //
  // docSource = '| A | B |\n| C | D |'
  //
  // Character map:
  //   0  '|'
  //   1  ' '   <- row1 cell A sourcepos start
  //   2  'A'   <- cell A text
  //   3  ' '
  //   4  '|'
  //   5  ' '   <- row1 cell B sourcepos start
  //   6  'B'   <- cell B text
  //   7  ' '
  //   8  '|'
  //   9  '\n'
  //   10 '|'
  //   11 ' '   <- row2 cell C sourcepos start
  //   12 'C'   <- cell C text
  //   13 ' '
  //   14 '|'
  //   15 ' '   <- row2 cell D sourcepos start
  //   16 'D'   <- cell D text
  //   17 ' '
  //   18 '|'
  //
  // Range: start at cell A text offset 0, end at cell D text offset 1.
  //
  // Endpoint resolution:
  //   startIdx: cell A slice=' A ', indexOf('A')=1, within=0 → 1+1+0=2
  //   endIdx:   cell D slice=' D ', indexOf('D')=1, within=1 → 15+1+1=17
  //   quote = docSource.slice(2, 17) = 'A | B |\n| C | D'
  //   spliceByteOffset = 2
  // -------------------------------------------------------------------------
  it("across-rows selection: quote spans intermediate row source including pipes and newlines", () => {
    const docSource = "| A | B |\n| C | D |";

    const { cellEls } = buildMultiRowTable([
      [
        { sourcepos: "1:2:1-1:5:4",   text: "A" },
        { sourcepos: "1:6:5-1:9:8",   text: "B" },
      ],
      [
        { sourcepos: "2:2:11-2:5:14",  text: "C" },
        { sourcepos: "2:6:15-2:9:18",  text: "D" },
      ],
    ]);

    const cellA = cellEls[0]![0]!;
    const cellD = cellEls[1]![1]!;

    const range = document.createRange();
    range.setStart(cellA.firstChild!, 0); // start of 'A'
    range.setEnd(cellD.firstChild!, 1);   // end of 'D'

    const result = domSelectionToAnchor(
      fakeSelection(range, "A | B |\n| C | D"),
      docSource
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Quote must span the raw source from 'A' through 'D', including the
    // intermediate pipe characters and the row-separating newline.
    const startIdx = docSource.indexOf("A");
    const endIdx = docSource.lastIndexOf("D") + 1;
    expect(result.hint.quote).toBe(docSource.slice(startIdx, endIdx));
    expect(result.hint.quote).toContain("\n"); // intermediate row newline included
    expect(result.hint.spliceByteOffset).toBe(startIdx);
  });
});

describe("domSelectionToAnchor — escaped-pipe cell raw quote preservation", () => {
  // -------------------------------------------------------------------------
  // Test 4: escaped-pipe cell with \| in the source string.
  //
  // docSource = '| foo\|bar |'   (JS literal: "| foo\\|bar |", length 12)
  //
  // Character map:
  //   0  '|'
  //   1  ' '   <- cell sourcepos start
  //   2  'f'
  //   3  'o'
  //   4  'o'
  //   5  '\'   (backslash)
  //   6  '|'
  //   7  'b'
  //   8  'a'
  //   9  'r'
  //   10 ' '
  //   11 '|'
  //
  // Cell sourcepos covers indices 1..11 (startOffset=1, endOffset=11).
  // Rendered textContent = 'foo|bar' (GFM strips the backslash).
  //
  // Primary indexOf('foo|bar') in ' foo\|bar ' fails (backslash present).
  // cellNormalizedOffset builds rendered='foo|bar ' with srcOffset mapping:
  //   rendered[0]='f'→src[1],  rendered[1]='o'→src[2],  rendered[2]='o'→src[3],
  //   rendered[3]='|'→src[5],  rendered[4]='b'→src[6],  rendered[5]='a'→src[7],
  //   rendered[6]='r'→src[8],  rendered[7]=' '→src[9]
  //
  // matchIdx = rendered.indexOf('foo|bar') = 0
  // sliceIdx = srcOffset[0] = 1
  //
  // For start (offset 0):
  //   renderedEnd = 0, within = srcOffset[0] - 1 = 0
  //   result = 1+0 = 1 → absolute startIdx = 1+1 = 2
  //
  // For end (offset 7 = 'foo|bar'.length):
  //   renderedEnd = 7, srcOffset[7] = 9, within = 9-1 = 8
  //   result = 1+8 = 9 → absolute endIdx = 1+9 = 10
  //
  // quote = docSource.slice(2, 10) = 'foo\|bar'   (raw, backslash preserved)
  // spliceByteOffset = 2
  // -------------------------------------------------------------------------
  it("escaped-pipe cell: returned quote preserves raw \\| (backslash not stripped from quote)", () => {
    // JS string "| foo\\|bar |" represents the markdown source "| foo\|bar |".
    const docSource = "| foo\\|bar |";

    const { cellEls } = buildTableRow([
      { sourcepos: "1:2:1-1:12:11", text: "foo|bar" }, // rendered: backslash stripped
    ]);

    const cell = cellEls[0]!;

    const range = document.createRange();
    range.setStart(cell.firstChild!, 0);
    range.setEnd(cell.firstChild!, "foo|bar".length);

    const result = domSelectionToAnchor(fakeSelection(range, "foo|bar"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // The quote is the raw source slice — the backslash-escape is preserved.
    // docSource.slice(2, 10) = 'foo\|bar' (JS: "foo\\|bar")
    const startIdx = docSource.indexOf("foo\\|bar"); // = 2
    const endIdx = startIdx + "foo\\|bar".length;    // = 10
    expect(result.hint.quote).toBe("foo\\|bar");
    expect(result.hint.quote).toBe(docSource.slice(startIdx, endIdx));
    expect(result.hint.spliceByteOffset).toBe(startIdx);
  });
});

// ---------------------------------------------------------------------------
// CROSS-BOUNDARY PARAGRAPH-TO-TABLE SELECTIONS
//
// These tests cover Range objects that span from a <p> block into a <table>
// (or vice-versa), crossing the blank line and GFM pipe syntax that separates
// them in the raw markdown source.
//
// Fixture docSource (happy path / reverse tests):
//
//   "Para text\n\n| Col A | Col B |\n|-------|-------|\n| cell1 | cell2 |"
//   or with a trailing p:
//   "Para text\n\n| Col A | Col B |\n|-------|-------|\n| cell1 | cell2 |\n\nFollowing prose here."
//
// Character map (JS-string indices):
//
//   Para text (chars 0-8): <p> sourcepos startOffset=0, endOffset=9
//   \n at 9, \n at 10
//   Header row (chars 11-27): "| Col A | Col B |"
//     th 'Col A': sourcepos startOffset=12, endOffset=19  (slice " Col A ")
//     th 'Col B': sourcepos startOffset=20, endOffset=27  (slice " Col B ")
//   \n at 28
//   Delimiter row (chars 29-45): "|-------|-------|"
//   \n at 46
//   Data row (chars 47-63): "| cell1 | cell2 |"
//     td 'cell1': sourcepos startOffset=48, endOffset=55  (slice " cell1 ")
//     td 'cell2': sourcepos startOffset=56, endOffset=63  (slice " cell2 ")
//   (in docSource2) \n at 64, \n at 65
//   Following prose (chars 66-86): "Following prose here."
//     <p> sourcepos startOffset=66, endOffset=87
//
// All offsets are JS-string (UTF-16 code-unit) indices.
// ---------------------------------------------------------------------------

describe("domSelectionToAnchor — cross-boundary paragraph-to-table selections", () => {
  // -------------------------------------------------------------------------
  // Shared helper: build a render root containing a <p> followed by a full
  // GFM table structure (thead + tbody), each element stamped with
  // data-sourcepos values derived from docSource.
  //
  // Returns the paragraph text node, header cell elements (th), and data cell
  // elements (td) so callers can construct Range objects.
  //
  // Structure mirrored from the source comment above:
  //   renderRoot
  //     <p data-sourcepos="1:1:0-1:10:9">Para text</p>
  //     <table>
  //       <thead>
  //         <tr>
  //           <th data-sourcepos="1:2:12-1:9:19">Col A</th>
  //           <th data-sourcepos="1:10:20-1:17:27">Col B</th>
  //         </tr>
  //       </thead>
  //       <tbody>
  //         <tr>
  //           <td data-sourcepos="3:2:48-3:9:55">cell1</td>
  //           <td data-sourcepos="3:10:56-3:17:63">cell2</td>
  //         </tr>
  //       </tbody>
  //     </table>
  // -------------------------------------------------------------------------
  function buildParaAndTable(docSource: string): {
    renderRoot: HTMLElement;
    paraTN: Text;
    thA: HTMLElement;
    thB: HTMLElement;
    tdCell1: HTMLElement;
    tdCell2: HTMLElement;
  } {
    const renderRoot = document.createElement("div");
    renderRoot.setAttribute("data-dm-render-root", "");

    // <p> for "Para text"
    const p = document.createElement("p");
    p.setAttribute("data-sourcepos", "1:1:0-1:10:9");
    const paraTN = document.createTextNode("Para text");
    p.appendChild(paraTN);
    renderRoot.appendChild(p);

    // <table> > <thead> > <tr> > <th>*2
    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const theadRow = document.createElement("tr");

    const thA = document.createElement("th");
    thA.setAttribute("data-sourcepos", "1:2:12-1:9:19"); // slice " Col A "
    thA.textContent = "Col A";

    const thB = document.createElement("th");
    thB.setAttribute("data-sourcepos", "1:10:20-1:17:27"); // slice " Col B "
    thB.textContent = "Col B";

    theadRow.appendChild(thA);
    theadRow.appendChild(thB);
    thead.appendChild(theadRow);
    table.appendChild(thead);

    // <tbody> > <tr> > <td>*2
    const tbody = document.createElement("tbody");
    const tbodyRow = document.createElement("tr");

    const tdCell1 = document.createElement("td");
    tdCell1.setAttribute("data-sourcepos", "3:2:48-3:9:55"); // slice " cell1 "
    tdCell1.textContent = "cell1";

    const tdCell2 = document.createElement("td");
    tdCell2.setAttribute("data-sourcepos", "3:10:56-3:17:63"); // slice " cell2 "
    tdCell2.textContent = "cell2";

    tbodyRow.appendChild(tdCell1);
    tbodyRow.appendChild(tdCell2);
    tbody.appendChild(tbodyRow);
    table.appendChild(tbody);

    renderRoot.appendChild(table);
    document.body.appendChild(renderRoot);

    return { renderRoot, paraTN, thA, thB, tdCell1, tdCell2 };
  }

  // -------------------------------------------------------------------------
  // (1) HAPPY PATH: Range starts partway through the paragraph text and ends
  //     inside the first table cell text (td 'cell1', rendered offset 0).
  //
  //   startContainer = paraTN 'Para text', startOffset=5 → srcIdx = 0+0+5 = 5
  //   endContainer   = tdCell1 text 'cell1', endOffset=0
  //     anchor slice (48..55) = ' cell1 '
  //     indexOf('cell1') in slice = 1
  //     within = min(0, 5) = 0
  //     srcIdx = 48+1+0 = 49
  //
  //   quote = docSource.slice(5, 49) = 'text\n\n| Col A | Col B |\n|-------|-------|\n| '
  //   spliceByteOffset = 5
  //
  // Assert: ok true, quote contains '\n\n' and '|', spliceByteOffset = 5.
  // -------------------------------------------------------------------------
  it("HAPPY PATH: Range from paragraph text into first table cell returns ok:true; quote spans double-newline and pipe syntax", () => {
    const docSource = "Para text\n\n| Col A | Col B |\n|-------|-------|\n| cell1 | cell2 |";

    const { tdCell1, paraTN } = buildParaAndTable(docSource);

    const startIdx = docSource.indexOf("Para text") + 5; // = 5, mid-word 'Para te[xt]'
    // endIdx: td cell1 slice (48..55) = ' cell1 ', indexOf('cell1')=1, within=0 → 48+1+0=49
    const endIdx = 49;

    const range = document.createRange();
    range.setStart(paraTN, 5);                   // 5 chars into 'Para text'
    range.setEnd(tdCell1.firstChild!, 0);        // at start of rendered 'cell1'

    const result = domSelectionToAnchor(fakeSelection(range, "text| Col A |"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Quote must be the contiguous raw source slice
    expect(result.hint.quote).toBe(docSource.slice(startIdx, endIdx));
    // Quote spans the blank-line separator (double newline) and includes pipe syntax
    expect(result.hint.quote).toContain("\n\n");
    expect(result.hint.quote).toContain("|");
    expect(result.hint.spliceByteOffset).toBe(startIdx);
  });

  // -------------------------------------------------------------------------
  // (2) REVERSE: Range starts in the last-row cell (td 'cell2', offset 2) and
  //     ends in a following <p> (prose node) offset 9.
  //
  //   startContainer = tdCell2 text 'cell2', startOffset=2
  //     anchor slice (56..63) = ' cell2 '
  //     indexOf('cell2') in slice = 1
  //     within = min(2, 5) = 2
  //     srcIdx = 56+1+2 = 59
  //
  //   endContainer = following p text 'Following prose here.', endOffset=9
  //     anchor slice (66..87) = 'Following prose here.'
  //     indexOf('Following prose here.') in slice = 0
  //     within = min(9, 21) = 9
  //     srcIdx = 66+0+9 = 75
  //
  //   quote = docSource2.slice(59, 75) = 'll2 |\n\nFollowing'
  //   spliceByteOffset = 59
  //
  // Assert: ok true, one accepted span whose quote spans the cell tail, trailing
  //         pipes and newlines, and following prose.
  // -------------------------------------------------------------------------
  it("REVERSE: Range from last-row cell into following prose returns ok:true; quote spans trailing pipe and newlines", () => {
    const docSource = "Para text\n\n| Col A | Col B |\n|-------|-------|\n| cell1 | cell2 |\n\nFollowing prose here.";

    // Extend the render root built by buildParaAndTable with a second paragraph.
    const { renderRoot, tdCell2 } = buildParaAndTable(docSource);

    const followingP = document.createElement("p");
    followingP.setAttribute("data-sourcepos", "6:1:66-6:22:87"); // 'Following prose here.' at 66..87
    const followingTN = document.createTextNode("Following prose here.");
    followingP.appendChild(followingTN);
    renderRoot.appendChild(followingP);

    // startIdx: tdCell2 slice (56..63), indexOf('cell2')=1, within=2 → 59
    const startIdx = 59;
    // endIdx: following p slice (66..87), indexOf('Following prose here.')=0, within=9 → 75
    const endIdx = 75;

    const range = document.createRange();
    range.setStart(tdCell2.firstChild!, 2);  // 2 chars into 'cell2'
    range.setEnd(followingTN, 9);            // 9 chars into 'Following prose here.'

    const result = domSelectionToAnchor(fakeSelection(range, "ll2Following"), docSource);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Quote is the raw source slice — includes trailing pipe, double newline, and prose
    expect(result.hint.quote).toBe(docSource.slice(startIdx, endIdx));
    expect(result.hint.quote).toContain("|");
    expect(result.hint.quote).toContain("\n");
    expect(result.hint.spliceByteOffset).toBe(startIdx);
  });

  // -------------------------------------------------------------------------
  // (3a) DEGENERATE: Range whose end endpoint is OUTSIDE the render root
  //      returns ok:false, reason:'not-prose'.
  //
  //   endContainer = a bare <span> with no [data-dm-render-root] ancestor.
  //   findSourcePosAncestor(range.endContainer) → null → 'not-prose'.
  // -------------------------------------------------------------------------
  it("DEGENERATE: Range end endpoint outside the render root returns ok:false, reason:'not-prose'", () => {
    const docSource = "Para text\n\n| Col A | Col B |\n|-------|-------|\n| cell1 | cell2 |";

    const { paraTN } = buildParaAndTable(docSource);

    // A bare element with no [data-dm-render-root] ancestor
    const outsideEl = document.createElement("span");
    outsideEl.setAttribute("data-sourcepos", "1:1:0-1:5:4");
    outsideEl.textContent = "bare";
    document.body.appendChild(outsideEl);

    const range = document.createRange();
    range.setStart(paraTN, 3);                      // inside the render root
    range.setEnd(outsideEl.firstChild!, 4);         // OUTSIDE the render root

    const result = domSelectionToAnchor(fakeSelection(range, "a textbare"), docSource);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("not-prose");

    outsideEl.remove();
  });

  // -------------------------------------------------------------------------
  // (3b) DEGENERATE: An unresolvable endpoint (text node content not present
  //      in the source slice) returns ok:false, reason:'unmappable'.
  //
  //   We inject a text node whose .data does not appear anywhere in the
  //   docSource, so resolveEndpointOffset → indexOf → -1 → null → unmappable.
  // -------------------------------------------------------------------------
  it("DEGENERATE: Unresolvable endpoint text returns ok:false, reason:'unmappable'", () => {
    const docSource = "Para text\n\n| Col A | Col B |\n|-------|-------|\n| cell1 | cell2 |";

    const { paraTN, tdCell1 } = buildParaAndTable(docSource);

    // Corrupt the table cell's text so it cannot be found in the source slice.
    // The td's sourcepos slice is ' cell1 ' (48..55); 'zzzzzz' is not present.
    (tdCell1.firstChild as Text).data = "zzzzzz";

    const range = document.createRange();
    range.setStart(paraTN, 5);              // resolvable start
    range.setEnd(tdCell1.firstChild!, 3);   // unresolvable end ('zzzzzz' not in slice)

    const result = domSelectionToAnchor(fakeSelection(range, "textzzzz"), docSource);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("unmappable");
  });
});

// ---------------------------------------------------------------------------
// Issue #208 part A — a rendered text node that STRADDLES a stripped marker.
//
// The render surfaces remove marker spans before markdown parses them (a
// line-start `<!--` otherwise opens a CommonMark HTML block and `skipHtml`
// takes the prose on that line with it). So one rendered text node can span
// bytes that a marker envelope sits inside: `"…are d <!-- @draftmesh… --> and
// listed…"` reaches the DOM as the single text node `"…are d  and listed…"`,
// which the RAW slice does not contain. That used to fail as `unmappable` — a
// live "This selection can't be commented on" on any paragraph holding a
// comment. These render through the real pipeline rather than a hand-built DOM
// so the `data-sourcepos` under test is the one the app actually stamps.
// ---------------------------------------------------------------------------

describe("domSelectionToAnchor — selection across a stripped marker (issue #208)", () => {
  const MARKER =
    '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"private note"}} -->';

  /** Render `source` through the real widget pipeline and hand back its text node. */
  function renderReal(source: string): Text {
    const host = document.createElement("div");
    host.innerHTML = renderBlockHtml(source, 0);
    document.body.appendChild(host);
    const para = host.querySelector("p, li");
    if (para === null) throw new Error("no block rendered");
    const tn = para.firstChild;
    if (tn === null || tn.nodeType !== Node.TEXT_NODE) {
      throw new Error(`expected a leading text node, got ${String(para.innerHTML)}`);
    }
    return tn as Text;
  }

  function select(tn: Text, from: number, to: number, docSource: string) {
    const range = document.createRange();
    range.setStart(tn, from);
    range.setEnd(tn, to);
    return domSelectionToAnchor(fakeSelection(range, tn.data.slice(from, to)), docSource);
  }

  const DOC = `Risks are d ${MARKER} and listed below.`;

  it("resolves a selection AFTER the marker to its raw offsets", () => {
    const tn = renderReal(DOC);
    expect(tn.data).toBe("Risks are d  and listed below.");

    const from = tn.data.indexOf("listed below");
    const result = select(tn, from, from + "listed below".length, DOC);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("listed below");
    expect(result.hint.spliceByteOffset).toBe(DOC.indexOf("listed below"));
  });

  it("resolves a selection BEFORE the marker without swallowing its bytes", () => {
    // The END bias: the endpoint sits exactly where the marker was removed, so
    // it must land BEFORE the envelope, not after it.
    const tn = renderReal(DOC);
    const result = select(tn, 0, "Risks are d ".length, DOC);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("Risks are d ");
    expect(result.hint.quote).not.toContain("<!--");
    expect(result.hint.spliceByteOffset).toBe(0);
  });

  it("spans the marker when the selection genuinely crosses it (raw slice, as stored)", () => {
    // The stored quote is deliberately the raw source slice — re-anchoring
    // searches source — so it DOES carry the envelope here. What must never
    // happen is a human being shown it; `anchorDisplayText` owns that.
    const tn = renderReal(DOC);
    const from = tn.data.indexOf("are d");
    const to = tn.data.indexOf("and listed") + "and listed".length;
    const result = select(tn, from, to, DOC);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe(
      DOC.slice(DOC.indexOf("are d"), DOC.indexOf("and listed") + "and listed".length)
    );
    expect(result.hint.quote).toContain("@draftmesh");
    expect(anchorDisplayText(result.hint.quote)).toBe("are d and listed");
  });

  it("resolves past a marker markdown KEPT, next to one it removed", () => {
    // One envelope is html (removed) and the other is inside an inline CODE
    // span, so markdown renders it verbatim and the render strip leaves it.
    // The retry searches the string the renderer actually produced.
    //
    // HONEST NOTE: this passes under the wider parser-driven rule too — that
    // map is internally consistent, and a KEPT marker always lands in its own
    // `code` element, which the primary `indexOf` path resolves without ever
    // reaching the retry. The case is here because "renderer and retry strip
    // the same bytes" is the invariant the stored offset rests on, and nothing
    // else exercised the mixed shape at all.
    const doc = `Lead \`${MARKER}\` mid ${MARKER} tail.`;
    const host = document.createElement("div");
    host.innerHTML = renderBlockHtml(doc, 0);
    document.body.appendChild(host);
    const para = host.querySelector("p");
    expect(para?.querySelector("code")?.textContent).toBe(MARKER);

    // The text node AFTER the code span: " mid  tail." — the raw slice under
    // the <p> does not contain it, so the marker-stripped retry runs.
    const tail = para!.lastChild as Text;
    expect(tail.data).toBe(" mid  tail.");
    const from = tail.data.indexOf("tail.");
    const range = document.createRange();
    range.setStart(tail, from);
    range.setEnd(tail, from + "tail.".length);
    const result = domSelectionToAnchor(fakeSelection(range, "tail."), doc);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("tail.");
    expect(result.hint.spliceByteOffset).toBe(doc.lastIndexOf("tail."));
  });

  it("resolves inside a list item whose marker sits just past the bullet", () => {
    // A hand edit or a foreign tool writes this (the daemon's `ownLineMarker`
    // never does) — the block used to render as an EMPTY item.
    const doc = `- ${MARKER}**R3.** Invitations sent during setup`;
    const host = document.createElement("div");
    host.innerHTML = renderBlockHtml(doc, 0);
    document.body.appendChild(host);
    const li = host.querySelector("li");
    expect(li?.textContent).toBe("R3. Invitations sent during setup");

    // The tail text node after the <strong>: " Invitations sent during setup".
    const tail = li!.lastChild as Text;
    const from = tail.data.indexOf("Invitations");
    const range = document.createRange();
    range.setStart(tail, from);
    range.setEnd(tail, from + "Invitations".length);
    const result = domSelectionToAnchor(fakeSelection(range, "Invitations"), doc);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("Invitations");
    expect(result.hint.spliceByteOffset).toBe(doc.indexOf("Invitations"));
  });
});

// ---------------------------------------------------------------------------
// Issue #434: a selection spanning a list item's (or blockquote's) wrapped,
// indented continuation line. The rendered text node keeps the "\n" but loses
// the source's continuation prefix ("\n  ", "\n> "), so the plain
// `slice.indexOf(text)` failed and Comment/Ask silently did nothing.
// ---------------------------------------------------------------------------

describe("domSelectionToAnchor — wrapped continuation lines (issue #434)", () => {
  const MARKER =
    '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCE","author":"Ada","payload":{"text":"note"}} -->';

  /** Render `source` through the real widget pipeline; return the text node holding `needle`. */
  function renderAndFind(source: string, needle: string): Text {
    const host = document.createElement("div");
    host.innerHTML = renderBlockHtml(source, 0);
    document.body.appendChild(host);
    const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n !== null; n = walker.nextNode()) {
      if ((n as Text).data.includes(needle)) return n as Text;
    }
    throw new Error(`no text node contains ${JSON.stringify(needle)}: ${host.innerHTML}`);
  }

  function selectText(tn: Text, phrase: string, docSource: string) {
    const from = tn.data.indexOf(phrase);
    if (from === -1) throw new Error(`phrase not in node: ${JSON.stringify(tn.data)}`);
    const range = document.createRange();
    range.setStart(tn, from);
    range.setEnd(tn, from + phrase.length);
    return domSelectionToAnchor(fakeSelection(range, phrase), docSource);
  }

  const PRD = [
    "## Requirements",
    "",
    "- **R1.** Send the welcome email once the admin",
    "  completes workspace setup, never before.",
    "- **R3.** Invitations sent during setup are held",
    "  Before any customer data is processed.",
    "",
  ].join("\n");

  it("a phrase spanning the wrap of a list item resolves to the raw source slice (indent included)", () => {
    const tn = renderAndFind(PRD, "admin\ncompletes");
    expect(tn.data).toContain("admin\ncompletes workspace setup");

    const result = selectText(tn, "admin\ncompletes workspace setup", PRD);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("admin\n  completes workspace setup");
    expect(result.hint.spliceByteOffset).toBe(PRD.indexOf("admin\n  completes"));
    // The stored quote is an exact source slice — what the daemon's
    // resolveAnchor searches for.
    expect(PRD.slice(result.hint.spliceByteOffset, result.hint.spliceByteOffset + result.hint.quote.length)).toBe(
      result.hint.quote
    );
  });

  it("the second requirement's wrapped phrase resolves too", () => {
    const tn = renderAndFind(PRD, "held\nBefore");
    const result = selectText(tn, "are held\nBefore any customer data is processed", PRD);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("are held\n  Before any customer data is processed");
    expect(result.hint.spliceByteOffset).toBe(PRD.indexOf("are held"));
  });

  it("a selection wholly on the continuation line starts after the indent", () => {
    const tn = renderAndFind(PRD, "completes workspace");
    const result = selectText(tn, "completes workspace setup", PRD);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("completes workspace setup");
    expect(result.hint.spliceByteOffset).toBe(PRD.indexOf("completes workspace setup"));
  });

  it("a selection ending right before the wrap never swallows the indent", () => {
    const tn = renderAndFind(PRD, "once the admin\n");
    const result = selectText(tn, "once the admin\n", PRD);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Closing just past the rendered "\n" lands before the indent.
    expect(result.hint.quote).toBe("once the admin\n");
    expect(result.hint.spliceByteOffset).toBe(PRD.indexOf("once the admin"));
  });

  it("an ordered item with a three-space continuation indent resolves", () => {
    const doc = "1. Numbered item that\n   wraps onto three spaces\n   and again.";
    const tn = renderAndFind(doc, "that\nwraps");
    const result = selectText(tn, "item that\nwraps onto three spaces\nand", doc);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("item that\n   wraps onto three spaces\n   and");
    expect(result.hint.spliceByteOffset).toBe(doc.indexOf("item that"));
  });

  it("a blockquote paragraph spanning its '> ' continuation marker resolves", () => {
    const doc = "> Quoted line one\n> continues here and\n> ends.";
    const tn = renderAndFind(doc, "one\ncontinues");
    const result = selectText(tn, "line one\ncontinues here", doc);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("line one\n> continues here");
    expect(result.hint.spliceByteOffset).toBe(doc.indexOf("line one"));
  });

  it("a blockquote nested in a list item tolerates both the indent and the '>'", () => {
    const doc = "- outer\n  > inner quote\n  > wraps here";
    const tn = renderAndFind(doc, "inner quote\nwraps");
    const result = selectText(tn, "quote\nwraps", doc);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("quote\n  > wraps");
    expect(result.hint.spliceByteOffset).toBe(doc.indexOf("quote\n"));
  });

  it("a wrapped item that ALSO carries a stripped marker resolves via the marker retry", () => {
    const doc = `- Send the email ${MARKER}once the admin\n  completes workspace setup.`;
    const tn = renderAndFind(doc, "admin\ncompletes");
    const result = selectText(tn, "admin\ncompletes", doc);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("admin\n  completes");
    expect(result.hint.spliceByteOffset).toBe(doc.indexOf("admin\n  completes"));
  });

  it("a repeated wrapped phrase in one item is pinned by the prior rendered text", () => {
    const doc = "- **Lead** go\n  now and go\n  now again";
    const host = document.createElement("div");
    host.innerHTML = renderBlockHtml(doc, 0);
    document.body.appendChild(host);
    const li = host.querySelector("li")!;
    const tail = li.lastChild as Text;
    expect(tail.data).toBe(" go\nnow and go\nnow again");
    // Select the SECOND "go\nnow".
    const from = tail.data.lastIndexOf("go\nnow");
    const range = document.createRange();
    range.setStart(tail, from);
    range.setEnd(tail, from + "go\nnow".length);
    const result = domSelectionToAnchor(fakeSelection(range, "go\nnow"), doc);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hint.quote).toBe("go\n  now");
    expect(result.hint.spliceByteOffset).toBe(doc.lastIndexOf("go\n  now"));
  });

  it("a long paragraph whose text misses for an unrelated reason (an entity) fails fast, not quadratically", () => {
    // The whitespace-tolerant retry also runs for every text node whose plain
    // indexOf failed for another reason — here the `&amp;` entity renders as
    // "&". It used to allocate two text-length offset maps per candidate start,
    // which froze the tab for seconds on a ~30k-character paragraph (and the
    // guest/phone readers re-run this on every selectionchange).
    const words = Array.from({ length: 8000 }, (_, i) => `w${i % 97}`).join(" ");
    const doc = `Tom &amp; Jerry ${words} end.`;
    const host = document.createElement("div");
    host.innerHTML = renderBlockHtml(doc, 0);
    document.body.appendChild(host);
    const tn = host.querySelector("p")!.firstChild as Text;
    expect(tn.data.length).toBeGreaterThan(30_000);
    const range = document.createRange();
    range.setStart(tn, 10);
    range.setEnd(tn, 30);

    const t0 = performance.now();
    const result = domSelectionToAnchor(fakeSelection(range, tn.data.slice(10, 30)), doc);
    const elapsed = performance.now() - t0;

    // Unchanged outcome (the entity is out of scope here) — only the cost.
    expect(result).toEqual({ ok: false, reason: "unmappable" });
    expect(elapsed).toBeLessThan(1500);
  });

  it("text genuinely absent from the source still fails safe as unmappable", () => {
    const doc = "- alpha\n  beta";
    const { para } = buildBlock(`1:1:0-2:7:${doc.length}`, "alpha\ngamma");
    const tn = para.firstChild as Text;
    const range = document.createRange();
    range.setStart(tn, 0);
    range.setEnd(tn, tn.data.length);
    const result = domSelectionToAnchor(fakeSelection(range, "alpha\ngamma"), doc);
    expect(result).toEqual({ ok: false, reason: "unmappable" });
  });
});
