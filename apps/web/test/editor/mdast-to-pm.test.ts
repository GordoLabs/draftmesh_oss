// One-model editor U1 (#1451): the span builder (mdast-to-pm.ts) agrees with
// today's projection (md-to-pm.ts) block for block, and every node it builds
// carries a source span that nests, orders and (for islands and verbatim
// atoms) slices back to its own bytes.
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Node as PMNode } from "@tiptap/pm/model";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans, type PmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { compareTopLevel, spanInvariantViolations } from "./roundtrip-helpers";

const CORPUS_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "golden-corpus");
const fixtureNames = readdirSync(CORPUS_DIR)
  .filter((name) => name.endsWith(".md"))
  .sort();

const schema = buildPmSchema();

beforeAll(() => {
  // md-to-pm.ts warns once per degraded block in DEV.
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});

/** Build both ways and assert agreement plus every span invariant. */
function expectAgreement(source: string): { built: PmWithSpans; projected: ReturnType<typeof parseMarkdownToPm> } {
  const projected = parseMarkdownToPm(source, schema);
  const built = buildPmWithSpans(source, schema);
  const { disagreements } = compareTopLevel(projected.doc, built.doc);
  expect(disagreements).toEqual([]);
  // .eq, per top-level block, directly (compareTopLevel's own contract).
  expect(built.doc.childCount).toBe(projected.doc.childCount);
  projected.doc.forEach((node, _offset, i) => expect(built.doc.child(i).eq(node)).toBe(true));
  expect(spanInvariantViolations(source, built, projected.blocks)).toEqual([]);
  return { built, projected };
}

const span = (built: PmWithSpans, node: PMNode): string => {
  const s = built.spans.get(node);
  if (s === undefined) throw new Error(`no span for ${node.type.name}`);
  return `${s.from}-${s.to}`;
};

/** The source text under a node's span. */
const under = (source: string, built: PmWithSpans, node: PMNode): string => {
  const s = built.spans.get(node)!;
  return source.slice(s.from, s.to);
};

/** Every text node of `node`, in document order. */
function texts(node: PMNode): PMNode[] {
  const out: PMNode[] = [];
  node.descendants((child) => {
    if (child.isText) out.push(child);
  });
  return out;
}

const MARKER = '<!--@draftmesh{"type":"comment","id":"c-1","author":"maya","payload":{"text":"check"}}-->';
const MARKER_2 = '<!--@draftmesh{"type":"comment","id":"c-2","author":"theo","payload":{"text":"other"}}-->';

describe("buildPmWithSpans: agreement with md-to-pm over the golden corpus", () => {
  it("the corpus is non-empty and includes the byte-order-mark fixture", () => {
    expect(fixtureNames).toContain("leading-bom.md");
    expect(fixtureNames.some((name) => name.startsWith("inv3-"))).toBe(true);
  });

  for (const name of fixtureNames) {
    it(`${name}: every top-level block .eq()s md-to-pm's, and the span invariants hold`, () => {
      expectAgreement(readFileSync(path.join(CORPUS_DIR, name), "utf8"));
    });
  }
});

describe("spanInvariantViolations catches a broken span", () => {
  // The corpus loop checks spans only through this function, so each category
  // it reports is proven here against a deliberately damaged copy.
  const source = "Hello **world** and more\n\n<div>\ncode\n</div>\n";
  const damaged = (damage: (built: PmWithSpans, spans: WeakMap<PMNode, { from: number; to: number }>) => void): string[] => {
    const built = buildPmWithSpans(source, schema);
    const spans = new WeakMap<PMNode, { from: number; to: number }>();
    const copy = (node: PMNode): void => {
      const s = built.spans.get(node);
      if (s !== undefined) spans.set(node, { ...s });
      node.forEach(copy);
    };
    copy(built.doc);
    damage(built, spans);
    return spanInvariantViolations(source, { ...built, spans }, parseMarkdownToPm(source, schema).blocks);
  };

  it("the undamaged build has no violations", () => {
    expect(damaged(() => {})).toEqual([]);
  });

  it("missing, not nested, overlapping, verbatim and block-range damage each have their category", () => {
    const paragraph = (built: PmWithSpans): PMNode => built.doc.child(0);
    expect(damaged((built, spans) => spans.delete(paragraph(built).child(0)))).toContain("missing-span:text");
    expect(
      damaged((built, spans) => spans.set(paragraph(built).child(0), { from: 0, to: source.length }))
    ).toContain("not-nested:text");
    expect(
      damaged((built, spans) => {
        const second = spans.get(paragraph(built).child(1))!;
        spans.set(paragraph(built).child(1), { from: second.from - 3, to: second.to });
      })
    ).toContain("sibling-overlap:text");
    expect(
      damaged((built, spans) => {
        const island = built.doc.child(1);
        expect(island.type.name).toBe("opaqueBlock");
        const s = spans.get(island)!;
        spans.set(island, { from: s.from + 1, to: s.to });
      })
    ).toContain("verbatim-mismatch:opaqueBlock");
    const built = buildPmWithSpans(source, schema);
    const ranges = parseMarkdownToPm(source, schema).blocks.map((b) => ({ from: b.from, to: b.to + 1 }));
    expect(spanInvariantViolations(source, built, ranges)).toContain("block-range-differs-from-projection");
  });
});

describe("buildPmWithSpans: focused cases", () => {
  it("an empty and a whitespace-only source: md-to-pm's placeholder paragraph, spanned", () => {
    for (const source of ["", "\n\n  \n"]) {
      const { built, projected } = expectAgreement(source);
      expect(projected.blocks).toEqual([]);
      expect(built.blocks).toEqual([]);
      expect(span(built, built.doc.child(0))).toBe(`0-${source.length}`);
    }
  });

  it("nested lists: items, their paragraphs and the inner list all nest", () => {
    const source = "- one\n  - inner *a*\n  - inner b\n- two\n\n1. first\n2. second\n";
    const { built } = expectAgreement(source);
    const bullet = built.doc.child(0);
    expect(bullet.type.name).toBe("bulletList");
    const firstItem = bullet.child(0);
    expect(under(source, built, firstItem)).toBe("- one\n  - inner *a*\n  - inner b");
    const inner = firstItem.child(1);
    expect(inner.type.name).toBe("bulletList");
    expect(under(source, built, inner)).toBe("- inner *a*\n  - inner b");
    expect(texts(inner).map((t) => under(source, built, t))).toEqual(["inner ", "a", "inner b"]);
    expect(built.doc.child(1).type.name).toBe("orderedList");
  });

  it("a table: rows, cells and cell inlines", () => {
    const source = "| a | **b** |\n| - | :-: |\n| `c` | [d](u) |\n";
    const { built } = expectAgreement(source);
    const table = built.doc.child(0);
    expect(table.type.name).toBe("table");
    expect(table.childCount).toBe(2);
    expect(under(source, built, table.child(0))).toBe("| a | **b** |");
    expect(texts(table).map((t) => under(source, built, t))).toEqual(["a", "b", "`c`", "d"]);
  });

  it("a blockquote of a paragraph and a list", () => {
    const source = "> quoted _text_\n>\n> - item\n";
    const { built } = expectAgreement(source);
    const quote = built.doc.child(0);
    expect(quote.type.name).toBe("blockquote");
    expect(quote.childCount).toBe(2);
    expect(under(source, built, quote.child(0))).toBe("quoted _text_");
    expect(under(source, built, quote.child(1))).toBe("- item");
  });

  it("inline marker chips: the chip's span is its envelope's bytes", () => {
    const source = `Before ${MARKER} after.\n`;
    const { built } = expectAgreement(source);
    const paragraph = built.doc.child(0);
    const chip = paragraph.child(1);
    expect(chip.type.name).toBe("markerChip");
    expect(under(source, built, chip)).toBe(MARKER);
    expect(under(source, built, paragraph.child(0))).toBe("Before ");
    expect(under(source, built, paragraph.child(2))).toBe(" after.");
  });

  it("a marker-only block (a standalone envelope between paragraphs) and a list item's flow marker", () => {
    const source = `Intro.\n\n${MARKER}\n\n- item\n  ${MARKER_2}\n`;
    const { built } = expectAgreement(source);
    const standalone = built.doc.child(1);
    expect(standalone.type.name).toBe("paragraph");
    expect(standalone.child(0).type.name).toBe("markerChip");
    expect(under(source, built, standalone)).toBe(MARKER);
    expect(under(source, built, standalone.child(0))).toBe(MARKER);
    // A list item's continuation-line marker is flow html in mdast; md-to-pm
    // makes it a marker-only paragraph inside the item.
    const list = built.doc.child(2);
    expect(list.type.name).toBe("bulletList");
    const flow = list.child(0).child(1);
    expect(flow.type.name).toBe("paragraph");
    expect(flow.child(0).type.name).toBe("markerChip");
    expect(under(source, built, flow)).toBe(MARKER_2);
    expect(under(source, built, flow.child(0))).toBe(MARKER_2);
  });

  it("a CRLF document: block spans include the line's \\r exactly as md-to-pm's ranges do", () => {
    const source = "# Title\r\n\r\nOne **two**\r\nthree\r\n\r\n- a\r\n- b\r\n";
    const { built, projected } = expectAgreement(source);
    expect(built.blocks.map((b) => [b.from, b.to])).toEqual(projected.blocks.map((b) => [b.from, b.to]));
    // Lezer's range for `# Title\r` keeps the `\r`; mdast's heading ends before it.
    expect(under(source, built, built.doc.child(0))).toBe("# Title\r");
  });

  it("lone CR line endings before a table: the table stays editable, as md-to-pm keeps it", () => {
    // micromark ends a line at a lone CR too; counting only LF shifted every
    // later block's line numbers and made tableLayout's row check refuse.
    const CR = String.fromCharCode(13);
    const source = `Intro${CR}still intro\n\n| a | b |\n| - | - |\n| 1 | 2 |\n`;
    const { built } = expectAgreement(source);
    const kinds: string[] = [];
    built.doc.forEach((n) => kinds.push(n.type.name));
    expect(kinds).toContain("table");
  });

  it("an astral character (emoji) before a link: spans are UTF-16 indices", () => {
    const emoji = String.fromCodePoint(0x1f600);
    const source = `${emoji} see [the link](https://example.com) now\n`;
    const { built } = expectAgreement(source);
    const runs = texts(built.doc.child(0));
    expect(runs.map((t) => under(source, built, t))).toEqual([`${emoji} see `, "the link", " now"]);
    // The link text starts after the 2 UTF-16 units of the emoji, not 1.
    expect(built.spans.get(runs[1]!)!.from).toBe(source.indexOf("the link"));
  });

  it("a leading byte-order mark: spans stay in the original string's index space", () => {
    const BOM = String.fromCharCode(0xfeff);
    const source = `${BOM}# Title\n\nA [link](u) here.\n`;
    const { built, projected } = expectAgreement(source);
    // Pinned, not endorsed: today's md-to-pm degrades the first block. Lezer
    // reads `<BOM># Title` as a Paragraph (U+FEFF is not whitespace to it),
    // while micromark strips the BOM and reads a heading, so the round-trip
    // probe (which never writes a BOM) fails and the block is an island of
    // kind Paragraph. The builder agrees because it runs the same probe.
    expect(projected.blocks[0]).toMatchObject({ from: 0, kind: "Paragraph", editable: false });
    expect(built.doc.child(0).type.name).toBe("opaqueBlock");
    expect(built.doc.child(0).attrs["rawText"]).toBe(`${BOM}# Title`);
    // micromark reports offsets with the BOM removed; the builder shifts them
    // back, so the second block's text runs slice to their own bytes.
    const runs = texts(built.doc.child(1));
    expect(runs.map((t) => under(source, built, t))).toEqual(["A ", "link", " here."]);
  });

  it("the golden BOM fixture: pins today's md-to-pm outcome for the heading after the mark", () => {
    const source = readFileSync(path.join(CORPUS_DIR, "leading-bom.md"), "utf8");
    expect(source.charCodeAt(0)).toBe(0xfeff);
    const { built, projected } = expectAgreement(source);
    // Same as above: the first heading is an island today (see that comment).
    expect(projected.doc.child(0).type.name).toBe("opaqueBlock");
    expect(projected.blocks[0]!.editable).toBe(false);
    expect(built.spans.get(built.doc.child(0))).toEqual({ from: 0, to: projected.blocks[0]!.to });
    expect(projected.blocks.slice(1).every((b) => b.editable)).toBe(true);
  });

  it("a link reference defined elsewhere: whole-document context the per-slice parse cannot see", () => {
    // md-to-pm parses `see [x]` alone, where `[x]` is plain text; the
    // whole-document parse resolves it to a linkReference, which the
    // projection does not model. This is a measured disagreement, not a bug
    // the builder hides: pin which side is which.
    const source = "[x]: https://example.com\n\nsee [x]\n";
    const projected = parseMarkdownToPm(source, schema);
    const built = buildPmWithSpans(source, schema);
    expect(spanInvariantViolations(source, built, projected.blocks)).toEqual([]);
    const { disagreements } = compareTopLevel(projected.doc, built.doc);
    expect(projected.blocks[1]!.editable).toBe(true);
    expect(disagreements).toEqual([{ index: 1, category: "paragraph->opaqueBlock:editable-became-island" }]);
  });
});
