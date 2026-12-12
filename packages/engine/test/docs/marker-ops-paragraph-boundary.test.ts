/**
 * Issue #284 — a marker spliced at the next line boundary of a hard-wrapped
 * paragraph lands mid-sentence and splits the rendered paragraph in two.
 *
 * `<!--` opens a CommonMark type-2 HTML block, which can interrupt a
 * paragraph. So a marker own-lined onto the NEXT line of the same paragraph
 * ("…twenty lines and" / marker / "loses data.") terminated the paragraph at
 * the marker on every surface — and #254's blanking of the hidden bytes still
 * leaves a blank line, which is still a paragraph break. The fix walks the
 * marker to the END of the paragraph it was anchored in, so it sits between
 * blocks.
 *
 * Every placement assertion here is on WHOLE-DOCUMENT bytes (the repo's
 * byte-integrity style, issue #86), and the rendered-structure assertions use
 * the same `mdast-util-from-markdown` parser the engine's own marker strip
 * runs, so "one paragraph" is what a CommonMark reader actually sees.
 */
import { describe, expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { parseMarkers } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";

import {
  computeAddMarker,
  computeDecideSuggestion,
  computePatchMarker,
  removeMarkerSpan,
} from "../../src/docs/marker-ops.js";
import type { AuthorStamp } from "../../src/docs/author-stamp.js";
import { contentHash } from "../../src/docs/content-hash.js";
import type { AddMarkerBody, PatchMarkerBody } from "../../src/docs/doc-store.js";

const THEO: AuthorStamp = {
  marker: { author: "Claude Code", principalId: "01THEO", principalKind: "agent" },
  commitAuthor: { name: "Claude Code", email: "agent@e.local" },
  usedFallback: false,
};

/** The issue's bytes: a paragraph hard-wrapped at ~90 columns, as in git. */
const LINE_1 = "Do I want last-write-wins, or a real three-way merge? Last-write-wins is twenty lines and";
const LINE_2 = "loses data. A merge is a week and I would have to write conflict UI.";
const LINE_3 = "Neither is free, and the answer decides the next quarter.";
const PARA = [LINE_1, LINE_2, LINE_3].join("\n");
/** The sentence as selected in the raw buffer — it spans the hard wrap. */
const QUOTE = "Last-write-wins is twenty lines and\nloses data.";

function anchorIn(content: string, quote: string) {
  const start = content.indexOf(quote);
  if (start === -1) throw new Error(`quote not in content: ${quote}`);
  return { quote, spliceByteOffset: start + quote.length };
}

function add(content: string, body: Partial<AddMarkerBody> & { anchor: AddMarkerBody["anchor"] }, docPath = "notes/merge.md") {
  const full = {
    type: "comment",
    baseVersionId: "v-base",
    payload: { text: "which one?" },
    ...body,
  } as AddMarkerBody;
  const res = computeAddMarker(content, full, THEO, docPath);
  if (!res.ok) throw new Error(`computeAddMarker failed: ${JSON.stringify(res)}`);
  return res;
}

function ask(content: string, quote: string) {
  return add(content, { type: "question", anchor: anchorIn(content, quote), payload: { prompt: "which one?" } });
}

function markerLine(content: string, id: string): string {
  const line = content.split("\n").find((l) => l.trimStart().startsWith("<!-- @draftmesh") && l.includes(id));
  if (line === undefined) throw new Error("marker line not found");
  return line;
}

/** Block-level node types a CommonMark reader sees, in order. */
function blockTypes(content: string): string[] {
  return fromMarkdown(content).children.map((n) => n.type);
}

/**
 * Structural form of the render assertion: no marker line may have non-blank
 * paragraph prose on BOTH sides — that is the shape that cuts a block in two.
 */
function expectNoMarkerInsideAParagraph(content: string): void {
  const lines = content.split("\n");
  lines.forEach((line, i) => {
    if (!line.startsWith("<!-- @draftmesh")) return;
    const before = lines[i - 1] ?? "";
    const after = lines[i + 1] ?? "";
    const prose = (l: string) => l.trim() !== "" && !/^(?:[-*+>#|<`]|\d+[.)])/.test(l.trimStart());
    expect(prose(before) && prose(after), `marker at line ${i} sits inside a paragraph:\n${content}`).toBe(false);
  });
}

describe("issue #284: a marker anchored in a hard-wrapped paragraph lands after the paragraph", () => {
  it("(a) the issue's bytes — the marker follows the 'conflict UI.' line, never 'and' / 'loses'", () => {
    const doc = `${PARA}\n`;
    const res = ask(doc, QUOTE);
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`${PARA}\n${line}\n`); // #738 D8: the final newline survives
    expect(res.newContent).not.toContain(`${LINE_1}\n<!--`);
    expect(res.orphaned).toBe(false);
  });

  it("(a) …and with a following paragraph it sits in the blank-line gap between the two", () => {
    const doc = `${PARA}\n\nA second paragraph that must stay a second paragraph.\n`;
    const res = ask(doc, QUOTE);
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`${PARA}\n${line}\n\nA second paragraph that must stay a second paragraph.\n`);
  });

  it("(b) a CommonMark reader still sees ONE paragraph, then the html block", () => {
    const doc = `${PARA}\n\nSecond paragraph.\n`;
    // Before the fix: paragraph, html, paragraph, paragraph — the anchor
    // paragraph cut in two at the marker.
    const res = ask(doc, QUOTE);
    expect(blockTypes(res.newContent)).toEqual(["paragraph", "html", "paragraph"]);
    const first = fromMarkdown(res.newContent).children[0];
    expect(first?.position?.end.line).toBe(3);
    expectNoMarkerInsideAParagraph(res.newContent);
  });

  it("(b) an anchor on the paragraph's FIRST line walks the whole way, past every continuation line", () => {
    const doc = `${PARA}\n\nSecond paragraph.\n`;
    const res = ask(doc, "or a real three-way merge?");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`${PARA}\n${line}\n\nSecond paragraph.\n`);
    expect(blockTypes(res.newContent)).toEqual(["paragraph", "html", "paragraph"]);
  });

  it("an anchor whose quote ends exactly at a line break (already own-line, mid-paragraph) also walks", () => {
    const doc = `${PARA}\n\nSecond paragraph.\n`;
    const res = ask(doc, `${LINE_1}\n`);
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`${PARA}\n${line}\n\nSecond paragraph.\n`);
  });

  it("a paragraph with no final newline keeps its bytes with a marker before the block", () => {
    const res = ask(PARA, QUOTE);
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`${line}\n${PARA}`);
  });

  it("the walk stops at a block start rather than crossing into it", () => {
    for (const blockStart of ["# Heading", "- item", "> quoted", "```", "| a | b |", "***", "<div>"]) {
      const doc = `${PARA}\n${blockStart}\nafter\n`;
      const res = ask(doc, QUOTE);
      const line = markerLine(res.newContent, res.marker.id);
      expect(res.newContent, blockStart).toBe(`${PARA}\n${line}\n${blockStart}\nafter\n`);
    }
  });

  it("a setext heading is not split from its underline", () => {
    const doc = "A title that wraps\nonto two lines\n---\n\nBody.\n";
    const res = ask(doc, "A title that wraps");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`A title that wraps\nonto two lines\n---\n${line}\n\nBody.\n`);
    expect(blockTypes(res.newContent)).toEqual(["heading", "html", "paragraph"]);
  });

  it("a marker already in the paragraph is a block boundary: the new one parks before it", () => {
    const doc = `${PARA}\n\nSecond paragraph.\n`;
    const first = ask(doc, "A merge is a week");
    const second = ask(first.newContent, "or a real three-way merge?");
    const l1 = markerLine(second.newContent, first.marker.id);
    const l2 = markerLine(second.newContent, second.marker.id);
    expect(second.newContent).toBe(`${PARA}\n${l2}\n${l1}\n\nSecond paragraph.\n`);
    expect(blockTypes(second.newContent)).toEqual(["paragraph", "html", "html", "paragraph"]);
  });
});

describe("issue #284: (c) single-line items, headings and block-boundary anchors are byte-identical to before", () => {
  it("a LAST list item's marker still lands on the line after the item", () => {
    // Issue #465 changed the NON-last item (it walks to the end of the list —
    // see the #465 block below); the last item's line after IS the list's end.
    const doc = "- Do we ship behind a flag?\n- Who owns the runbook?\n\nAfter.\n";
    const res = ask(doc, "Who owns the runbook?");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`- Do we ship behind a flag?\n- Who owns the runbook?\n${line}\n\nAfter.\n`);
  });

  it("a one-line blockquote's marker still lands on the line after it", () => {
    const doc = "> the only quoted line\n\nafter\n";
    const res = ask(doc, "the only quoted line");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`> the only quoted line\n${line}\n\nafter\n`);
  });

  it("a heading's marker still lands on the line after the heading", () => {
    const doc = "# Merge strategy\nBody line one\nbody line two\n";
    const res = ask(doc, "Merge strategy");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`# Merge strategy\n${line}\nBody line one\nbody line two\n`);
  });

  it("an anchor already at a blank-line gap is unchanged", () => {
    const doc = "para one\n\npara two\n";
    const res = ask(doc, "para one\n");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`para one\n${line}\n\npara two\n`);
  });

  it("a single-line paragraph is unchanged", () => {
    const doc = "Ship the sync engine by Q3.\n\nThen rest.\n";
    const res = ask(doc, "sync engine");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`Ship the sync engine by Q3.\n${line}\n\nThen rest.\n`);
  });
});

describe("issue #284: (e) a hard-wrapped list item or blockquote is not split mid-clause either", () => {
  const ITEM = "- an item whose text\nwraps onto a second line";

  it("a list item with a lazy continuation line: the marker follows the wrapped item, between items", () => {
    const doc = `${ITEM}\n- next item\n`;
    const res = ask(doc, "an item whose text");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`${ITEM}\n${line}\n- next item\n`);
    // Never between the item's own two lines. With the #738 in-item writer
    // (the default) the marker is indented into the item, so the list stays
    // whole; the legacy rollback cuts it between items instead.
    expect(line.startsWith("  <!-- @draftmesh")).toBe(true);
    expect(blockTypes(res.newContent)).toEqual(["list"]);
    expectNoMarkerInsideAParagraph(res.newContent);
  });

  it("…and under the legacy rollback (DRAFTMESH_IN_ITEM_MARKERS=0) it cuts the list between items", () => {
    vi.stubEnv("DRAFTMESH_IN_ITEM_MARKERS", "0");
    try {
      const doc = `${ITEM}\n- next item\n`;
      const res = ask(doc, "an item whose text");
      const line = markerLine(res.newContent, res.marker.id);
      expect(res.newContent).toBe(`${ITEM}\n${line}\n- next item\n`);
      expect(blockTypes(res.newContent)).toEqual(["list", "html", "list"]);
      expectNoMarkerInsideAParagraph(res.newContent);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("…an ordered item, and one whose continuation is indented to the content column", () => {
    const doc = "1. an item whose text\n   wraps, indented\nand lazily\n2. next\n";
    const res = ask(doc, "an item whose text");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`1. an item whose text\n   wraps, indented\nand lazily\n${line}\n2. next\n`);
  });

  it("the walk out of an item (sub-item quote) stops at a nested list, a blank line, or a thematic break", () => {
    const nested = "- an item whose text\nwraps onto a second line\n  - nested\n";
    const r1 = ask(nested, "an item whose text");
    expect(r1.newContent).toBe(`${ITEM}\n${markerLine(r1.newContent, r1.marker.id)}\n  - nested\n`);

    const gap = `${ITEM}\n\n  a second paragraph of the item\n`;
    const r2 = ask(gap, "an item whose text");
    expect(r2.newContent).toBe(`${ITEM}\n${markerLine(r2.newContent, r2.marker.id)}\n\n  a second paragraph of the item\n`);

    // The WHOLE item (the block-comment quote) does walk past both (#465).
    const w1 = ask(nested, `${ITEM}\n  - nested`);
    expect(w1.newContent).toBe(`${ITEM}\n  - nested\n${markerLine(w1.newContent, w1.marker.id)}\n`);
    const w2 = ask(gap, `${ITEM}\n\n  a second paragraph of the item`);
    expect(w2.newContent).toBe(`${ITEM}\n\n  a second paragraph of the item\n${markerLine(w2.newContent, w2.marker.id)}\n`);

    // "- item\n---" is a list then a rule (a lazy line cannot be a setext
    // underline), so the underline is NOT walked over here: the marker keeps
    // the pre-#284 placement between the two.
    const rule = "- an item\n---\nafter\n";
    const r3 = ask(rule, "an item");
    expect(r3.newContent).toBe(`- an item\n${markerLine(r3.newContent, r3.marker.id)}\n---\nafter\n`);
  });

  it("a blockquote line's marker follows the whole quoted run, never a `>` line mid-quote", () => {
    const doc = "> first quoted line\n> second quoted line\n\nafter\n";
    const res = ask(doc, "first quoted line");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`> first quoted line\n> second quoted line\n${line}\n\nafter\n`);
    expect(blockTypes(res.newContent)).toEqual(["blockquote", "html", "paragraph"]);
    expect(res.newContent).not.toContain("> <!--");
  });

  it("…including a quoted run with a blank `>` line inside it, and a lazy unquoted continuation", () => {
    const run = "> first\n>\n> second paragraph of the quote\n\nafter\n";
    const r1 = ask(run, "first");
    expect(r1.newContent).toBe(`> first\n>\n> second paragraph of the quote\n${markerLine(r1.newContent, r1.marker.id)}\n\nafter\n`);

    const lazy = "> first quoted line\nlazily continued\n\nafter\n";
    const r2 = ask(lazy, "first quoted line");
    expect(r2.newContent).toBe(`> first quoted line\nlazily continued\n${markerLine(r2.newContent, r2.marker.id)}\n\nafter\n`);
    expect(blockTypes(r2.newContent)).toEqual(["blockquote", "html", "paragraph"]);
  });

  it("a prose line after a quoted heading is a NEW paragraph, and the walk stops before it", () => {
    const doc = "> # a quoted title\nnot lazy: a paragraph of its own\n";
    const res = ask(doc, "a quoted title");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`> # a quoted title\n${line}\nnot lazy: a paragraph of its own\n`);
  });

  it("an indented line after prose is the paragraph's own continuation (indented code cannot interrupt one)", () => {
    const doc = "one two\n    three four\n\nnext\n";
    const res = ask(doc, "two");
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`one two\n    three four\n${line}\n\nnext\n`);
    expect(blockTypes(res.newContent)).toEqual(["paragraph", "html", "paragraph"]);
  });
});

describe("issue #284: (d) removal and re-splice give the original bytes back", () => {
  const DOCS: Array<[string, string, string]> = [
    ["between paragraphs", `${PARA}\n\nSecond paragraph.\n`, QUOTE],
    ["last paragraph, final newline", `${PARA}\n`, QUOTE],
    ["before a heading", `${PARA}\n## Next\n`, QUOTE],
    ["setext heading", "A title that wraps\nonto two lines\n---\n\nBody.\n", "A title that wraps"],
    ["hard-wrapped list item", "- an item whose text\nwraps onto a second line\n- next item\n", "an item whose text"],
    ["quoted run", "> first quoted line\n> second quoted line\n\nafter\n", "first quoted line"],
    ["indented continuation", "one two\n    three four\n\nnext\n", "two"],
  ];

  it.each(DOCS)("removeMarkerSpan restores the document byte-for-byte (%s)", (_name, doc, quote) => {
    const res = ask(doc, quote);
    const start = res.newContent.indexOf("<!-- @draftmesh");
    expect(removeMarkerSpan(res.newContent, start)).toBe(doc);
  });

  it("#738: an unterminated paragraph round-trips exactly for any anchor in it", () => {
    for (const quote of [QUOTE, "or a real three-way merge?", LINE_3]) {
      const res = add(PARA, {
        type: "suggestion",
        anchor: anchorIn(PARA, quote),
        payload: { op: "replace", replacement: "x" },
      });
      expect(res.newContent).toBe(`${markerLine(res.newContent, res.marker.id)}\n${PARA}`);
      expect(contentHash(res.newContent)).toBe(contentHash(PARA));
      expect(removeMarkerSpan(res.newContent, res.marker.spliceByteOffset)).toBe(PARA);
      const rejected = computeDecideSuggestion(res.newContent, res.marker.id, "reject", THEO);
      if (!rejected.ok) throw new Error(rejected.code);
      expect(rejected.newContent).toBe(PARA);
    }
  });

  it.each([
    ["a heading", "Intro.\n\n# Title\n", "Title"],
    ["a single line", "A\n", "A"],
    ["a last paragraph", "Para one.\n\nLast line\n", "Last line"],
    ["a last list item", "- a\n- b\n", "b"],
  ])("#738: an appended marker keeps the final newline (%s)", (_name, doc, quote) => {
    const res = ask(doc, quote);
    expect(res.newContent).toBe(`${doc}${markerLine(res.newContent, res.marker.id)}\n`);
    expect(contentHash(res.newContent)).toBe(contentHash(doc));
    expect(removeMarkerSpan(res.newContent, res.newContent.indexOf("<!-- @draftmesh"))).toBe(doc);
    const patch = computePatchMarker(
      res.newContent,
      res.marker.id,
      { baseVersionId: "v1", addReply: { text: "the merge" } } as PatchMarkerBody,
      THEO,
      "notes/merge.md",
    );
    if (!patch.ok || patch.kind !== "write") throw new Error("patch did not write");
    expect(patch.newContent.endsWith("-->\n")).toBe(true);
    expect(contentHash(patch.newContent)).toBe(contentHash(doc));
  });

  it("#835: a file left without its newline stays byte-stable on the next reply", () => {
    // What earlier builds wrote at the EOF of a newline-terminated file. A
    // PATCH-by-id owns only the envelope, so it must preserve that historical
    // outside-byte shape rather than silently repairing it.
    const doc = "Intro.\n\n# Title\n";
    const res = ask(doc, "Title");
    const legacy = `${doc}${markerLine(res.newContent, res.marker.id)}`;
    const patch = computePatchMarker(
      legacy,
      res.marker.id,
      { baseVersionId: "v1", addReply: { text: "the merge" } } as PatchMarkerBody,
      THEO,
      "notes/merge.md",
    );
    if (!patch.ok || patch.kind !== "write") throw new Error("patch did not write");
    expect(patch.newContent.startsWith(doc)).toBe(true);
    expect(patch.newContent.endsWith("-->")).toBe(true);
    expect(contentHash(patch.newContent)).toBe(contentHash(legacy));
  });

  it("#738: an empty file gains the marker on its own line with a final newline", () => {
    const res = add("", { anchor: { quote: "" } as AddMarkerBody["anchor"] });
    expect(res.newContent.endsWith("-->\n")).toBe(true);
    expect(contentHash(res.newContent)).toBe(contentHash(""));
    expect(removeMarkerSpan(res.newContent, 0)).toBe("");
  });

  it("rejecting a suggestion anchored mid-paragraph restores the original bytes", () => {
    const doc = `${PARA}\n\nSecond paragraph.\n`;
    const res = add(doc, {
      type: "suggestion",
      anchor: anchorIn(doc, "twenty lines"),
      payload: { op: "replace", replacement: "twenty lines of code" },
    });
    const rejected = computeDecideSuggestion(res.newContent, res.marker.id, "reject", THEO);
    if (!rejected.ok) throw new Error(rejected.code);
    expect(rejected.newContent).toBe(doc);
  });

  it("accepting a suggestion edits the quoted span and nothing else, though the marker sits two lines below it", () => {
    const doc = `${PARA}\n\nSecond paragraph.\n`;
    const res = add(doc, {
      type: "suggestion",
      anchor: anchorIn(doc, "twenty lines"),
      payload: { op: "replace", replacement: "twenty lines of code" },
    });
    const accepted = computeDecideSuggestion(res.newContent, res.marker.id, "accept", THEO);
    if (!accepted.ok) throw new Error(accepted.code);
    expect(accepted.newContent).toBe(doc.replace("twenty lines", "twenty lines of code"));
  });

  it("two markers in one paragraph come out in either order with the original bytes", () => {
    const doc = `${PARA}\n\nSecond paragraph.\n`;
    const first = ask(doc, "A merge is a week");
    const second = ask(first.newContent, "or a real three-way merge?");
    const withoutSecond = removeMarkerSpan(second.newContent, second.newContent.indexOf("<!-- @draftmesh"));
    expect(withoutSecond).toBe(first.newContent);
    const idxFirst = second.newContent.indexOf(`<!-- @draftmesh{"type":"question","id":"${first.marker.id}"`);
    const withoutFirst = removeMarkerSpan(second.newContent, idxFirst) as string;
    expect(removeMarkerSpan(withoutFirst, withoutFirst.indexOf("<!-- @draftmesh"))).toBe(doc);
  });

  it("a reply PATCH on the walked marker is byte-stable: the marker neither moves nor grows prose", () => {
    const doc = `${PARA}\n\nSecond paragraph.\n`;
    const res = ask(doc, QUOTE);
    const patch = computePatchMarker(
      res.newContent,
      res.marker.id,
      { baseVersionId: "v1", addReply: { text: "the merge" } } as PatchMarkerBody,
      THEO,
      "notes/merge.md",
    );
    if (!patch.ok || patch.kind !== "write") throw new Error("patch did not write");
    const stripped = patch.newContent.split("\n").filter((l) => !l.startsWith("<!-- @draftmesh")).join("\n");
    expect(stripped).toBe(doc);
    expect(patch.newContent.indexOf("<!-- @draftmesh")).toBe(res.newContent.indexOf("<!-- @draftmesh"));
  });
});

describe("issue #284: the walk never re-binds a repeated quote (issue #86 guard)", () => {
  it("a quote that repeats LATER in the same paragraph keeps the next-line placement", () => {
    // The marker's own position is the only thing that tells a later
    // re-resolution WHICH "the" a suggestion meant. Walking past the third
    // would silently re-bind it — so this one stays where it was, split
    // render and all.
    const doc = "the cat.\nthe dog.\nthe bird.\n";
    const secondThe = doc.indexOf("the", 1);
    const res = add(doc, {
      type: "suggestion",
      anchor: { quote: "the", spliceByteOffset: secondThe },
      payload: { op: "replace", replacement: "a" },
    });
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`the cat.\nthe dog.\n${line}\nthe bird.\n`);
    const accepted = computeDecideSuggestion(res.newContent, res.marker.id, "accept", THEO);
    if (!accepted.ok) throw new Error(accepted.code);
    expect(accepted.newContent).toBe("the cat.\na dog.\nthe bird.\n");
  });

  it("a quote that repeats only in a LATER paragraph walks, and accept still edits the right one", () => {
    const doc = "the cat.\nthe dog.\n\nthe bird.\n";
    const secondThe = doc.indexOf("the", 1);
    const res = add(doc, {
      type: "suggestion",
      anchor: { quote: "the", spliceByteOffset: secondThe },
      payload: { op: "replace", replacement: "a" },
    });
    const line = markerLine(res.newContent, res.marker.id);
    expect(res.newContent).toBe(`the cat.\nthe dog.\n${line}\n\nthe bird.\n`);
    const accepted = computeDecideSuggestion(res.newContent, res.marker.id, "accept", THEO);
    if (!accepted.ok) throw new Error(accepted.code);
    expect(accepted.newContent).toBe("the cat.\na dog.\n\nthe bird.\n");
  });

  it("the parsed annotation still resolves its anchor from the new position (not orphaned)", () => {
    const doc = `${PARA}\n\nSecond paragraph.\n`;
    const res = ask(doc, QUOTE);
    const parsed: Annotation | undefined = parseMarkers(res.newContent).annotations.find((a) => a.id === res.marker.id);
    expect(parsed?.anchor).toBe(QUOTE);
    expect(parsed?.spliceByteOffset).toBe(res.newContent.indexOf("<!-- @draftmesh"));
  });
});
