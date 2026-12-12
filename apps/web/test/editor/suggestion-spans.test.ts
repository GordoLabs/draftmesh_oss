// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { serializeMarker, type Annotation } from "@draftmesh/contracts";
import {
  suggestionsForDoc,
  applySuggestionSpans,
  occurrenceIndexIn,
  type SuggestionSpanItem,
} from "../../src/editor/pm/suggestion-spans";
import { renderBlockHtml } from "../../src/editor/block-render";
import { computeAddMarker } from "@draftmesh/engine/docs/marker-ops";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkDmReferences from "../../src/ui/remark-dm-references";
import { replaceChangedCore } from "../../src/ui/suggestion-diff";

const DOC_CONTENT = "# Plan\n\nship by Q3\n\nOther content.";

function suggestionAnnotation(over: Partial<Annotation> & { payload: Annotation["payload"] }): Annotation {
  return {
    type: "suggestion",
    id: "s-1",
    author: "alice",
    status: "open",
    replies: [],
    spliceByteOffset: 0,
    ...over,
  };
}

/** Embed `annotation`'s serialized marker at the end of `prefix` — mirrors
 *  the daemon's real doc bytes (marker comment inline with prose), same
 *  pattern used by the document-view integration tests. */
function docWithMarker(prefix: string, annotation: Annotation): string {
  const ser = serializeMarker(annotation);
  if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
  return `${prefix}\n${ser.marker}`;
}

describe("suggestionsForDoc", () => {
  it("skips a suggestion whose quote repeats in the table it follows (#1172), as the daemon stamps it orphaned", () => {
    const table = "| ID | Must |\n| -- | ---- |\n| R1 | Yes |\n| R3 | Yes |";
    const ambiguous = suggestionAnnotation({ id: "s-amb", anchor: "Yes", payload: { op: "replace", replacement: "No" } });
    expect(suggestionsForDoc(docWithMarker(table, ambiguous))).toEqual([]);

    const unique = suggestionAnnotation({ id: "s-row", anchor: "| R1 | Yes |", payload: { op: "replace", replacement: "| R1 | No |" } });
    const source = docWithMarker(table, unique);
    const [s] = suggestionsForDoc(source);
    expect(s && source.slice(s.anchorFrom, s.anchorTo)).toBe("| R1 | Yes |");
  });

  it("resolves a replace suggestion to its current anchor span", () => {
    const annotation = suggestionAnnotation({
      id: "s-replace",
      anchor: "ship by Q3",
      payload: { op: "replace", replacement: "ship by Q4" },
    });
    const source = docWithMarker(DOC_CONTENT, annotation);

    const result = suggestionsForDoc(source);

    expect(result).toHaveLength(1);
    const s = result[0]!;
    expect(s.id).toBe("s-replace");
    expect(s.op).toBe("replace");
    expect(s.anchorText).toBe("ship by Q3");
    expect(s.replacement).toBe("ship by Q4");
    expect(source.slice(s.anchorFrom, s.anchorTo)).toBe("ship by Q3");
  });

  it("resolves a delete suggestion with an empty replacement", () => {
    const annotation = suggestionAnnotation({
      id: "s-delete",
      anchor: "Other content.",
      payload: { op: "delete" },
    });
    const source = docWithMarker(DOC_CONTENT, annotation);

    const result = suggestionsForDoc(source);

    expect(result).toHaveLength(1);
    expect(result[0]!.op).toBe("delete");
    expect(result[0]!.replacement).toBe("");
    expect(source.slice(result[0]!.anchorFrom, result[0]!.anchorTo)).toBe("Other content.");
  });

  it("resolves an insert suggestion", () => {
    const annotation = suggestionAnnotation({
      id: "s-insert",
      anchor: "ship by Q3",
      payload: { op: "insert", replacement: " (tentative)" },
    });
    const source = docWithMarker(DOC_CONTENT, annotation);

    const result = suggestionsForDoc(source);

    expect(result).toHaveLength(1);
    expect(result[0]!.op).toBe("insert");
    expect(result[0]!.replacement).toBe(" (tentative)");
    expect(source.slice(result[0]!.anchorFrom, result[0]!.anchorTo)).toBe("ship by Q3");
  });

  it("excludes an orphaned suggestion whose anchor text no longer occurs anywhere in the doc", () => {
    const annotation = suggestionAnnotation({
      id: "s-orphan",
      anchor: "text that was removed entirely",
      payload: { op: "replace", replacement: "whatever" },
    });
    const source = docWithMarker(DOC_CONTENT, annotation);

    expect(suggestionsForDoc(source)).toHaveLength(0);
  });

  it("excludes a suggestion marker with an empty anchor", () => {
    const annotation = suggestionAnnotation({
      id: "s-empty",
      anchor: "",
      payload: { op: "replace", replacement: "whatever" },
    });
    const source = docWithMarker(DOC_CONTENT, annotation);

    expect(suggestionsForDoc(source)).toHaveLength(0);
  });

  it("resolves anchorFrom to the occurrence nearest the marker when the anchor quote repeats (locks nearOffset wiring)", () => {
    const annotation = suggestionAnnotation({
      id: "s-near",
      anchor: "ship by Q3",
      payload: { op: "replace", replacement: "ship by Q4" },
    });
    const ser = serializeMarker(annotation);
    if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);

    // Marker spliced right after the EARLIER occurrence; a second, unrelated
    // occurrence of the same quote appears later in the doc. Without
    // `nearOffset` wiring, `resolveAnchor`'s default last-occurrence
    // tie-break would pick the LATER one instead — this test fails if that
    // wiring regresses.
    const firstOccurrenceEnd = "ship by Q3".length;
    const source =
      `ship by Q3${ser.marker}\n\n` +
      `Some unrelated paragraph in between the two mentions.\n\n` +
      `The old note also said ship by Q3, but that's stale now.`;

    const result = suggestionsForDoc(source);

    expect(result).toHaveLength(1);
    const s = result[0]!;
    expect(source.slice(s.anchorFrom, s.anchorTo)).toBe("ship by Q3");
    expect(s.anchorFrom).toBe(0);
    expect(s.anchorTo).toBe(firstOccurrenceEnd);
  });
});

describe("occurrenceIndexIn", () => {
  it("returns 0 when no occurrence starts before the given position", () => {
    expect(occurrenceIndexIn("abc abc abc", "abc", 0)).toBe(0);
  });

  it("counts occurrences that start strictly before the given position", () => {
    // Occurrences of "abc" start at 0, 4, 8 — only 0 and 4 are < 8.
    expect(occurrenceIndexIn("abc abc abc", "abc", 8)).toBe(2);
  });

  it("counts occurrences that overlap themselves (steps 1 past each match, not past its length)", () => {
    // "aa" matches "aaa" at index 0 and index 1.
    expect(occurrenceIndexIn("aaa", "aa", 3)).toBe(2);
  });

  it("returns 0 for an empty target", () => {
    expect(occurrenceIndexIn("abc abc", "", 5)).toBe(0);
  });

  it("excludes a match inside an inline image's or link's destination and title, but keeps the label (issue #231)", () => {
    const src = 'see ![chart](chart.png "chart title") and [chart](/chart) then chart.';
    const prose = src.lastIndexOf("chart");
    // alt label + link label count; the URL, title, and href do not.
    expect(occurrenceIndexIn(src, "chart", prose)).toBe(2);
    // Offsets are preserved by the blanking: a `before` inside the label
    // still sees everything before it.
    expect(occurrenceIndexIn(src, "chart", src.indexOf("chart") + 1)).toBe(1);
  });

  it("keeps a match inside a code span's literal image/link syntax (rendered as text, not as an image)", () => {
    const src = "see `![chart](chart.png)` then chart.";
    expect(occurrenceIndexIn(src, "chart", src.lastIndexOf("chart"))).toBe(2);
    // An unmatched backtick run is literal, not a code span — the image
    // after it is a real image and its URL is blanked.
    const src2 = "a ` stray ![chart](chart.png) then chart.";
    expect(occurrenceIndexIn(src2, "chart", src2.lastIndexOf("chart"))).toBe(1);
  });

  it("decides what is an image/link with the real parser, not a regex (round-2 verify cases, each a wrong strike under the regex)", () => {
    // Balanced parens in the URL: CommonMark allows them; the whole
    // destination is invisible, so only the alt counts.
    const parens = "see ![chart](img(1)/chart.png) and this chart.";
    expect(occurrenceIndexIn(parens, "chart", parens.lastIndexOf("chart"))).toBe(1);
    // A space in the destination makes it NOT a link: rendered literally, so
    // every byte counts.
    const notLink = "[a report](Q3 report.pdf) and report here.";
    expect(occurrenceIndexIn(notLink, "report", notLink.lastIndexOf("report"))).toBe(2);
    // Indented code renders its image syntax literally.
    const indented = "    ![b](b.png) then b";
    expect(occurrenceIndexIn(indented, "b", indented.lastIndexOf("b"))).toBe(2);
    // Escaped brackets are literal text.
    const escaped = "\\[not a link\\](xyz) and xyz here.";
    expect(occurrenceIndexIn(escaped, "xyz", escaped.lastIndexOf("xyz"))).toBe(1);
    // A raw html node is skipped by the renderer, so its bytes never count.
    const html = 'see <img src="chart.png" alt="chart"> and this chart.';
    expect(occurrenceIndexIn(html, "chart", html.lastIndexOf("chart"))).toBe(0);
    // A GFM autolink literal IS its own visible text.
    const auto = "see https://chart.example/chart and this chart.";
    expect(occurrenceIndexIn(auto, "chart", auto.lastIndexOf("chart"))).toBe(2);
    // A nested image inside a link label: both syntaxes blanked, both labels kept.
    const nested = "see [![chart](chart.png)](https://chart.example) and this chart.";
    expect(occurrenceIndexIn(nested, "chart", nested.lastIndexOf("chart"))).toBe(1);
  });

  it("takes a link's label bounds from the parse: a code span, autolink or html containing `]` inside the label does not end it (round-3 verify)", () => {
    // Label is "a `]` b" — the DOM shows "a ] b"; a bracket scan would end
    // the label at the code span's `]` and blank the visible " b](x".
    const codeSpan = "see [a `]` b](x) and b here.";
    expect(occurrenceIndexIn(codeSpan, "b", codeSpan.lastIndexOf("b"))).toBe(1);
    const imageLabel = "see ![a `]` b](x.png) and b here.";
    expect(occurrenceIndexIn(imageLabel, "b", imageLabel.lastIndexOf("b"))).toBe(1);
    const autolink = "see [go <http://x/a]b> now](u) and now here.";
    expect(occurrenceIndexIn(autolink, "now", autolink.lastIndexOf("now"))).toBe(1);
    const unbalanced = "see [the `a[b` field](x) and field here.";
    expect(occurrenceIndexIn(unbalanced, "field", unbalanced.lastIndexOf("field"))).toBe(1);
    // …and the destination of such a link is still not counted.
    const dest = "see [a `]` b](b/b.png) and b here.";
    expect(occurrenceIndexIn(dest, "b", dest.lastIndexOf("b"))).toBe(1);
  });

  it("an image description may contain a link (legal CommonMark): the label is kept, the destination is not (round-4 verify)", () => {
    const src = "see ![a [q](u) b](zed.png) and zed here, zed again.";
    expect(occurrenceIndexIn(src, "zed", src.lastIndexOf("zed"))).toBe(1);
    expect(occurrenceIndexIn(src, "q", src.indexOf("q"))).toBe(0);
    // Reference forms with their definition in the same text.
    const refs = "![alt][r] and [t][r] and [r] and ![r] then r.\n\n[r]: /r/r \"r\"";
    expect(occurrenceIndexIn(refs, "r", refs.indexOf("then r") + 5)).toBe(2); // the two shortcut labels
    // A link inside an image description that is itself a reference.
    const nested = "see ![a [q][r] b](zed.png) and zed here, zed again.\n\n[r]: /zed";
    expect(occurrenceIndexIn(nested, "zed", nested.lastIndexOf("zed here"))).toBe(0);
    // The NESTED construct's own destination is not counted either (round-5
    // verify): an image description is flattened to alt, so it is parsed on
    // its own to find what is inside it.
    const innerDest = "see ![a [q](zed.png) b](pic.png) and zed here.";
    expect(occurrenceIndexIn(innerDest, "zed", innerDest.lastIndexOf("zed"))).toBe(0);
    const innerImage = "see ![a ![in](zed.png) b](pic.png) and zed here.";
    expect(occurrenceIndexIn(innerImage, "zed", innerImage.lastIndexOf("zed"))).toBe(0);
    const onlyImage = "see ![![only](zed.png)](pic.png) and zed here.";
    expect(occurrenceIndexIn(onlyImage, "zed", onlyImage.lastIndexOf("zed"))).toBe(0);
    const innerRef = "see ![a [q][r] b](pic.png) and zed here.\n\n[r]: /zed";
    expect(occurrenceIndexIn(innerRef, "zed", innerRef.indexOf("zed here"))).toBe(0);
    // …while the labels inside a description still count (they are in the alt).
    const innerLabel = "see ![a [zed](u) b](pic.png) and zed here.";
    expect(occurrenceIndexIn(innerLabel, "zed", innerLabel.lastIndexOf("zed"))).toBe(1);
  });

  it("html and definition-looking bytes inside an image description stay counted: the alt keeps them verbatim (round-6 verify)", () => {
    for (const src of [
      "A ![[r2]: /zed](pic.png) and zed here, zed again.",
      "A ![<div> zed [q](u) x](pic.png) and zed here, zed again.",
      'A ![x <a href="zed">y</a> [q](u)](pic.png) and zed here, zed again.',
      "A ![<script> zed [q](u)](pic.png) and zed here, zed again.",
      // …and the same with a definition elsewhere in the block, which must not change the answer.
      "A ![<script> zed [q](u)](pic.png) and zed here, zed again.\n\n[r]: /x",
    ]) {
      expect(occurrenceIndexIn(src, "zed", src.lastIndexOf("zed")), src).toBe(2);
    }
    // At the top level html IS removed (skipHtml), also inside a link label.
    const top = "A <b>zed</b> and [a <b>zed</b> c](u) and zed here.";
    expect(occurrenceIndexIn(top, "zed", top.lastIndexOf("zed"))).toBe(2);
  });

  it("keeps a comment inside a code span: the renderer shows it, so it counts", () => {
    const src = "see `<!-- chart -->` and this chart.";
    expect(occurrenceIndexIn(src, "chart", src.lastIndexOf("chart"))).toBe(1);
  });

  it("counts an anchor that spans an image by its stripped form, so the index transfers to the DOM-side fallback", () => {
    const src = "![chart](chart.png) here and ![chart](chart.png) here.";
    const anchor = "![chart](chart.png) here";
    expect(occurrenceIndexIn(src, anchor, 0)).toBe(0);
    expect(occurrenceIndexIn(src, anchor, src.lastIndexOf(anchor))).toBe(1);
    // Text on either side of a removed span runs together, as in the DOM.
    const joined = "see ![](x.png)chart and see chart.";
    expect(occurrenceIndexIn(joined, "see chart", joined.lastIndexOf("see chart"))).toBe(1);
  });

  it("excludes a match inside a marker's own HTML-comment envelope (e.g. an earlier suggestion's serialized anchor field)", () => {
    const blockText = "ship by Q3, then ship by Q3 again.";
    const firstEnd = blockText.indexOf("ship by Q3") + "ship by Q3".length;
    const secondStartInBlockText = blockText.lastIndexOf("ship by Q3");

    // A DIFFERENT, earlier suggestion anchored to the same quote — its
    // serialized marker's own `anchor` field textually contains
    // "ship by Q3" a second time, but that occurrence lives inside an HTML
    // comment. `renderBlockHtml` renders with `skipHtml: true`, so this
    // envelope never produces DOM text at all.
    const priorAnnotation = suggestionAnnotation({
      id: "s-prior",
      anchor: "ship by Q3",
      payload: { op: "replace", replacement: "ship by Q4 (prior)" },
    });
    const priorSer = serializeMarker(priorAnnotation);
    if (!priorSer.ok) throw new Error(`test setup: failed to serialize marker: ${priorSer.error}`);

    // Splice the prior marker in right after the FIRST prose occurrence.
    const source = blockText.slice(0, firstEnd) + priorSer.marker + blockText.slice(firstEnd);
    const secondStartInSource = secondStartInBlockText + priorSer.marker.length;
    expect(source.slice(secondStartInSource, secondStartInSource + "ship by Q3".length)).toBe("ship by Q3");

    // Without comment-region exclusion this would count 2 (the first prose
    // mention AND the marker-embedded quote); with it, only the ONE prose
    // occurrence that precedes the second mention counts.
    expect(occurrenceIndexIn(source, "ship by Q3", secondStartInSource)).toBe(1);

    // End-to-end: applying that occurrenceIndex against the rendered DOM
    // (which, like the real pipeline, never contains marker text at all)
    // must land on the SECOND prose occurrence, not the first.
    const root = document.createElement("div");
    root.innerHTML = `<p>${blockText}</p>`;
    applySuggestionSpans(root, [
      { id: "s-current", op: "replace", anchorText: "ship by Q3", replacement: "ship by Q4", occurrenceIndex: 1 },
    ]);
    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(root.querySelector("p")!.firstChild?.textContent).toBe("ship by Q3, then ");
  });

  it("end-to-end via suggestionsForDoc: a real earlier marker's embedded anchor text doesn't inflate the SECOND suggestion's occurrenceIndex", () => {
    const blockText = "ship by Q3, then ship by Q3 again.";
    const firstEnd = blockText.indexOf("ship by Q3") + "ship by Q3".length;
    const secondStartInBlockText = blockText.lastIndexOf("ship by Q3");
    const secondEndInBlockText = secondStartInBlockText + "ship by Q3".length;

    // Marker A: an earlier suggestion anchored at the FIRST occurrence.
    const annotationA = suggestionAnnotation({
      id: "s-A",
      anchor: "ship by Q3",
      payload: { op: "replace", replacement: "A-repl" },
    });
    const serA = serializeMarker(annotationA);
    if (!serA.ok) throw new Error(`test setup: failed to serialize marker: ${serA.error}`);

    // Marker B: the suggestion under test, anchored at the SECOND occurrence.
    const annotationB = suggestionAnnotation({
      id: "s-B",
      anchor: "ship by Q3",
      payload: { op: "replace", replacement: "B-repl" },
    });
    const serB = serializeMarker(annotationB);
    if (!serB.ok) throw new Error(`test setup: failed to serialize marker: ${serB.error}`);

    // Splice marker A right after the FIRST occurrence, then marker B right
    // after the SECOND — mirroring two real suggestion markers coexisting in
    // one block.
    const afterA = blockText.slice(0, firstEnd) + serA.marker + blockText.slice(firstEnd);
    const secondEndAfterA = secondEndInBlockText + serA.marker.length;
    const source = afterA.slice(0, secondEndAfterA) + serB.marker + afterA.slice(secondEndAfterA);

    const results = suggestionsForDoc(source);
    const sA = results.find((r) => r.id === "s-A");
    const sB = results.find((r) => r.id === "s-B");
    expect(sA).toBeDefined();
    expect(sB).toBeDefined();
    // nearOffset wiring: each marker resolves to its OWN proximal occurrence.
    expect(sA!.anchorFrom).toBe(0);
    expect(sB!.anchorFrom).toBe(secondStartInBlockText + serA.marker.length);

    // The fix under test: counting occurrences before sB's anchorFrom must
    // exclude marker A's own embedded "ship by Q3" (inside its HTML comment,
    // physically BEFORE sB's anchor) — otherwise this would be 2, not 1.
    const occurrenceIndex = occurrenceIndexIn(source, sB!.anchorText, sB!.anchorFrom);
    expect(occurrenceIndex).toBe(1);

    // DOM side: render the prose only (no marker text — mirrors
    // renderBlockHtml's skipHtml) and confirm the SECOND occurrence, not the
    // first, gets decorated.
    const root = document.createElement("div");
    root.innerHTML = `<p>${blockText}</p>`;
    applySuggestionSpans(root, [
      { id: sB!.id, op: sB!.op, anchorText: sB!.anchorText, replacement: sB!.replacement, occurrenceIndex },
    ]);
    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(root.querySelector("p")!.firstChild?.textContent).toBe("ship by Q3, then ");
  });
});

describe("applySuggestionSpans", () => {
  function makeRoot(html: string): HTMLElement {
    const root = document.createElement("div");
    root.innerHTML = html;
    return root;
  }

  it("wraps a plain-paragraph replace anchor in del, followed by ins with the replacement", () => {
    const root = makeRoot("<p>ship by Q3 please.</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s1", op: "replace", anchorText: "ship by Q3", replacement: "ship by Q4", occurrenceIndex: 0 },
    ];

    applySuggestionSpans(root, items);

    const del = root.querySelector("del.dm-suggest-del");
    const ins = root.querySelector("ins.dm-suggest-ins");
    expect(del).not.toBeNull();
    expect(ins).not.toBeNull();
    expect(del!.textContent).toBe("ship by Q3");
    expect(del!.getAttribute("data-dm-suggestion-id")).toBe("s1");
    expect(ins!.textContent).toBe("ship by Q4");
    expect(ins!.getAttribute("data-dm-suggestion-id")).toBe("s1");
    expect(del!.nextSibling).toBe(ins);
    expect(root.querySelector("p")!.textContent).toBe("ship by Q3ship by Q4 please.");
  });

  it("wraps an anchor spanning an element boundary in one del per segment, with a single ins after the last", () => {
    const root = makeRoot("<p>foo <strong>bar</strong> baz</p>");
    // "oo bar b" crosses the <strong> boundary on both sides.
    const items: SuggestionSpanItem[] = [
      { id: "s2", op: "replace", anchorText: "oo bar b", replacement: "XX", occurrenceIndex: 0 },
    ];

    applySuggestionSpans(root, items);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels.length).toBe(3);
    for (const del of dels) expect(del.getAttribute("data-dm-suggestion-id")).toBe("s2");
    const inses = root.querySelectorAll("ins.dm-suggest-ins");
    expect(inses.length).toBe(1);
    expect(inses[0]!.textContent).toBe("XX");
    expect(dels[dels.length - 1]!.nextSibling).toBe(inses[0]);
    // del segments keep their own (struck-through, still-present) text; only
    // the ins is genuinely new content: "f" + "oo " + "bar" + " b" (dels) +
    // "XX" (ins) + "az" (untouched remainder).
    expect(root.querySelector("p")!.textContent).toBe("foo bar bXXaz");
  });

  it("delete op wraps the anchor in del only, with no ins", () => {
    const root = makeRoot("<p>Other content.</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s3", op: "delete", anchorText: "Other content.", replacement: "", occurrenceIndex: 0 },
    ];

    applySuggestionSpans(root, items);

    expect(root.querySelector("del.dm-suggest-del")!.textContent).toBe("Other content.");
    expect(root.querySelector("ins.dm-suggest-ins")).toBeNull();
  });

  it("insert op injects an ins right after the anchor with no del", () => {
    const root = makeRoot("<p>ship by Q3.</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s4", op: "insert", anchorText: "ship by Q3", replacement: " (tentative)", occurrenceIndex: 0 },
    ];

    applySuggestionSpans(root, items);

    expect(root.querySelector("del.dm-suggest-del")).toBeNull();
    const ins = root.querySelector("ins.dm-suggest-ins");
    expect(ins).not.toBeNull();
    expect(ins!.textContent).toBe(" (tentative)");
    expect(root.querySelector("p")!.textContent).toBe("ship by Q3 (tentative).");
  });

  it("leaves the DOM unchanged when the anchor text is absent", () => {
    const root = makeRoot("<p>Nothing relevant here.</p>");
    const before = root.innerHTML;

    applySuggestionSpans(root, [
      { id: "s5", op: "replace", anchorText: "not present anywhere", replacement: "whatever", occurrenceIndex: 0 },
    ]);

    expect(root.innerHTML).toBe(before);
  });

  it("renders replacement markup as inert text, never as HTML", () => {
    const root = makeRoot("<p>ship by Q3.</p>");

    applySuggestionSpans(root, [
      { id: "s6", op: "replace", anchorText: "ship by Q3", replacement: "<script>alert(1)</script>", occurrenceIndex: 0 },
    ]);

    expect(root.querySelector("script")).toBeNull();
    const ins = root.querySelector("ins.dm-suggest-ins")!;
    expect(ins.textContent).toBe("<script>alert(1)</script>");
    expect(ins.children.length).toBe(0);
  });

  it("skips a second suggestion whose anchor overlaps the first's injected span (no nesting)", () => {
    const root = makeRoot("<p>ship by Q3 please.</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s7a", op: "replace", anchorText: "ship by Q3", replacement: "ship by Q4", occurrenceIndex: 0 },
      { id: "s7b", op: "replace", anchorText: "by Q3", replacement: "SOMETHING", occurrenceIndex: 0 },
    ];

    applySuggestionSpans(root, items);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels.length).toBe(1);
    expect(dels[0]!.getAttribute("data-dm-suggestion-id")).toBe("s7a");
    const inses = root.querySelectorAll("ins.dm-suggest-ins");
    expect(inses.length).toBe(1);
    expect(inses[0]!.getAttribute("data-dm-suggestion-id")).toBe("s7a");
  });

  it("targets the SECOND DOM occurrence when occurrenceIndex is 1, not the first", () => {
    const root = makeRoot("<p>ship by Q3, then ship by Q3 again.</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s8", op: "replace", anchorText: "ship by Q3", replacement: "ship by Q4", occurrenceIndex: 1 },
    ];

    applySuggestionSpans(root, items);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels.length).toBe(1);
    // The FIRST occurrence is untouched plain text preceding the del.
    expect(root.querySelector("p")!.firstChild?.textContent).toBe("ship by Q3, then ");
    expect(dels[0]!.textContent).toBe("ship by Q3");
  });

  it("falls back to the FIRST DOM occurrence when occurrenceIndex exceeds how many times the anchor appears in the rendered block", () => {
    const root = makeRoot("<p>ship by Q3 only once here.</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s9", op: "replace", anchorText: "ship by Q3", replacement: "ship by Q4", occurrenceIndex: 3 },
    ];

    applySuggestionSpans(root, items);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels.length).toBe(1);
    expect(dels[0]!.textContent).toBe("ship by Q3");
    // it's the first (only) ELEMENT child — Range.surroundContents can leave
    // an empty leading Text node when the match starts at offset 0, so check
    // element order rather than raw firstChild identity.
    expect(root.querySelector("p")!.children[0]).toBe(dels[0]);
  });

  it("end-to-end: decorates the SECOND occurrence of a duplicated anchor when the marker is anchored there", () => {
    const blockText = "ship by Q3, then ship by Q3 again.";
    const secondStart = blockText.lastIndexOf("ship by Q3");
    const secondEnd = secondStart + "ship by Q3".length;
    const annotation = suggestionAnnotation({
      id: "s-2nd",
      anchor: "ship by Q3",
      payload: { op: "replace", replacement: "ship by Q4" },
    });
    const ser = serializeMarker(annotation);
    if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
    // Marker spliced right after the SECOND occurrence — mirrors how the
    // daemon physically places a suggestion marker: right after its anchored
    // quote.
    const source = blockText.slice(0, secondEnd) + ser.marker + blockText.slice(secondEnd);

    const suggestions = suggestionsForDoc(source);
    expect(suggestions).toHaveLength(1);
    const s = suggestions[0]!;
    expect(s.anchorFrom).toBe(secondStart); // marker-proximal occurrence

    // Mirror buildDecorations' block-relative occurrenceIndex computation
    // (the whole doc is one "block" here, so b.from = 0).
    const occurrenceIndex = occurrenceIndexIn(source, s.anchorText, s.anchorFrom);
    expect(occurrenceIndex).toBe(1); // one prior occurrence (the first mention)

    const root = document.createElement("div");
    root.innerHTML = `<p>${source}</p>`;
    applySuggestionSpans(root, [
      { id: s.id, op: s.op, anchorText: s.anchorText, replacement: s.replacement, occurrenceIndex },
    ]);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.textContent).toBe("ship by Q3");
    // the FIRST mention remains untouched plain text preceding the del.
    expect(root.querySelector("p")!.firstChild?.textContent).toBe("ship by Q3, then ");
  });

  it("end-to-end: decorates the FIRST occurrence of a duplicated anchor when the marker is anchored there", () => {
    const blockText = "ship by Q3, then ship by Q3 again.";
    const firstStart = blockText.indexOf("ship by Q3");
    const firstEnd = firstStart + "ship by Q3".length;
    const annotation = suggestionAnnotation({
      id: "s-1st",
      anchor: "ship by Q3",
      payload: { op: "replace", replacement: "ship by Q4" },
    });
    const ser = serializeMarker(annotation);
    if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
    // Marker spliced right after the FIRST occurrence.
    const source = blockText.slice(0, firstEnd) + ser.marker + blockText.slice(firstEnd);

    const suggestions = suggestionsForDoc(source);
    expect(suggestions).toHaveLength(1);
    const s = suggestions[0]!;
    expect(s.anchorFrom).toBe(firstStart);

    const occurrenceIndex = occurrenceIndexIn(source, s.anchorText, s.anchorFrom);
    expect(occurrenceIndex).toBe(0);

    const root = document.createElement("div");
    root.innerHTML = `<p>${source}</p>`;
    applySuggestionSpans(root, [
      { id: s.id, op: s.op, anchorText: s.anchorText, replacement: s.replacement, occurrenceIndex },
    ]);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.textContent).toBe("ship by Q3");
    // this del is the first ELEMENT child — the FIRST occurrence (see the
    // note above on Range.surroundContents' leading empty Text node).
    expect(root.querySelector("p")!.children[0]).toBe(dels[0]);
  });

  it("resolves three same-anchor replace suggestions to their own occurrence each, regardless of input order", () => {
    // Regression for the display bug: occurrenceIndex is resolved against
    // the PRISTINE DOM up front, so the k-th same-anchor item always lands on
    // the true k-th occurrence — never renumbered against a DOM already
    // mutated by earlier items. Items are passed in ascending occurrenceIndex
    // order (0, 1, 2); this ordering was verified to fail against the
    // pre-fix algorithm and pass post-fix, unlike other permutations that
    // happen to pass either way.
    const root = makeRoot("<p>foo foo foo</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s-occ0", op: "replace", anchorText: "foo", replacement: "FIRST", occurrenceIndex: 0 },
      { id: "s-occ1", op: "replace", anchorText: "foo", replacement: "SECOND", occurrenceIndex: 1 },
      { id: "s-occ2", op: "replace", anchorText: "foo", replacement: "THIRD", occurrenceIndex: 2 },
    ];

    applySuggestionSpans(root, items);

    const p = root.querySelector("p")!;
    const dels = Array.from(p.querySelectorAll("del.dm-suggest-del"));
    expect(dels).toHaveLength(3);
    // Each del's position in the rendered text (via document order of
    // elements) must match its own occurrence, not the order items were
    // passed in.
    const idsInDomOrder = dels.map((d) => d.getAttribute("data-dm-suggestion-id"));
    expect(idsInDomOrder).toEqual(["s-occ0", "s-occ1", "s-occ2"]);
    for (const del of dels) expect(del.textContent).toBe("foo");
    // Each del is immediately followed by its OWN ins (same id).
    for (const del of dels) {
      const id = del.getAttribute("data-dm-suggestion-id");
      const ins = del.nextSibling as HTMLElement;
      expect(ins.matches("ins.dm-suggest-ins")).toBe(true);
      expect(ins.getAttribute("data-dm-suggestion-id")).toBe(id);
    }
    expect(p.textContent).toBe("fooFIRST fooSECOND fooTHIRD");
  });

  it("skips a second item with the SAME anchorText and SAME occurrenceIndex as an earlier one (collision, not a shift)", () => {
    const root = makeRoot("<p>ship by Q3 please.</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s-first", op: "replace", anchorText: "ship by Q3", replacement: "A", occurrenceIndex: 0 },
      { id: "s-second", op: "replace", anchorText: "ship by Q3", replacement: "B", occurrenceIndex: 0 },
    ];

    applySuggestionSpans(root, items);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    const inses = root.querySelectorAll("ins.dm-suggest-ins");
    // Only the first-come item renders anywhere — the second is dropped
    // entirely, not re-targeted at some other occurrence (there isn't one).
    expect(dels).toHaveLength(1);
    expect(dels[0]!.getAttribute("data-dm-suggestion-id")).toBe("s-first");
    expect(inses).toHaveLength(1);
    expect(inses[0]!.getAttribute("data-dm-suggestion-id")).toBe("s-first");
    for (const el of [...Array.from(dels), ...Array.from(inses)]) {
      expect(el.getAttribute("data-dm-suggestion-id")).not.toBe("s-second");
    }
  });

  it("an insert and a replace anchored at the same occurrence don't collide (insert claims only a zero-length boundary point)", () => {
    // Documents the chosen collision behavior for the insert/replace mix:
    // an insert's claim is the zero-length point right after its anchor, not
    // the anchor's own [start, end) span, so it never overlaps a replace's
    // del range over that same anchor text — both render.
    const root = makeRoot("<p>ship by Q3 please.</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s-insert", op: "insert", anchorText: "ship by Q3", replacement: " (tentative)", occurrenceIndex: 0 },
      { id: "s-replace", op: "replace", anchorText: "ship by Q3", replacement: "ship by Q4", occurrenceIndex: 0 },
    ];

    applySuggestionSpans(root, items);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    const inses = root.querySelectorAll("ins.dm-suggest-ins");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.getAttribute("data-dm-suggestion-id")).toBe("s-replace");
    expect(dels[0]!.textContent).toBe("ship by Q3");
    // Both the insert's own <ins> and the replace's own <ins> render.
    expect(inses).toHaveLength(2);
    const insIds = Array.from(inses).map((i) => i.getAttribute("data-dm-suggestion-id"));
    expect(insIds).toContain("s-insert");
    expect(insIds).toContain("s-replace");
    expect(root.querySelector("p")!.textContent).toBe("ship by Q3ship by Q4 (tentative) please.");
  });

  it("skips an insert whose anchor ends STRICTLY INSIDE an earlier replace/delete's claimed range, without throwing", () => {
    // Regression: a zero-length insert claim used to never collide with
    // anything, including a range it falls strictly inside of. Since
    // descending-claimStart sorting would apply this insert (its point sits
    // in the middle of the replace's range) BEFORE the replace, the shared
    // text node would get split at the insert's point first, truncating the
    // node the replace's recorded segment (node, start, end) refers to —
    // its later `range.setEnd` at the wider `end` offset would then throw
    // IndexSizeError. The fix: a point strictly inside another claimed range
    // now counts as a collision, so the later item (the insert here) is
    // skipped outright, and the call never throws.
    const root = makeRoot("<p>abcdefghij</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s-replace", op: "replace", anchorText: "cdefgh", replacement: "XYZ", occurrenceIndex: 0 },
      // "cde" ends at offset 5, strictly inside the replace's [2, 8) range.
      { id: "s-insert", op: "insert", anchorText: "cde", replacement: "!!!", occurrenceIndex: 0 },
    ];

    expect(() => applySuggestionSpans(root, items)).not.toThrow();

    const dels = root.querySelectorAll("del.dm-suggest-del");
    const inses = root.querySelectorAll("ins.dm-suggest-ins");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.getAttribute("data-dm-suggestion-id")).toBe("s-replace");
    expect(dels[0]!.textContent).toBe("cdefgh");
    // Only the replace's own ins renders — the insert was skipped entirely.
    expect(inses).toHaveLength(1);
    expect(inses[0]!.getAttribute("data-dm-suggestion-id")).toBe("s-replace");
    expect(root.querySelector("p")!.textContent).toBe("abcdefghXYZij");
  });

  it("applies an insert whose anchor ends exactly at another item's claimStart without throwing (boundary tie, not a collision)", () => {
    // Regression: this ties claimStart (both 3) between the insert's point
    // and the replace's range start. Descending-claimStart sort alone
    // doesn't say which applies first on a tie; the fix breaks ties by
    // descending claimEnd, so the nonzero replace range (end 8) always
    // applies before the zero-length point (end 3) tied to its start. That
    // ordering keeps the point's later `range.setStart` at offset 3 valid
    // (the replace's split always truncates the shared node to at least
    // offset 3, its own start) — applying the point first would instead
    // leave the node's later `range.setEnd` at offset 8 out of bounds.
    const root = makeRoot("<p>abcdefghij</p>");
    const items: SuggestionSpanItem[] = [
      { id: "s-replace", op: "replace", anchorText: "defgh", replacement: "XYZ", occurrenceIndex: 0 },
      // "abc" ends at offset 3, exactly where the replace's range starts.
      { id: "s-insert", op: "insert", anchorText: "abc", replacement: "!!!", occurrenceIndex: 0 },
    ];

    expect(() => applySuggestionSpans(root, items)).not.toThrow();

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.getAttribute("data-dm-suggestion-id")).toBe("s-replace");
    expect(dels[0]!.textContent).toBe("defgh");
    const inses = root.querySelectorAll("ins.dm-suggest-ins");
    expect(inses).toHaveLength(2);
    const insIds = Array.from(inses).map((i) => i.getAttribute("data-dm-suggestion-id"));
    expect(insIds).toContain("s-insert");
    expect(insIds).toContain("s-replace");
    // The insert's own ins sits right before the del (its anchor ends
    // exactly where the del's anchor begins).
    expect(root.querySelector("p")!.textContent).toBe("abc!!!defghXYZij");
  });
});

// Live-reported 2026-07-07: a type-over whose selection crossed a `**bold**`
// boundary captured a raw anchor containing the `**` delimiters; the rendered
// text has none, the exact match failed, and the suggestion silently degraded
// to a bare chip that read as a comment. The stripped-anchor fallback (and
// display-only stripping of the replacement) is what keeps such suggestions
// visibly rendered in place.
describe("stripInlineMarkdown + cross-boundary anchor fallback", () => {
  it("strips inline delimiters and collapses link/image syntax, leaving plain text alone", async () => {
    const { stripInlineMarkdown } = await import("../../src/editor/pm/suggestion-spans");
    expect(stripInlineMarkdown("a **bold** word")).toBe("a bold word");
    expect(stripInlineMarkdown("mix of *em*, __strong__, ~~gone~~ and `code`")).toBe(
      "mix of em, strong, gone and code"
    );
    expect(stripInlineMarkdown("see [the docs](https://x.example) and ![alt](img.png)")).toBe(
      "see the docs and alt"
    );
    // Intraword underscores are NOT emphasis in GFM — must survive.
    expect(stripInlineMarkdown("keep foo_bar as_is")).toBe("keep foo_bar as_is");
    expect(stripInlineMarkdown("plain text unchanged")).toBe("plain text unchanged");
  });

  it("an anchor containing bold delimiters still decorates the rendered text via the stripped fallback", () => {
    const root = document.createElement("div");
    // Rendered DOM for source `This is a demo **document** today.`
    root.innerHTML = "<p>This is a demo <strong>document</strong> today.</p>";

    const items: SuggestionSpanItem[] = [
      {
        id: "s-cross",
        op: "replace",
        anchorText: "a demo **document**", // raw source window, crosses the bold boundary
        replacement: "a sample **document**",
        occurrenceIndex: 0,
      },
    ];
    applySuggestionSpans(root, items);

    const dels = Array.from(root.querySelectorAll('del[data-dm-suggestion-id="s-cross"]'));
    expect(dels.length).toBeGreaterThan(0);
    expect(dels.map((d) => d.textContent).join("")).toBe("a demo document");

    const ins = root.querySelector('ins[data-dm-suggestion-id="s-cross"]');
    expect(ins).not.toBeNull();
    // Replacement displays as it would READ once accepted — delimiters stripped.
    expect(ins!.textContent).toBe("a sample document");
  });

  it("a genuinely absent anchor still renders nothing (fallback also missing)", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>Entirely different prose.</p>";
    applySuggestionSpans(root, [
      {
        id: "s-gone",
        op: "replace",
        anchorText: "**vanished text**",
        replacement: "x",
        occurrenceIndex: 0,
      },
    ]);
    expect(root.querySelector("del, ins")).toBeNull();
  });
});

// Issue #231 (residual of #170): the rendered-DOM walk gives an `<img>` the
// width of its alt text, so a suggestion whose anchor window crosses an
// inline image decorates in Viewing the same way it already did in Editing /
// type-over Suggesting — instead of degrading to a bare chip because the
// source-side projection (`![alt](url)` → alt) had a width the DOM side
// lacked. Hand-written roots below are what `renderBlockHtml` emits for the
// source quoted in each case; the last two cases render for real.
describe("applySuggestionSpans over an inline image (issue #231)", () => {
  function makeRoot(html: string): HTMLElement {
    const root = document.createElement("div");
    root.innerHTML = html;
    return root;
  }

  it("a replace whose anchor spans an image strikes the prose on both sides AND the picture, ins after the last del", () => {
    // Source: `see ![the chart](chart.png) here today.`
    const root = makeRoot('<p>see <img src="chart.png" alt="the chart"> here today.</p>');
    applySuggestionSpans(root, [
      {
        id: "s-img",
        op: "replace",
        anchorText: "see ![the chart](chart.png) here", // raw window, crosses the image
        replacement: "see ![the chart](chart.png) there",
        occurrenceIndex: 0,
      },
    ]);

    const dels = root.querySelectorAll('del[data-dm-suggestion-id="s-img"]');
    expect(dels).toHaveLength(3);
    expect(dels[0]!.textContent).toBe("see ");
    // The whole picture sits inside its own del — moved, never cloned.
    expect(dels[1]!.querySelector("img")).not.toBeNull();
    expect(dels[1]!.textContent).toBe("");
    expect(root.querySelectorAll("img")).toHaveLength(1);
    expect(dels[2]!.textContent).toBe(" here");

    const ins = root.querySelector('ins[data-dm-suggestion-id="s-img"]');
    expect(ins).not.toBeNull();
    expect(dels[2]!.nextSibling).toBe(ins);
    // Replacement reads as it would once accepted (image syntax → alt).
    expect(ins!.textContent).toBe("see the chart there");
    // Prose past the anchor is untouched.
    expect(root.querySelector("p")!.lastChild!.textContent).toBe(" today.");
  });

  it("an anchor that touches only PART of the alt text strikes the whole picture (an image has no interior positions)", () => {
    const root = makeRoot('<p>see <img src="chart.png" alt="the chart"> here.</p>');
    applySuggestionSpans(root, [
      { id: "s-alt", op: "replace", anchorText: "chart", replacement: "graph", occurrenceIndex: 0 },
    ]);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    const img = root.querySelector("img")!;
    expect(img.parentElement).toBe(dels[0]);
    const ins = root.querySelector("ins.dm-suggest-ins")!;
    expect(dels[0]!.nextSibling).toBe(ins);
    expect(ins.textContent).toBe("graph");
    // Text on either side of the picture is not struck.
    expect(root.querySelector("p")!.firstChild!.textContent).toBe("see ");
    expect(root.querySelector("p")!.lastChild!.textContent).toBe(" here.");
  });

  it("a delete spanning an image strikes it with no ins", () => {
    const root = makeRoot('<p>see <img src="chart.png" alt="the chart"> here.</p>');
    applySuggestionSpans(root, [
      { id: "s-del", op: "delete", anchorText: "![the chart](chart.png) here", replacement: "", occurrenceIndex: 0 },
    ]);

    const dels = root.querySelectorAll('del[data-dm-suggestion-id="s-del"]');
    expect(dels).toHaveLength(2);
    expect(dels[0]!.querySelector("img")).not.toBeNull();
    expect(dels[1]!.textContent).toBe(" here");
    expect(root.querySelector("ins")).toBeNull();
    expect(root.querySelector("p")!.firstChild!.textContent).toBe("see ");
  });

  it("an insert whose anchor ends at the image lands its ins right after the picture, picture untouched", () => {
    const root = makeRoot('<p>see <img src="chart.png" alt="the chart"> here.</p>');
    applySuggestionSpans(root, [
      { id: "s-ins", op: "insert", anchorText: "see ![the chart](chart.png)", replacement: " (fig. 1)", occurrenceIndex: 0 },
    ]);

    expect(root.querySelector("del")).toBeNull();
    const img = root.querySelector("img")!;
    const ins = root.querySelector('ins[data-dm-suggestion-id="s-ins"]')!;
    expect(img.nextSibling).toBe(ins);
    expect(ins.textContent).toBe(" (fig. 1)");
    expect(root.querySelector("p")!.textContent).toBe("see  (fig. 1) here.");
  });

  it("an insert and a replace anchored at the same image both render, and the insertion is not struck through", () => {
    // Same boundary rule as the text case: the insert claims only the
    // zero-length point at the alt's END, which never collides with the
    // replace's range over the alt. It applies first (higher claimStart), so
    // its ins lands after the still-unwrapped <img>; the replace's <del> then
    // takes the image's place in front of it — del, ins(replace), ins(insert),
    // exactly the order the text path produces.
    const root = makeRoot('<p>see <img src="chart.png" alt="the chart"> here.</p>');
    applySuggestionSpans(root, [
      { id: "s-insert", op: "insert", anchorText: "![the chart](chart.png)", replacement: " (fig. 1)", occurrenceIndex: 0 },
      { id: "s-replace", op: "replace", anchorText: "the chart", replacement: "the graph", occurrenceIndex: 0 },
    ]);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.getAttribute("data-dm-suggestion-id")).toBe("s-replace");
    expect(dels[0]!.querySelector("img")).not.toBeNull();
    const inses = Array.from(root.querySelectorAll("ins.dm-suggest-ins"));
    expect(inses.map((i) => i.getAttribute("data-dm-suggestion-id"))).toEqual(["s-replace", "s-insert"]);
    for (const ins of inses) expect(ins.closest("del")).toBeNull();
    expect(dels[0]!.nextSibling).toBe(inses[0]);
    expect(inses[0]!.nextSibling).toBe(inses[1]);
  });

  it("an image with an EMPTY alt has no width: prose either side still matches as before and the picture is left alone", () => {
    // Source: `ship ![](x.png) by Q3` → stripped anchor `ship  by Q3` (two
    // spaces) — the rendered text has the same two spaces around the picture.
    const root = makeRoot('<p>ship <img src="x.png" alt=""> by Q3 please.</p>');
    applySuggestionSpans(root, [
      { id: "s-empty", op: "replace", anchorText: "ship ![](x.png) by Q3", replacement: "ship by Q4", occurrenceIndex: 0 },
    ]);

    const dels = root.querySelectorAll('del[data-dm-suggestion-id="s-empty"]');
    expect(dels).toHaveLength(2);
    expect(dels[0]!.textContent).toBe("ship ");
    expect(dels[1]!.textContent).toBe(" by Q3");
    const img = root.querySelector("img")!;
    expect(img.closest("del")).toBeNull();
    // (Element siblings: surroundContents over a WHOLE text node leaves an
    // empty text node behind, which is how the DOM has always behaved here.)
    expect(img.previousElementSibling).toBe(dels[0]);
    expect(img.nextElementSibling).toBe(dels[1]);
  });

  it("two ranges that each touch part of one image's alt collide (the second is skipped) — never nested dels", () => {
    // findSpan widens a match touching an alt to the WHOLE alt before the
    // claim is made, so "aX" claims [0,3) and "Yb" claims [1,4): overlap.
    const root = makeRoot('<p>a<img src="x.png" alt="XY">b</p>');
    applySuggestionSpans(root, [
      { id: "one", op: "replace", anchorText: "aX", replacement: "Q", occurrenceIndex: 0 },
      { id: "two", op: "replace", anchorText: "Yb", replacement: "R", occurrenceIndex: 0 },
    ]);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(Array.from(dels).map((d) => d.getAttribute("data-dm-suggestion-id"))).toEqual(["one", "one"]);
    expect(root.querySelector("del del")).toBeNull();
    expect(root.querySelectorAll("img")).toHaveLength(1);
    expect(root.querySelectorAll("ins")).toHaveLength(1);
    expect(root.querySelector("ins")!.getAttribute("data-dm-suggestion-id")).toBe("one");
  });

  it("an insert whose anchor ends MID-alt claims the alt's end, so it collides with a range through the picture and is skipped (never an ins inside a del)", () => {
    const root = makeRoot('<p>a<img src="x.png" alt="XY">b</p>');
    applySuggestionSpans(root, [
      { id: "ins1", op: "insert", anchorText: "aX", replacement: "!", occurrenceIndex: 0 },
      { id: "rep1", op: "replace", anchorText: "Yb", replacement: "R", occurrenceIndex: 0 },
    ]);

    // First come, first served: the insert (point at the alt's END, 3) was
    // claimed first; the replace's widened range [1,4) contains it strictly
    // and is skipped.
    expect(root.querySelector("del")).toBeNull();
    const inses = root.querySelectorAll("ins.dm-suggest-ins");
    expect(inses).toHaveLength(1);
    expect(inses[0]!.getAttribute("data-dm-suggestion-id")).toBe("ins1");
    expect(root.querySelector("img")!.nextSibling).toBe(inses[0]);
    expect(root.querySelector("del ins")).toBeNull();
  });

  it("an insert whose anchor ends mid-alt still lands after the picture, and a replace ending exactly at the picture may sit beside it", () => {
    const root = makeRoot('<p>a<img src="x.png" alt="XY">b</p>');
    applySuggestionSpans(root, [
      { id: "rep", op: "replace", anchorText: "aXY", replacement: "R", occurrenceIndex: 0 },
      { id: "ins", op: "insert", anchorText: "aX", replacement: "!", occurrenceIndex: 0 },
    ]);

    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(2);
    expect(dels[1]!.querySelector("img")).not.toBeNull();
    const inses = Array.from(root.querySelectorAll("ins.dm-suggest-ins"));
    expect(inses.map((i) => i.getAttribute("data-dm-suggestion-id"))).toEqual(["rep", "ins"]);
    expect(root.querySelector("del ins")).toBeNull();
    expect(root.querySelector("del del")).toBeNull();
  });

  /** Render `doc`'s single block for real (`renderBlockHtml`, as the
   *  BlockWidget does), resolve its suggestions the way `live-preview.ts`'s
   *  `buildDecorations` does, and apply them. */
  function renderAndDecorate(doc: string, expectedItems = 1): HTMLElement {
    const html = renderBlockHtml(doc, 0);
    const host = document.createElement("div");
    host.innerHTML = html;
    const items: SuggestionSpanItem[] = suggestionsForDoc(doc).map((s) => ({
      id: s.id,
      op: s.op,
      anchorText: s.anchorText,
      replacement: s.replacement,
      occurrenceIndex: occurrenceIndexIn(doc, s.anchorText, s.anchorFrom),
    }));
    expect(items).toHaveLength(expectedItems);
    applySuggestionSpans(host, items);
    return host;
  }

  /** `prose` with `annotation`'s marker spliced right after the `nth` (0-based)
   *  occurrence of its anchor, as the daemon places it. */
  function proseWithMarkerAfter(prose: string, annotation: Annotation, nth = 0): string {
    const anchor = annotation.anchor!;
    let at = -1;
    for (let i = 0; i <= nth; i++) at = prose.indexOf(anchor, at + 1);
    if (at === -1) throw new Error(`test setup: anchor not found: ${anchor}`);
    const ser = serializeMarker(annotation);
    if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
    const end = at + anchor.length;
    return prose.slice(0, end) + ser.marker + prose.slice(end);
  }

  it("a prose anchor that also appears in the image's alt AND its filename still strikes the prose, not the picture (source count ignores the URL)", () => {
    // Raw source occurrences of "chart": the alt, the URL, the prose. The
    // rendered text has only the alt and the prose — so if the URL counted,
    // occurrenceIndex would be 2, the DOM would have no third occurrence, and
    // nthOccurrenceOrFirst would fall back to index 0: the picture.
    const prose = "see ![chart](chart.png) and this chart.";
    const doc = proseWithMarkerAfter(
      prose,
      suggestionAnnotation({ id: "s-prose", anchor: "chart", payload: { op: "replace", replacement: "graph" } }),
      2 // the prose occurrence (after the alt and the URL)
    );
    expect(occurrenceIndexIn(doc, "chart", prose.lastIndexOf("chart"))).toBe(1);

    const host = renderAndDecorate(doc);

    const img = host.querySelector("img")!;
    expect(img.closest("del")).toBeNull();
    const dels = host.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.textContent).toBe("chart");
    expect(host.querySelector("p")!.textContent).toBe("see  and this chartgraph.");
  });

  it("a title in the image destination is ignored by the source count too", () => {
    // Two prose occurrences, marker on the SECOND: the DOM has alt + two
    // prose = three, so the index must be exactly 2 (main's fall-back-to-
    // first would strike the first prose "fig").
    const prose = 'see ![fig](x.png "the fig caption") — fig one, and this fig.';
    const doc = proseWithMarkerAfter(
      prose,
      suggestionAnnotation({ id: "s-title", anchor: "fig", payload: { op: "replace", replacement: "figure" } }),
      3 // raw occurrences: alt, title, prose one, prose two
    );
    const host = renderAndDecorate(doc);
    expect(host.querySelector("img")!.closest("del")).toBeNull();
    const dels = host.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.textContent).toBe("fig");
    expect(host.querySelector("p")!.textContent).toBe("see  — fig one, and this figfigure.");
  });

  it("two suggestions on two distinct prose words that both repeat in one image's alt and filename each strike their own word", () => {
    const prose = "![the chart](the-chart.png) — the chart is fine; discuss the chart today.";
    const a1 = suggestionAnnotation({ id: "s-the", anchor: "the", payload: { op: "replace", replacement: "that" } });
    const a2 = suggestionAnnotation({ id: "s-chart", anchor: "chart", payload: { op: "replace", replacement: "graph" } });
    // Each marker sits on the LAST prose occurrence: raw occurrences are
    // alt, URL, prose one, prose two → nth = 3.
    let doc = proseWithMarkerAfter(prose, a1, 3);
    doc = proseWithMarkerAfter(doc, a2, 3);

    const host = renderAndDecorate(doc, 2);

    expect(host.querySelector("img")!.closest("del")).toBeNull();
    expect(host.querySelector("del del")).toBeNull();
    const dels = Array.from(host.querySelectorAll("del.dm-suggest-del"));
    expect(dels.map((d) => [d.getAttribute("data-dm-suggestion-id"), d.textContent])).toEqual([
      ["s-the", "the"],
      ["s-chart", "chart"],
    ]);
    expect(host.querySelector("p")!.textContent).toBe(" — the chart is fine; discuss thethat chartgraph today.");
  });

  it("a link's href is ignored by the source count as well (same rule, same regex as the strip)", () => {
    const prose = "read [the docs](https://docs.example/docs) about docs.";
    const doc = proseWithMarkerAfter(
      prose,
      suggestionAnnotation({ id: "s-link", anchor: "docs", payload: { op: "delete" } }),
      3 // label, then two in the href, then the prose one
    );
    const host = renderAndDecorate(doc);
    const dels = host.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.textContent).toBe("docs");
    expect(dels[0]!.closest("a")).toBeNull(); // the prose one, not the label
  });

  it("end-to-end: an image URL with balanced parens still leaves the picture alone and strikes the prose", () => {
    const prose = "see ![chart](img(1)/chart.png) — chart one, and this chart.";
    const doc = proseWithMarkerAfter(
      prose,
      suggestionAnnotation({ id: "s-parens", anchor: "chart", payload: { op: "replace", replacement: "graph" } }),
      3 // alt, URL, prose one, prose two
    );
    const host = renderAndDecorate(doc);
    expect(host.querySelector("img")!.closest("del")).toBeNull();
    const dels = host.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.textContent).toBe("chart");
    expect(host.querySelector("p")!.textContent).toBe("see  — chart one, and this chartgraph.");
  });

  it("end-to-end: a code span containing `]` inside a link label — the strike lands on the prose, not inside the link", () => {
    const prose = "see [a `]` b](x) and b here.";
    const doc = proseWithMarkerAfter(
      prose,
      suggestionAnnotation({ id: "s-cs", anchor: "b", payload: { op: "replace", replacement: "B" } }),
      1
    );
    const host = renderAndDecorate(doc);
    const dels = host.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.closest("a")).toBeNull();
    expect(host.querySelector("p")!.textContent).toBe("see a ] b and bB here.");
  });

  it("end-to-end: an image whose description contains a link — the strike lands on the intended prose occurrence", () => {
    const prose = "see ![a [q](zed.png) b](pic.png) and zed here, zed again.";
    const doc = proseWithMarkerAfter(
      prose,
      suggestionAnnotation({ id: "s-desc-link", anchor: "zed", payload: { op: "replace", replacement: "ZED" } }),
      2 // inner URL, prose one, prose two
    );
    const host = renderAndDecorate(doc);
    expect(host.querySelector("img")!.getAttribute("alt")).toBe("a q b");
    expect(host.querySelector("img")!.closest("del")).toBeNull();
    expect(host.querySelector("p")!.textContent).toBe("see  and zed here, zedZED again.");
  });

  it("end-to-end: of two identical images, the one the marker sits on is struck (the stripped-anchor index transfers)", () => {
    const prose = "![chart](chart.png) here and ![chart](chart.png) here.";
    const anchor = "![chart](chart.png) here";
    const doc = proseWithMarkerAfter(
      prose,
      suggestionAnnotation({ id: "s-second-img", anchor, payload: { op: "delete" } }),
      1
    );
    const host = renderAndDecorate(doc);
    const imgs = host.querySelectorAll("img");
    expect(imgs).toHaveLength(2);
    expect(imgs[0]!.closest("del")).toBeNull();
    expect(imgs[1]!.closest("del")).not.toBeNull();
    const dels = Array.from(host.querySelectorAll("del.dm-suggest-del"));
    expect(dels.map((d) => d.textContent)).toEqual(["", " here"]);
    expect(host.querySelector("p")!.firstChild!.nextSibling!.textContent).toBe(" here and ");
  });

  it("end-to-end: a destination with a space is not a link, renders literally, and the prose occurrence is struck", () => {
    const prose = "[a report](Q3 report.pdf) and report here.";
    const doc = proseWithMarkerAfter(
      prose,
      suggestionAnnotation({ id: "s-notlink", anchor: "report", payload: { op: "replace", replacement: "memo" } }),
      2
    );
    const host = renderAndDecorate(doc);
    expect(host.querySelector("a")).toBeNull();
    expect(host.querySelector("p")!.textContent).toBe("[a report](Q3 report.pdf) and reportmemo here.");
  });

  it("an image written inside a code span renders literally, so its URL DOES count (not blanked)", () => {
    // DOM text: "type `![a](b.png)` then b." — the literal URL's "b" is
    // visible, so the source count must keep it or the prose "b" would
    // resolve to the earlier occurrence inside the code.
    const prose = "type `![b](b.png)` then b.";
    const doc = proseWithMarkerAfter(
      prose,
      suggestionAnnotation({ id: "s-code", anchor: "b", payload: { op: "replace", replacement: "c" } }),
      2
    );
    expect(occurrenceIndexIn(doc, "b", prose.lastIndexOf("b"))).toBe(2);
    const host = renderAndDecorate(doc);
    const dels = host.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.closest("code")).toBeNull();
    expect(dels[0]!.textContent).toBe("b");
  });

  it("end-to-end through the real block renderer: a suggestion spanning a document-relative image decorates in view mode", () => {
    const prose = "see ![the chart](chart.png) here today.";
    const anchor = "see ![the chart](chart.png) here";
    const annotation = suggestionAnnotation({
      id: "s-e2e",
      anchor,
      payload: { op: "replace", replacement: "see ![the chart](chart.png) there" },
    });
    const ser = serializeMarker(annotation);
    if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
    // Marker spliced right after the anchored quote, as the daemon places it.
    const end = anchor.length;
    const doc = prose.slice(0, end) + ser.marker + prose.slice(end);

    const host = renderAndDecorate(doc);

    const img = host.querySelector("img")!;
    expect(img).not.toBeNull();
    // Document-relative src becomes the hydration attribute; alt survives.
    expect(img.getAttribute("alt")).toBe("the chart");
    const dels = host.querySelectorAll('del[data-dm-suggestion-id="s-e2e"]');
    expect(dels).toHaveLength(3);
    expect(dels[0]!.textContent).toBe("see ");
    expect(img.parentElement).toBe(dels[1]);
    expect(dels[2]!.textContent).toBe(" here");
    const ins = host.querySelector('ins[data-dm-suggestion-id="s-e2e"]')!;
    expect(dels[2]!.nextSibling).toBe(ins);
    expect(ins.textContent).toBe("see the chart there");
  });

  it("end-to-end: a FORMATTED alt label still agrees between the two walks (renderer alt is the label's plain text)", () => {
    const prose = "see ![the **bold** chart](chart.png) here.";
    const anchor = "![the **bold** chart](chart.png) here";
    const annotation = suggestionAnnotation({ id: "s-fmt", anchor, payload: { op: "delete" } });
    const ser = serializeMarker(annotation);
    if (!ser.ok) throw new Error(`test setup: failed to serialize marker: ${ser.error}`);
    const start = prose.indexOf(anchor);
    const end = start + anchor.length;
    const doc = prose.slice(0, end) + ser.marker + prose.slice(end);

    const host = renderAndDecorate(doc);

    const img = host.querySelector("img")!;
    expect(img.getAttribute("alt")).toBe("the bold chart");
    const dels = host.querySelectorAll('del[data-dm-suggestion-id="s-fmt"]');
    expect(dels).toHaveLength(2);
    expect(img.parentElement).toBe(dels[0]);
    expect(dels[1]!.textContent).toBe(" here");
    expect(host.querySelector("ins")).toBeNull();
  });
});

describe("autodetected references (issue #883) — rendered text == source text", () => {
  /** Render `src` the way the read surfaces do once #883 lands: GFM, then
   *  the reference plugin wrapping prose refs in span / a elements. */
  function renderWithReferences(src: string): HTMLElement {
    const root = document.createElement("div");
    root.innerHTML = renderToStaticMarkup(
      createElement(
        ReactMarkdown,
        { remarkPlugins: [remarkGfm, [remarkDmReferences, { defaultRepo: null }]], skipHtml: true },
        src
      )
    );
    return root;
  }

  const SRC = "See notes.md and ExampleCo/x#3, notes.md then notes.md and ExampleCo/x#3 again.";

  it("counts a reference's text as visible text, like a GFM autolink literal", () => {
    // Two `notes` occurrences precede the third, both inside detected refs.
    expect(occurrenceIndexIn(SRC, "notes", SRC.lastIndexOf("notes"))).toBe(2);
    expect(occurrenceIndexIn(SRC, "x#3", SRC.lastIndexOf("x#3"))).toBe(1);
    const anchor = "notes.md and ExampleCo/x#3";
    expect(occurrenceIndexIn(SRC, anchor, SRC.lastIndexOf(anchor))).toBe(1);
  });

  it("a suggestion whose anchor crosses a reference span / link boundary strikes exactly the anchor at the same occurrence", () => {
    const root = renderWithReferences(SRC);
    expect(root.querySelectorAll("span[data-dm-docref]")).toHaveLength(3);
    expect(root.querySelectorAll("a[data-dm-autolink='github']")).toHaveLength(2);
    const anchor = "notes.md and ExampleCo/x#3";
    applySuggestionSpans(root, [
      {
        id: "s-ref",
        op: "replace",
        anchorText: anchor,
        replacement: "Z",
        occurrenceIndex: occurrenceIndexIn(SRC, anchor, SRC.lastIndexOf(anchor)),
      },
    ]);
    const dels = [...root.querySelectorAll("del.dm-suggest-del")];
    expect(dels.map((d) => d.textContent).join("")).toBe(anchor);
    // the SECOND pairing (third notes.md), not the first
    expect(dels[0]!.parentElement?.matches("span[data-dm-docref]")).toBe(true);
    const spans = root.querySelectorAll("span[data-dm-docref]");
    expect(spans[2]!.contains(dels[0]!)).toBe(true);
    expect(spans[0]!.querySelector("del")).toBeNull();
  });

  it("a suggestion inside one reference lands on the same occurrence the source names", () => {
    const root = renderWithReferences(SRC);
    applySuggestionSpans(root, [
      { id: "s-in", op: "delete", anchorText: "notes", replacement: "", occurrenceIndex: occurrenceIndexIn(SRC, "notes", SRC.lastIndexOf("notes")) },
    ]);
    const del = root.querySelector("del.dm-suggest-del");
    expect(del?.textContent).toBe("notes");
    expect(root.querySelectorAll("span[data-dm-docref]")[2]!.contains(del!)).toBe(true);
  });
});

// #1172 Unit 3, decoration half (spec D6 "Decorations"): a row-line anchor —
// the D3 widening for a value that repeats in its table — never occurs in the
// rendered table's text, so its cells are painted from the card's own table
// view. Fixtures are written by the daemon's create path, which places the
// marker after the whole table.
describe("table row-line anchors (#1172)", () => {
  const STAMP = {
    marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" as const },
    commitAuthor: { name: "Aria", email: "aria@example.test" },
    usedFallback: false,
  };
  const TABLE = [
    "| ID | Requirement | Status |",
    "| --- | --- | --- |",
    "| R1 | Export keeps the record | Yes |",
    "| R2 | Guest links expire | No |",
    "| R3 | Tables can be redlined | Yes |",
    "",
  ].join("\n");
  const R3 = "| R3 | Tables can be redlined | Yes |";

  type Payload = { op: "replace"; replacement: string } | { op: "delete" } | { op: "insert"; replacement: string };

  function suggest(content: string, quote: string, payload: Payload): string {
    const at = content.indexOf(quote);
    const added = computeAddMarker(
      content,
      { type: "suggestion", baseVersionId: "v1", anchor: { quote, spliceByteOffset: at + quote.length }, payload },
      STAMP,
      "specs/r.md"
    );
    if (!added.ok) throw new Error(`computeAddMarker refused the fixture: ${added.code}`);
    return added.newContent;
  }

  /** The table block rendered as the Read widget renders it, painted with `source`'s suggestions. */
  function paint(source: string): HTMLElement {
    const end = source.indexOf("\n\n") === -1 ? source.length : source.indexOf("\n\n");
    const root = document.createElement("div");
    root.innerHTML = renderBlockHtml(source.slice(0, end), 0);
    const items: SuggestionSpanItem[] = suggestionsForDoc(source).map((s) => ({
      id: s.id,
      op: s.op,
      anchorText: s.anchorText,
      replacement: s.replacement,
      occurrenceIndex: occurrenceIndexIn(source.slice(0, end), s.anchorText, s.anchorFrom),
      ...(s.tableRow !== undefined ? { tableRow: s.tableRow } : {}),
    }));
    applySuggestionSpans(root, items);
    return root;
  }

  function bodyRow(root: HTMLElement, index: number): HTMLTableRowElement {
    const row = root.querySelector("table")!.tBodies[0]!.rows[index];
    if (row === undefined) throw new Error(`no body row ${index}`);
    return row;
  }

  it("a row-line replace carries the row and its changed cell; a cell quote does not", () => {
    const row = suggestionsForDoc(suggest(TABLE, R3, { op: "replace", replacement: "| R3 | Tables can be redlined | Partly |" }));
    expect(row).toHaveLength(1);
    expect(row[0]!.tableRow).toEqual({ bodyRow: 2, cells: [{ column: 2, added: "Partly" }] });

    const cell = suggestionsForDoc(suggest(TABLE, "Guest links expire", { op: "replace", replacement: "Guest links lapse" }));
    expect(cell).toHaveLength(1);
    expect(cell[0]!.tableRow).toBeUndefined();
  });

  it("a changed cell's added text reads as displayed: delimiters gone, `\\|` a plain pipe (#1294 shared rule)", () => {
    const bold = suggestionsForDoc(suggest(TABLE, R3, { op: "replace", replacement: "| R3 | Tables can be redlined | **Partly** |" }));
    expect(bold[0]!.tableRow).toEqual({ bodyRow: 2, cells: [{ column: 2, added: "Partly" }] });

    const piped = suggestionsForDoc(suggest(TABLE, R3, { op: "replace", replacement: "| R3 | Tables can be redlined | Yes \\| No |" }));
    expect(piped[0]!.tableRow).toEqual({ bodyRow: 2, cells: [{ column: 2, added: "Yes | No" }] });
  });

  it("Read paints only the changed cell of that row: the old text struck, the new text after it", () => {
    const root = paint(suggest(TABLE, R3, { op: "replace", replacement: "| R3 | Tables can be redlined | Partly |" }));
    const r3 = bodyRow(root, 2);
    const status = r3.cells[2]!;
    expect(status.querySelector("del.dm-suggest-del")?.textContent).toBe("Yes");
    expect(status.querySelector("ins.dm-suggest-ins")?.textContent).toBe("Partly");
    expect(status.querySelector("del")?.getAttribute("data-dm-suggestion-id")).toBe(
      status.querySelector("ins")?.getAttribute("data-dm-suggestion-id")
    );
    // Unchanged cells, and R1's identical "Yes", are left alone.
    expect(r3.cells[0]!.querySelector("del, ins")).toBeNull();
    expect(r3.cells[1]!.querySelector("del, ins")).toBeNull();
    expect(bodyRow(root, 0).querySelector("del, ins")).toBeNull();
    expect(root.querySelectorAll("del.dm-suggest-del")).toHaveLength(1);
  });

  it("a removed row strikes every cell and inserts nothing", () => {
    const row = "| R2 | Guest links expire | No |";
    const root = paint(suggest(TABLE, `${row}\n`, { op: "delete" }));
    const r2 = bodyRow(root, 1);
    expect([...r2.cells].map((c) => c.querySelector("del.dm-suggest-del")?.textContent)).toEqual([
      "R2",
      "Guest links expire",
      "No",
    ]);
    expect(root.querySelector("ins")).toBeNull();
    expect(bodyRow(root, 2).querySelector("del")).toBeNull();
  });

  it("an added row (#1172 Unit 6) carries its index and each cell's display text, and strikes nothing", () => {
    const row = "| R2 | Guest links expire | No |";
    const source = suggest(TABLE, row, { op: "insert", replacement: "\n| R2a | Guest links **can** be revoked | No |" });
    const [s] = suggestionsForDoc(source);
    expect(s?.tableRow).toEqual({ bodyRow: 2, cells: [], addedRow: ["R2a", "Guest links can be revoked", "No"] });
  });

  it("Read paints an added row as a new <tr> of <ins> cells at its index, the header and other rows untouched", () => {
    const row = "| R2 | Guest links expire | No |";
    const root = paint(suggest(TABLE, row, { op: "insert", replacement: "\n| R2a | Guest links can be revoked | No |" }));
    const tbody = root.querySelector("table")!.tBodies[0]!;
    expect(tbody.rows).toHaveLength(4);
    const added = bodyRow(root, 2);
    expect(added.classList.contains("dm-suggest-added-row")).toBe(true);
    expect(added.getAttribute("data-dm-suggestion-id")).toBeTruthy();
    expect(added.cells).toHaveLength(root.querySelector("thead tr")!.children.length);
    expect([...added.cells].map((c) => c.querySelector("ins.dm-suggest-ins")?.textContent)).toEqual([
      "R2a",
      "Guest links can be revoked",
      "No",
    ]);
    expect([...added.cells].map((c) => c.querySelector("ins")?.getAttribute("data-dm-suggestion-id"))).toEqual(
      Array(3).fill(added.getAttribute("data-dm-suggestion-id"))
    );
    expect(bodyRow(root, 1).cells[0]!.textContent).toBe("R2");
    expect(bodyRow(root, 3).cells[0]!.textContent).toBe("R3");
    expect(root.querySelector("thead ins, thead del, del")).toBeNull();
  });

  it("an added row goes first after the delimiter, or last after the last row, mirroring each column's alignment", () => {
    const aligned = TABLE.replace("| --- | --- | --- |", "| :--- | :---: | ---: |");
    const first = paint(
      suggest(aligned, "| :--- | :---: | ---: |", { op: "insert", replacement: "\n| R0 |  | Yes |" })
    );
    const r0 = bodyRow(first, 0);
    expect(r0.classList.contains("dm-suggest-added-row")).toBe(true);
    // An empty cell is still painted, with an empty <ins>.
    expect([...r0.cells].map((c) => c.querySelector("ins")?.textContent)).toEqual(["R0", "", "Yes"]);
    const headerAlign = [...first.querySelectorAll("thead th")].map((th) => (th as HTMLElement).style.textAlign);
    expect(headerAlign).toEqual(["left", "center", "right"]);
    expect([...r0.cells].map((c) => c.style.textAlign)).toEqual(headerAlign);
    expect(bodyRow(first, 1).cells[0]!.textContent).toBe("R1");

    const last = paint(suggest(TABLE, R3, { op: "insert", replacement: "\n| R4 | Rows can be added | No |" }));
    const tbody = last.querySelector("table")!.tBodies[0]!;
    expect(tbody.rows).toHaveLength(4);
    expect(tbody.rows[3]!.classList.contains("dm-suggest-added-row")).toBe(true);
    expect(tbody.rows[3]!.cells[0]!.textContent).toBe("R4");
  });

  it("painting the same root again leaves exactly one added row, and the other rows' indices unshifted", () => {
    const row = "| R1 | Export keeps the record | Yes |";
    const source = suggest(TABLE, row, { op: "insert", replacement: "\n| R1a | Inserted | No |" });
    const end = source.indexOf("\n\n");
    const root = document.createElement("div");
    root.innerHTML = renderBlockHtml(source.slice(0, end), 0);
    const items: SuggestionSpanItem[] = suggestionsForDoc(source).map((s) => ({
      id: s.id,
      op: s.op,
      anchorText: s.anchorText,
      replacement: s.replacement,
      occurrenceIndex: 0,
      ...(s.tableRow !== undefined ? { tableRow: s.tableRow } : {}),
    }));
    applySuggestionSpans(root, items);
    applySuggestionSpans(root, items);
    expect(root.querySelectorAll("tr.dm-suggest-added-row")).toHaveLength(1);
    expect(root.querySelectorAll("ins.dm-suggest-ins")).toHaveLength(3);
    expect([...root.querySelector("table")!.tBodies[0]!.rows].map((r) => r.cells[0]!.textContent)).toEqual([
      "R1",
      "R1a",
      "R2",
      "R3",
    ]);
  });

  it("an added row and a removed row in one pass: each lands on the row it names", () => {
    const withAdd = suggest(TABLE, R3, { op: "insert", replacement: "\n| R4 | Rows can be added | No |" });
    const root = paint(suggest(withAdd, "\n| R1 | Export keeps the record | Yes |", { op: "delete" }));
    const rows = [...root.querySelector("table")!.tBodies[0]!.rows];
    expect(rows.map((r) => r.cells[0]!.textContent)).toEqual(["R1", "R2", "R3", "R4"]);
    expect([...rows[0]!.cells].map((c) => c.querySelector("del.dm-suggest-del")?.textContent)).toEqual([
      "R1",
      "Export keeps the record",
      "Yes",
    ]);
    expect(rows[3]!.classList.contains("dm-suggest-added-row")).toBe(true);
    expect(rows[1]!.querySelector("del, ins")).toBeNull();
  });

  it("an EOL-prefixed row delete (#1172 Unit 6) strikes every cell of that row, the first body row included", () => {
    const root = paint(suggest(TABLE, "\n| R1 | Export keeps the record | Yes |", { op: "delete" }));
    expect([...bodyRow(root, 0).cells].map((c) => c.querySelector("del.dm-suggest-del")?.textContent)).toEqual([
      "R1",
      "Export keeps the record",
      "Yes",
    ]);
    expect(root.querySelector("ins")).toBeNull();
    expect(bodyRow(root, 1).querySelector("del")).toBeNull();
  });

  it("an added row past the rendered table's last row paints nothing", () => {
    const root = document.createElement("div");
    root.innerHTML = renderBlockHtml(TABLE, 0);
    applySuggestionSpans(root, [
      { id: "far", op: "insert", anchorText: R3, replacement: "", occurrenceIndex: 0, tableRow: { bodyRow: 9, cells: [], addedRow: ["x", "y", "z"] } },
    ]);
    expect(root.querySelector("tr.dm-suggest-added-row, ins")).toBeNull();
  });

  it("the new cell text reads as the rendered table does: delimiters gone, an escaped pipe plain", () => {
    const root = paint(suggest(TABLE, R3, { op: "replace", replacement: "| R3 | Tables can be redlined | **Partly** \\| later |" }));
    expect(bodyRow(root, 2).cells[2]!.querySelector("ins")?.textContent).toBe("Partly | later");
  });

  it("formatted cell content is reparented into the strike, never rewritten", () => {
    const table = TABLE.replace("| R3 | Tables can be redlined | Yes |", "| R3 | Tables can be redlined | **Yes** |");
    const row = "| R3 | Tables can be redlined | **Yes** |";
    const root = paint(suggest(table, row, { op: "replace", replacement: "| R3 | Tables can be redlined | No |" }));
    const del = bodyRow(root, 2).cells[2]!.querySelector("del.dm-suggest-del");
    expect(del?.querySelector("strong")?.textContent).toBe("Yes");
  });

  it("a row item and a text item claiming the same cell: the first in order paints, the second is skipped", () => {
    const root = document.createElement("div");
    root.innerHTML = renderBlockHtml(TABLE, 0);
    applySuggestionSpans(root, [
      {
        id: "row",
        op: "replace",
        anchorText: R3,
        replacement: "",
        occurrenceIndex: 0,
        tableRow: { bodyRow: 2, cells: [{ column: 1, added: "Tables are redlined" }] },
      },
      { id: "cell", op: "replace", anchorText: "Tables can be redlined", replacement: "X", occurrenceIndex: 0 },
    ]);
    expect([...root.querySelectorAll("[data-dm-suggestion-id]")].map((el) => el.getAttribute("data-dm-suggestion-id"))).toEqual([
      "row",
      "row",
    ]);
  });

  it("an insert right after a struck cell's text collides with the row item, never nesting its <ins> in the <del>", () => {
    const root = document.createElement("div");
    root.innerHTML = renderBlockHtml(TABLE, 0);
    applySuggestionSpans(root, [
      {
        id: "row",
        op: "replace",
        anchorText: R3,
        replacement: "",
        occurrenceIndex: 0,
        tableRow: { bodyRow: 2, cells: [{ column: 1, added: "Tables are redlined" }] },
      },
      { id: "plus", op: "insert", anchorText: "Tables can be redlined", replacement: " today", occurrenceIndex: 0 },
    ]);
    expect(root.querySelector("del ins")).toBeNull();
    expect(root.querySelector("[data-dm-suggestion-id='plus']")).toBeNull();
    expect(root.querySelector("del")?.getAttribute("data-dm-suggestion-id")).toBe("row");
  });

  it("an unstruck cell between two struck cells stays free for its own suggestion", () => {
    const root = document.createElement("div");
    root.innerHTML = renderBlockHtml(TABLE, 0);
    applySuggestionSpans(root, [
      {
        id: "row",
        op: "replace",
        anchorText: R3,
        replacement: "",
        occurrenceIndex: 0,
        tableRow: { bodyRow: 2, cells: [{ column: 0, added: "R4" }, { column: 2, added: "No" }] },
      },
      { id: "cell", op: "replace", anchorText: "Tables can be redlined", replacement: "Tables redline", occurrenceIndex: 0 },
    ]);
    const cells = bodyRow(root, 2).cells;
    expect(cells[0]!.querySelector("del")?.getAttribute("data-dm-suggestion-id")).toBe("row");
    expect(cells[1]!.querySelector("del")?.getAttribute("data-dm-suggestion-id")).toBe("cell");
    expect(cells[1]!.querySelector("ins")?.textContent).toBe("Tables redline");
    expect(cells[2]!.querySelector("del")?.getAttribute("data-dm-suggestion-id")).toBe("row");
  });

  it("a table that no longer has the row or column paints nothing", () => {
    const root = document.createElement("div");
    root.innerHTML = renderBlockHtml(TABLE, 0);
    applySuggestionSpans(root, [
      { id: "gone", op: "delete", anchorText: R3, replacement: "", occurrenceIndex: 0, tableRow: { bodyRow: 7, cells: [{ column: 0, added: null }] } },
      { id: "wide", op: "delete", anchorText: R3, replacement: "", occurrenceIndex: 0, tableRow: { bodyRow: 0, cells: [{ column: 5, added: null }] } },
    ]);
    expect(root.querySelector("del, ins")).toBeNull();
  });
});

describe("#1532: a replace strikes only its changed core", () => {
  it("replaceChangedCore trims the shared prefix and suffix, whole words, never splitting a pair", () => {
    // #1511's widened quote: the grown words either side are shared.
    expect(replaceChangedCore("foo bar baz", "foo QUX baz")).toEqual({ prefix: 4, suffix: 4 });
    // A cut inside a word snaps outward to the word: Q3 → Q4, not 3 → 4.
    expect(replaceChangedCore("ship by Q3", "ship by Q4")).toEqual({ prefix: 8, suffix: 0 });
    expect(replaceChangedCore("foo bar baz", "foo bat baz")).toEqual({ prefix: 4, suffix: 4 });
    // A deleted space is that space alone (the joined word in the replacement is no split).
    expect(replaceChangedCore("one more", "onemore")).toEqual({ prefix: 3, suffix: 4 });
    // An insertion-only core removes nothing.
    expect(replaceChangedCore("one more", "one big more")).toEqual({ prefix: 4, suffix: 4 });
    // The suffix never overlaps the prefix; a word grown in place is struck whole.
    expect(replaceChangedCore("aa", "aaa")).toEqual({ prefix: 0, suffix: 0 });
    // 😀 and 😁 share their high surrogate: the cut backs off before the pair.
    const core = replaceChangedCore("x \u{1F600} y", "x \u{1F601} y");
    expect(core).toEqual({ prefix: 2, suffix: 2 });
    // A CRLF is never split.
    expect(replaceChangedCore("a\r\nb", "a\nb")).toEqual({ prefix: 1, suffix: 1 });
    // Shortening one cut can give the other side a core: `ab Xcd` must not strike `cd` alone.
    expect(replaceChangedCore("abcd", "ab Xcd")).toEqual({ prefix: 0, suffix: 0 });
    expect(replaceChangedCore("same", "same")).toEqual({ prefix: 0, suffix: 0 });
    expect(replaceChangedCore("abc", "xyz")).toEqual({ prefix: 0, suffix: 0 });
  });

  it("replaceChangedCore never cuts inside a grapheme cluster", () => {
    const struck = (before: string, after: string) => {
      const c = replaceChangedCore(before, after);
      return {
        del: before.slice(c.prefix, before.length - c.suffix),
        ins: after.slice(c.prefix, after.length - c.suffix),
      };
    };
    // Skin-tone modifier: 👍🏻 → 👍🏽 strikes the whole emoji, never the modifier alone.
    expect(struck("ok \u{1F44D}\u{1F3FB} done", "ok \u{1F44D}\u{1F3FD} done")).toEqual({
      del: "\u{1F44D}\u{1F3FB}",
      ins: "\u{1F44D}\u{1F3FD}",
    });
    // A flag is a regional-indicator pair: 🇺🇸 → 🇺🇦 strikes the whole flag.
    expect(struck("flag \u{1F1FA}\u{1F1F8} here", "flag \u{1F1FA}\u{1F1E6} here")).toEqual({
      del: "\u{1F1FA}\u{1F1F8}",
      ins: "\u{1F1FA}\u{1F1E6}",
    });
    // A ZWJ family: 👨‍👩‍👧 → 👨‍👩‍👦 strikes the whole sequence, not its last member.
    const fam = "\u{1F468}\u200D\u{1F469}\u200D";
    expect(struck(`us ${fam}\u{1F467} too`, `us ${fam}\u{1F466} too`)).toEqual({
      del: `${fam}\u{1F467}`,
      ins: `${fam}\u{1F466}`,
    });
    // VS16: ❤ → ❤️ strikes the heart whole on both sides.
    expect(struck("a \u2764 b", "a \u2764\uFE0F b")).toEqual({ del: "\u2764", ins: "\u2764\uFE0F" });
  });

  it("suggestionsForDoc carries the core of a widened replace; the anchor, its span and the replacement are unchanged", () => {
    const annotation = suggestionAnnotation({
      id: "s-wide",
      anchor: "foo bar baz",
      payload: { op: "replace", replacement: "foo QUX baz" },
    });
    const source = docWithMarker("Lead foo bar baz tail.", annotation);
    const [s] = suggestionsForDoc(source);
    expect(s).toBeDefined();
    expect(s!.anchorText).toBe("foo bar baz");
    expect(s!.replacement).toBe("foo QUX baz");
    expect(source.slice(s!.anchorFrom, s!.anchorTo)).toBe("foo bar baz");
    expect(s!.changed).toEqual({ prefix: 4, suffix: 4 });
  });

  it("a delete and an insert carry no core", () => {
    const del = suggestionAnnotation({ id: "s-del", anchor: "foo bar", payload: { op: "delete" } });
    const ins = suggestionAnnotation({ id: "s-ins", anchor: "foo bar", payload: { op: "insert", replacement: "foo bar more" } });
    expect(suggestionsForDoc(docWithMarker("A foo bar.", del))[0]?.changed).toBeUndefined();
    expect(suggestionsForDoc(docWithMarker("A foo bar.", ins))[0]?.changed).toBeUndefined();
  });

  it("Read paints only the changed bytes of a widened replace: `bar` struck, `QUX` inserted", () => {
    const annotation = suggestionAnnotation({
      id: "s-wide",
      anchor: "foo bar baz",
      payload: { op: "replace", replacement: "foo QUX baz" },
    });
    const source = docWithMarker("Lead foo bar baz tail.", annotation);
    const [s] = suggestionsForDoc(source);
    const root = document.createElement("div");
    root.innerHTML = "<p>Lead foo bar baz tail.</p>";
    applySuggestionSpans(root, [
      {
        id: s!.id,
        op: s!.op,
        anchorText: s!.anchorText,
        replacement: s!.replacement,
        occurrenceIndex: occurrenceIndexIn(source, s!.anchorText, s!.anchorFrom),
        ...(s!.changed !== undefined ? { changed: s!.changed } : {}),
      },
    ]);
    const dels = root.querySelectorAll("del.dm-suggest-del");
    expect(dels).toHaveLength(1);
    expect(dels[0]!.textContent).toBe("bar");
    const ins = root.querySelector("ins.dm-suggest-ins");
    expect(ins?.textContent).toBe("QUX");
    expect(dels[0]!.nextSibling).toBe(ins);
    expect(root.querySelector("p")!.textContent).toBe("Lead foo barQUX baz tail.");
  });
});
