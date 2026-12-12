// #1462 (one-model editor U6, spec specs/one-model-editor-design.md D8): a
// suggestion's quote sits on exactly the edited source bytes.
//
// The payload (pm-node-spans.ts `sourceOffsetAt` feeding pm-suggest-payload.ts)
// is never trusted; every check is judged by a markup-insensitive oracle: apply
// the payload to the source the way the host does (the quote ends at
// spliceByteOffset, its TAIL), re-parse, and compare the document's flat text
// with the expected one. A delete is judged by its REAL accept (an empty
// replacement) against the serialized document with the edit applied, so a
// quote that leaves source syntax behind (an emptied `**` pair) is caught. A
// fine replace is judged by its REAL accept too (#1482: the actual replacement
// text, reparsed, so a space typed at a mark's edge that leaves `**bold  **`
// is caught) AND with a private-use sentinel for its replacement, which
// locates the inserted text, so a quote of identical text at another
// occurrence is caught. This oracle is the acceptance for the anchor path: it replaced a
// byte-for-byte wire snapshot, whose only differences from the span path were
// bodies the oracle judged mislocated (pinned below as `wrong`).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { history } from "@tiptap/pm/history";
import { Transform } from "@tiptap/pm/transform";
import { computeAddMarker, computeDecideSuggestion } from "@draftmesh/engine/docs/marker-ops";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, parseMarkdownToPmProgressive, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { hydrateParse } from "../../src/editor/pm/pm-hydrate";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { stripPendingSuggestions } from "../../src/editor/pm/pm-suggest-strip";
import { buildDeleteCaptureTr, buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions, type PendingRegion } from "../../src/editor/pm/pm-suggest-regions";
import {
  pmPositionToSourceOffset,
  snapshotRegion,
  type SuggestPayloadDescriptor,
  type SuggestSnapshotOutcome,
} from "../../src/editor/pm/pm-suggest-payload";
import { applyRandomOpLogged, collectTextRunsInRange, mulberry32, OP_KINDS, type OpKind } from "./suggest-capture-driver";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const schema = buildPmSchema();
const MARKER = '<!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->';
const SENTINEL = "\uE000";

// ---- harness ---------------------------------------------------------------

function stateOf(parse: ParseResult): EditorState {
  return EditorState.create({ schema, doc: parse.doc, plugins: [...suggestCapturePlugins(), history()] });
}

function flatText(doc: PMNode): string {
  return collectTextRunsInRange(doc, 0, doc.content.size)
    .map((r) => r.text)
    .join("");
}

/** PM position of the nth occurrence of `needle` in the doc's flat text, plus `within`. */
function posOf(doc: PMNode, needle: string, nth = 0, within = 0): number {
  const runs = collectTextRunsInRange(doc, 0, doc.content.size);
  const flat = runs.map((r) => r.text).join("");
  let idx = -1;
  for (let i = 0; i <= nth; i++) {
    idx = flat.indexOf(needle, idx + 1);
    if (idx === -1) throw new Error(`posOf: ${JSON.stringify(needle)}#${nth} not found`);
  }
  const target = idx + within;
  let consumed = 0;
  for (const r of runs) {
    if (target < consumed + r.text.length || (target === consumed + r.text.length && within > 0)) {
      return r.pos + (target - consumed);
    }
    consumed += r.text.length;
  }
  throw new Error("posOf: past end");
}

type Edit =
  | { op: "over"; find: string; nth?: number; at?: number; len?: number; text: string }
  | { op: "del"; find: string; nth?: number; at?: number; len?: number }
  | { op: "ins"; find: string; nth?: number; at?: number; text: string };

function applyEdit(state: EditorState, e: Edit): EditorState {
  const from = posOf(state.doc, e.find, e.nth ?? 0, e.at ?? 0);
  const to = e.op === "ins" ? from : from + (e.len ?? e.find.length - (e.at ?? 0));
  const tr = e.op === "del" ? buildDeleteCaptureTr(state, from, to, 1) : buildTypeOverTr(state, from, to, e.text);
  if (tr === null) throw new Error(`${e.op}: null transaction`);
  return state.apply(tr);
}

/** Real (non-pending-insert) text before `pos` in the live doc = the flat offset in the ORIGINAL doc. */
function originalFlatOffset(doc: PMNode, pos: number): number {
  const ins = schema.marks["suggestIns"]!;
  let n = 0;
  doc.descendants((node, at) => {
    if (!node.isText) return true;
    if (ins.isInSet(node.marks)) return false;
    const len = node.text?.length ?? 0;
    if (at + len <= pos) n += len;
    else if (at < pos) n += pos - at;
    return false;
  });
  return n;
}

function regionTexts(region: PendingRegion): { del: string; ins: string } {
  let del = "";
  let ins = "";
  for (const seg of region.segments) {
    if (seg.kind === "del") del += seg.text;
    else ins += seg.text;
  }
  return { del, ins };
}

/** The source after the host accepts `d`: the quote ending at spliceByteOffset gives way to the replacement. */
function hostAccept(source: string, d: SuggestPayloadDescriptor, replacementOverride?: string): string {
  const tail = d.spliceByteOffset;
  const start = tail - d.anchor.length;
  if (d.op === "insert") return source.slice(0, tail) + (replacementOverride ?? d.replacement ?? "") + source.slice(tail);
  const repl = replacementOverride ?? (d.op === "delete" ? "" : d.replacement ?? "");
  return source.slice(0, start) + repl + source.slice(tail);
}

interface Verdict {
  /** The quote is the source's bytes ending at spliceByteOffset. */
  quoteAtOffset: boolean;
  /** Neither end of the quote splits a surrogate pair. */
  surrogateSafe: boolean;
  /** Accepting yields the original text with exactly this region's edit at its own position (null: shape has no separable insert). */
  located: boolean | null;
}

/**
 * The document with `region`'s edit applied and every other pending region
 * reverted: its del segments deleted, its ins segments kept as plain text.
 * Built here from the segments alone, never through the payload code it judges.
 */
function editedDoc(doc: PMNode, region: PendingRegion): PMNode {
  const ins = schema.marks["suggestIns"]!;
  const tr = new Transform(doc);
  const dels = region.segments.filter((s) => s.kind === "del").sort((x, y) => y.from - x.from);
  for (const seg of dels) tr.delete(seg.from, seg.to);
  for (const seg of region.segments) {
    if (seg.kind === "ins") tr.removeMark(tr.mapping.map(seg.from, 1), tr.mapping.map(seg.to, -1), ins);
  }
  return stripPendingSuggestions(tr.doc);
}

function judge(parse: ParseResult, doc: PMNode, region: PendingRegion, d: SuggestPayloadDescriptor): Verdict {
  const src = parse.source;
  const tail = d.spliceByteOffset;
  const start = tail - d.anchor.length;
  const split = (at: number) =>
    at > 0 && at < src.length && /[\ud800-\udbff]/.test(src[at - 1]!) && /[\udc00-\udfff]/.test(src[at]!);
  const { del, ins } = regionTexts(region);
  const orig = flatText(parse.doc);
  const a = originalFlatOffset(doc, region.from);
  let located: boolean | null;
  if (del === "") {
    // Pure insert: text equality (an insert anywhere inside a run of the same
    // character is the same edit).
    const expected = orig.slice(0, a) + ins + orig.slice(a);
    located = flatText(parseMarkdownToPm(hostAccept(src, d), schema).doc) === expected;
  } else if (d.op === "delete") {
    // A delete: the real accept (an empty replacement) against the serialized
    // document with this region applied. A sentinel replacement would hide an
    // emptied delimiter pair (`Some **** and more.`).
    const expected = flatText(parseMarkdownToPm(serializeDocument(parse, editedDoc(doc, region)), schema).doc);
    located = flatText(parseMarkdownToPm(hostAccept(src, d), schema).doc) === expected;
  } else if (!d.blockFallback && d.tableRule === undefined && d.anchor === del && d.replacement === ins) {
    // A fine replace: the sentinel marks WHERE the replaced text was, and the
    // real accept (the actual replacement, reparsed) must read as the
    // serialized document with this region applied, so a replacement that
    // un-closes a delimiter (`**bold  **`) is caught.
    const expected = orig.slice(0, a) + SENTINEL + orig.slice(a + del.length);
    const real = flatText(parseMarkdownToPm(serializeDocument(parse, editedDoc(doc, region)), schema).doc);
    located =
      flatText(parseMarkdownToPm(hostAccept(src, d, SENTINEL), schema).doc) === expected &&
      flatText(parseMarkdownToPm(hostAccept(src, d), schema).doc) === real;
  } else if (d.blockFallback) {
    // The whole-block replace carries the serialized block: text equality.
    const expected = orig.slice(0, a) + ins + orig.slice(a + del.length);
    located = flatText(parseMarkdownToPm(hostAccept(src, d), schema).doc) === expected;
  } else if (!d.blockFallback && d.tableRule === undefined && d.op === "replace") {
    // #1511: a fine quote widened past a later occurrence of D in its block,
    // L + D + R replaced by L + I + R. Judged as the narrow body it carries
    // (D alone, ending where it ends), which must accept to the same bytes.
    located = null;
    const replacement = d.replacement ?? "";
    for (let k = 0; k + del.length <= d.anchor.length && located !== true; k++) {
      const left = d.anchor.slice(0, k);
      const right = d.anchor.slice(k + del.length);
      if (d.anchor.slice(k, k + del.length) !== del || replacement !== left + ins + right) continue;
      const end = tail - right.length;
      const narrow: SuggestPayloadDescriptor =
        ins === ""
          ? { op: "delete", anchor: del, spliceByteOffset: end, blockFallback: false }
          : { op: "replace", anchor: del, replacement: ins, spliceByteOffset: end, blockFallback: false };
      located = hostAccept(src, narrow) === hostAccept(src, d) && judge(parse, doc, region, narrow).located === true;
    }
  } else {
    located = null;
  }
  return {
    quoteAtOffset: start >= 0 && src.slice(start, tail) === d.anchor,
    surrogateSafe: !split(start) && !split(tail),
    located,
  };
}

function descriptorOf(o: SuggestSnapshotOutcome): SuggestPayloadDescriptor {
  if (o === null || "refused" in o) throw new Error(`expected a descriptor, got ${JSON.stringify(o)}`);
  return o;
}

function wireOf(d: SuggestPayloadDescriptor): [string, string, string | null, number] {
  return [d.op, d.anchor, d.op === "delete" ? null : d.replacement ?? "", d.spliceByteOffset];
}

function run(src: string, edits: Edit[]): { parse: ParseResult; doc: PMNode; regions: PendingRegion[] } {
  const parse = parseMarkdownToPm(src, schema);
  let state = stateOf(parse);
  for (const e of edits) state = applyEdit(state, e);
  return { parse, doc: state.doc, regions: scanPendingRegions(state.doc) };
}

// ---- documents ---------------------------------------------------------------

const DOCS: Record<string, string> = {
  dupWords: "the cat and the cat sat on the mat with the cat\n",
  dupBlocks: "Same line here.\n\nSame line here.\n\nSame line here.\n",
  marks: "Some **bold text** and *em text* and [a link](http://x.y/z) and more text end.\n",
  plainEscapes: "Price \\*5\\* and \\*5\\* text here and text\n",
  entities: "Tom &amp; Jerry &copy; went home and went home\n",
  surrogate: "Emoji \u{1F600} here \u{1F600} and café and \u{1D4B3} text \u{1F600} here\n",
  lists: "- item one\n- item two\n  continued line\n  - nested item\n- item one\n",
  quote: "> quoted line one\n> quoted line two\n> quoted line one\n",
  nestedQuote: "> > deep one\n> > deep two\n",
  ordered: "1. first item\n2. first item\n   wrapped first\n",
  table: "| a | b |\n| --- | --- |\n| cell one | cell two |\n| x \\| y | cell one |\n",
  code: "```js\nconst a = 1;\nconst a = 1;\n```\n",
  marker: `Before text ${MARKER} after text after\n`,
  hardBreak: "line one  \nline two\\\nline three line\n",
  heading: "# Heading **bold** words\n\nPara words.\n",
  wrapped: "first line of text\nsecond line of text\nfirst line again\n",
  boldDup: "**cat** cat **cat** cat\n",
  linkDup: "[cat](u) cat [cat](u) cat\n",
  emphEdge: "x *ab* ab *ab* y\n",
  image: "See ![alt text](img.png) and alt text and ![alt text](img.png) end\n",
  codeSpan: "use `x` then x and `x` again\n",
  strike: "keep ~~gone~~ keep gone\n",
  autolink: "see https://a.b/c and https://a.b/c now\n",
  inlineHtml: "a <b>bold</b> b <b>bold</b>\n",
};

// ---- directed controls -------------------------------------------------------

interface Directed {
  name: string;
  src: string;
  edits: Edit[];
  /** The wire tuple the span path must send ([op, quote, replacement|null, spliceByteOffset]) for the last region. */
  want?: [string, string, string | null, number];
  /**
   * A body naming the right text on the WRONG bytes (what the pre-#1462
   * occurrence search sent for this edit). The oracle must reject it, which
   * proves the case discriminates.
   */
  wrong?: [string, string, string | null, number];
}

const DIRECTED: Directed[] = [
  // Exact, and what an occurrence search also found.
  // #1511: a quote that occurs again later in its block is widened until it
  // does not (the host would accept it at the later one); the tail is still
  // the edited occurrence's end.
  { name: "duplicate word, 2nd occurrence", src: DOCS.dupWords!, edits: [{ op: "over", find: "cat", nth: 1, text: "dog" }], want: ["replace", "and the cat", "and the dog", 19] },
  { name: "duplicate word, 3rd, delete", src: DOCS.dupWords!, edits: [{ op: "del", find: "cat", nth: 2 }], want: ["delete", "cat", null, 47] },
  { name: "repeated identical blocks, 3rd", src: DOCS.dupBlocks!, edits: [{ op: "over", find: "line", nth: 2, text: "row" }], want: ["replace", "line", "row", 43] },
  { name: "text after a link", src: DOCS.marks!, edits: [{ op: "over", find: "text", nth: 2, text: "TXT" }], want: ["replace", "text", "TXT", 73] },
  { name: "edge: first char inside **", src: DOCS.marks!, edits: [{ op: "del", find: "bold", len: 1 }], want: ["delete", "b", null, 8] },
  { name: "edge: last char before **", src: DOCS.marks!, edits: [{ op: "del", find: "text", at: 3, len: 1 }], want: ["replace", "**bold text", "**bold tex", 16] },
  { name: "two edits in one block", src: DOCS.marks!, edits: [{ op: "over", find: "Some", text: "Any" }, { op: "over", find: "more", text: "less" }], want: ["replace", "more", "less", 68] },
  { name: "edit after an earlier pending suggestion in the block", src: DOCS.dupWords!, edits: [{ op: "over", find: "cat", nth: 0, text: "dog" }, { op: "over", find: "cat", nth: 2, text: "cow" }], want: ["replace", "cat", "cow", 47] },
  { name: "spanning two inline nodes: whole block", src: DOCS.marks!, edits: [{ op: "del", find: "text and", len: 6 }] },
  { name: "surrogate pairs before the edit", src: DOCS.surrogate!, edits: [{ op: "over", find: "here", nth: 1, text: "there" }], want: ["replace", "here", "there", 46] },
  { name: "whole emoji deleted", src: DOCS.surrogate!, edits: [{ op: "del", find: "\u{1F600}", nth: 1 }] },
  { name: "combining mark", src: DOCS.surrogate!, edits: [{ op: "over", find: "cafe", text: "CAFE" }], want: ["replace", "cafe", "CAFE", 25] },
  // #1511 verify: in a list the host places the envelope inside the item, so
  // only a later occurrence in that item could win; `item` in the last item
  // cannot, and the quote stays narrow.
  { name: "nested list item", src: DOCS.lists!, edits: [{ op: "over", find: "item", nth: 2, text: "ITEM" }], want: ["replace", "item", "ITEM", 54] },
  { name: "list continuation line", src: DOCS.lists!, edits: [{ op: "over", find: "continued", text: "cont" }], want: ["replace", "continued", "cont", 33] },
  { name: "blockquote 3rd line", src: DOCS.quote!, edits: [{ op: "over", find: "one", nth: 1, text: "uno" }], want: ["replace", "one", "uno", 53] },
  { name: "table cell with an escaped pipe", src: DOCS.table!, edits: [{ op: "over", find: "y", text: "z" }], want: ["replace", "y", "z", 56] },
  { name: "text after an inline marker", src: DOCS.marker!, edits: [{ op: "over", find: "after", nth: 1, text: "AFTER" }], want: ["replace", "after", "AFTER", 99] },
  { name: "after a backslash hard break", src: DOCS.hardBreak!, edits: [{ op: "ins", find: "line", nth: 2, text: "Q" }], want: ["insert", "line one  \nline two\\\n", "Q", 21] },
  { name: "heading text after bold", src: DOCS.heading!, edits: [{ op: "over", find: "words", nth: 0, text: "W" }], want: ["replace", "words", "W", 24] },
  { name: "soft-wrapped paragraph, 3rd line", src: DOCS.wrapped!, edits: [{ op: "over", find: "first", nth: 1, text: "FIRST" }], want: ["replace", "first", "FIRST", 44] },
  // An occurrence search mislocated these; the span path is exact.
  {
    name: "plain word after two bold words of the same text",
    src: DOCS.boldDup!,
    edits: [{ op: "over", find: "cat", nth: 3, text: "dog" }],
    want: ["replace", "cat", "dog", 23],
    wrong: ["replace", "cat", "dog", 17],
  },
  {
    name: "insert at the start of a list continuation line",
    src: DOCS.lists!,
    edits: [{ op: "ins", find: "continued", text: "Z" }],
    // #1511 verify: the window stays inside its item's text.
    want: ["insert", "item two\n  ", "Z", 24],
    wrong: ["insert", "- item one\n- item two\n", "Z", 22],
  },
];

describe("suggestion anchors: directed cases", () => {
  for (const c of DIRECTED) {
    it(c.name, () => {
      const { parse, doc, regions } = run(c.src, c.edits);
      expect(regions.length).toBeGreaterThan(0);
      for (const region of regions) {
        const d = descriptorOf(snapshotRegion(doc, region, parse));
        const v = judge(parse, doc, region, d);
        expect(v, `${c.name} ${JSON.stringify(wireOf(d))}`).toEqual({
          quoteAtOffset: true,
          surrogateSafe: true,
          located: v.located === null ? null : true,
        });
      }
      if (c.want !== undefined) {
        const last = regions[regions.length - 1]!;
        expect(wireOf(descriptorOf(snapshotRegion(doc, last, parse)))).toEqual(c.want);
      }
    });
  }

  it("the oracle rejects each pinned wrong body (a regression to it fails)", () => {
    for (const c of DIRECTED.filter((x) => x.wrong !== undefined)) {
      const { parse, doc, regions } = run(c.src, c.edits);
      const region = regions[regions.length - 1]!;
      const [op, anchor, replacement, spliceByteOffset] = c.wrong!;
      const d: SuggestPayloadDescriptor = {
        op: op as SuggestPayloadDescriptor["op"],
        anchor,
        ...(replacement === null ? {} : { replacement }),
        spliceByteOffset,
        blockFallback: false,
      };
      expect(judge(parse, doc, region, d).located, c.name).toBe(false);
    }
  });

  it("an escaped character typed over takes the whole block (quoting the bare `*` would leave its backslash)", () => {
    const { parse, doc, regions } = run(DOCS.plainEscapes!, [{ op: "over", find: "*", nth: 0, text: "cp" }]);
    const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
    expect(d.blockFallback).toBe(true);
    expect(judge(parse, doc, regions[0]!, d)).toEqual({ quoteAtOffset: true, surrogateSafe: true, located: true });
    // ["replace","*","cp",8] quotes the `*` alone: accepting it writes `\cp5\*`.
    const wrong: SuggestPayloadDescriptor = { op: "replace", anchor: "*", replacement: "cp", spliceByteOffset: 8, blockFallback: false };
    expect(judge(parse, doc, regions[0]!, wrong).located).toBe(false);
  });

  it("progressive hydration: an eager block and a hydrated block anchor exactly; a pending block does not map", () => {
    const para = (i: number) => `Para ${i} has the word cat and the word cat again.`;
    const src = Array.from({ length: 12 }, (_, i) => para(i)).join("\n\n") + "\n";
    let parse = parseMarkdownToPmProgressive(src, schema, { eagerChars: 120 });
    expect(parse.blocks.some((b) => b.pending === true)).toBe(true);
    parse = hydrateParse(schema, parse, [7]).next;
    let state = stateOf(parse);
    state = applyEdit(state, { op: "over", find: "cat", nth: 3, text: "dog" });
    const flat = flatText(state.doc);
    const before7 = (flat.slice(0, flat.indexOf("Para 7")).match(/cat/g) ?? []).length;
    state = applyEdit(state, { op: "over", find: "cat", nth: before7 + 1, text: "cow" });
    const regions = scanPendingRegions(state.doc);
    expect(regions).toHaveLength(2);
    // The flat-text oracle cannot see pending blocks; the edited occurrence's
    // source offset is computed directly instead: each edit is the 2nd `cat`
    // of its paragraph (1 is eager, 7 hydrated).
    const tailOf = (i: number) => src.indexOf(para(i)) + para(i).lastIndexOf("cat") + "cat".length;
    const wires = regions.map((r) => wireOf(descriptorOf(snapshotRegion(state.doc, r, parse))));
    expect(wires).toEqual([
      ["replace", "cat", "dog", tailOf(1)],
      ["replace", "cat", "cow", tailOf(7)],
    ]);
    let pendingPos = -1;
    state.doc.forEach((child, offset) => {
      if (pendingPos === -1 && child.type.name === "pendingBlock") pendingPos = offset;
    });
    expect(pendingPos).toBeGreaterThanOrEqual(0);
    expect(pmPositionToSourceOffset(state.doc, pendingPos + 1, parse)).toBeNull();
  });
});

// ---- a deleted soft wrap: the next line's container prefix --------------------

describe("suggestion anchors: deleted text holding a soft wrap", () => {
  // A D that ends in (or is) a wrap `\n` matches the source bytes at its
  // start, but the wrap's source runs on through the next line's container
  // prefix (`> `, the list indent). Quoting D alone would leave that prefix in
  // the joined line as text, so the region's END must map to start + |D|;
  // here it does not, and the region takes the whole-block replace.
  const cases: { name: string; src: string; edit: Edit; wrong: [string, string, string | null, number] }[] = [
    {
      name: "blockquote: typing over the last letter and the wrap",
      src: DOCS.quote!,
      edit: { op: "over", find: "one", nth: 0, at: 2, len: 2, text: "nh" },
      // Accepting it gives "> quoted line onnh> quoted line two".
      wrong: ["replace", "e\n", "nh", 18],
    },
    {
      name: "list item: deleting the wrap",
      src: DOCS.lists!,
      edit: { op: "del", find: "two", at: 3, len: 1 },
      // Accepting it gives "- item two  continued line".
      wrong: ["delete", "\n", null, 22],
    },
    {
      name: "nested blockquote: replacing the last letter and the wrap",
      src: DOCS.nestedQuote!,
      edit: { op: "over", find: "one", at: 2, len: 2, text: "r" },
      wrong: ["replace", "e\n", "r", 13],
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const { parse, doc, regions } = run(c.src, [c.edit]);
      expect(regions).toHaveLength(1);
      const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
      expect(d.blockFallback).toBe(true);
      expect(judge(parse, doc, regions[0]!, d)).toEqual({ quoteAtOffset: true, surrogateSafe: true, located: true });
      const [op, anchor, replacement, spliceByteOffset] = c.wrong;
      const wrong: SuggestPayloadDescriptor = {
        op: op as SuggestPayloadDescriptor["op"],
        anchor,
        ...(replacement === null ? {} : { replacement }),
        spliceByteOffset,
        blockFallback: false,
      };
      const v = judge(parse, doc, regions[0]!, wrong);
      expect(v.quoteAtOffset).toBe(true);
      expect(v.located).toBe(false);
    });
  }
});

// ---- granularity: single-node deletes stay fine ------------------------------

// A delete that stays inside one node is quoted finely, never by the whole
// block: these pin the anchor, so a regression to a coarser anchor fails even
// where the oracle would still call the coarser body located.
const FINE_PROBES: { name: string; src: string; edit: Edit; anchor: string }[] = [
  { name: "delete of a mark's last char (still flanking)", src: "Some **bold text** and more.\n", edit: { op: "del", find: "text", at: 3, len: 1 }, anchor: "t" },
  { name: "delete of a mark's first char (still flanking)", src: "Some **bold text** and more.\n", edit: { op: "del", find: "bold", len: 1 }, anchor: "b" },
  { name: "delete ending at the end of a textblock", src: "Para words end.\n", edit: { op: "del", find: "end." }, anchor: "end." },
  { name: "delete ending before a two-space hard break", src: "line one  \nline two\\\nline three\n", edit: { op: "del", find: "one" }, anchor: "one" },
  { name: "delete ending before a backslash hard break", src: "line one  \nline two\\\nline three\n", edit: { op: "del", find: "two" }, anchor: "two" },
  { name: "delete ending right before an escaped char", src: "Price \\*5\\* and more\n", edit: { op: "del", find: "Price " }, anchor: "Price " },
  { name: "delete between two escapes", src: "Price \\*5\\* and more\n", edit: { op: "del", find: "5" }, anchor: "5" },
  { name: "delete ending at the end of inline code", src: "use `xyz` then\n", edit: { op: "del", find: "yz" }, anchor: "yz" },
  { name: "delete ending before a soft wrap", src: "first line of text\nsecond line\n", edit: { op: "del", find: "text" }, anchor: "text" },
  { name: "delete ending before a blockquote wrap", src: "> quoted line one\n> quoted line two\n", edit: { op: "del", find: "one" }, anchor: "one" },
  { name: "delete ending before a list continuation wrap", src: "- item two\n  continued line\n", edit: { op: "del", find: "two" }, anchor: "two" },
  { name: "delete ending at link text end", src: "a [some link](http://x.y) b\n", edit: { op: "del", find: "link" }, anchor: "link" },
  { name: "delete ending before an image", src: "See ![alt](i.png) end\n", edit: { op: "del", find: "See " }, anchor: "See " },
  { name: "type over the end of a word before closing *", src: "x *abc* y\n", edit: { op: "over", find: "bc", text: "Q" }, anchor: "bc" },
  { name: "type over all of an emphasis' content", src: "Some **bold text** and more.\n", edit: { op: "over", find: "bold text", text: "BT" }, anchor: "bold text" },
  { name: "delete on a soft-wrapped continuation line (after the prefix)", src: "> one\n> two three\n", edit: { op: "del", find: "two" }, anchor: "two" },
  { name: "delete ending before trailing setext underline", src: "Title here\n===\n", edit: { op: "del", find: "here" }, anchor: "here" },
];

describe("suggestion anchors: single-node deletes keep the fine anchor", () => {
  for (const c of FINE_PROBES) {
    it(c.name, () => {
      const { parse, doc, regions } = run(c.src, [c.edit]);
      expect(regions).toHaveLength(1);
      const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
      expect({ fallback: d.blockFallback, anchor: d.anchor }).toEqual({ fallback: false, anchor: c.anchor });
      expect(judge(parse, doc, regions[0]!, d)).toEqual({ quoteAtOffset: true, surrogateSafe: true, located: true });
    });
  }
  it("table cell: deleting a cell's last word keeps the fine hint", () => {
    const { parse, doc, regions } = run("| a | b |\n| --- | --- |\n| cell one | cell two |\n", [{ op: "del", find: "two" }]);
    const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
    expect(d.anchor).toBe("two");
    expect(judge(parse, doc, regions[0]!, d).located).toBe(true);
  });
  it("table cell: deleting text holding an escaped pipe keeps the fine hint", () => {
    const { parse, doc, regions } = run("| a | b |\n| --- | --- |\n| q x \\| y | cell two |\n", [{ op: "del", find: "x | y" }]);
    const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
    expect(d.anchor).toBe("x \\| y");
    expect(judge(parse, doc, regions[0]!, d).located).toBe(true);
  });
  // Changed-span blocks (#1456): the quote is the minimal changed span.
  for (const [name, src, find] of [["heading closing sequence", "# Title words #\n", "words"], ["strike", "keep ~~gone~~ keep\n", "gone"]] as const) {
    it(`changed span: ${name}`, () => {
      const { parse, doc, regions } = run(src, [{ op: "del", find }]);
      const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
      expect(judge(parse, doc, regions[0]!, d)).toEqual({ quoteAtOffset: true, surrogateSafe: true, located: true });
    });
  }
});

// ---- a deletion that empties a delimited inline node --------------------------

describe("suggestion anchors: deleting a delimited node's whole content", () => {
  // Quoting the content alone would leave the delimiters as literal text on
  // accept (`Some **** and more.`); the whole-block replace drops the mark.
  const cases: { name: string; src: string; edit: Edit }[] = [
    { name: "strong", src: "Some **bold text** and more.\n", edit: { op: "del", find: "bold text" } },
    { name: "emphasis", src: "x *em* y\n", edit: { op: "del", find: "em" } },
    { name: "inline code", src: "use `xyz` then\n", edit: { op: "del", find: "xyz" } },
    { name: "nested pairs emptied together", src: "a ***x*** b\n", edit: { op: "del", find: "x" } },
    { name: "inner pair of a nested run", src: "a **c *b*** d\n", edit: { op: "del", find: "b" } },
    { name: "link text", src: "a [some link](http://x.y) b\n", edit: { op: "del", find: "some link" } },
    { name: "strong in a heading", src: "# Heading **bold** words\n", edit: { op: "del", find: "bold" } },
    // At a content edge, leaving whitespace next to a delimiter: the fine
    // body (`**bold **`, `** text**`, `*a **b** *`) is no longer the mark.
    { name: "edge: deleting a mark's last word", src: "Some **bold text** and more.\n", edit: { op: "del", find: "text" } },
    { name: "edge: deleting a mark's first word", src: "Some **bold text** and more.\n", edit: { op: "del", find: "bold" } },
    { name: "edge: deleting the last word of nested emphasis", src: "Nested emphasis: *a **b** c*.\n", edit: { op: "del", find: "c" } },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const { parse, doc, regions } = run(c.src, [c.edit]);
      expect(regions).toHaveLength(1);
      const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
      // Asserted directly: an emptied `[](u)` flattens to the same text as the
      // serializer's output, so the oracle alone cannot see the link case.
      expect(d.blockFallback).toBe(true);
      expect(judge(parse, doc, regions[0]!, d)).toEqual({ quoteAtOffset: true, surrogateSafe: true, located: true });
    });
  }

  it("the oracle rejects the fine body that leaves `****` behind", () => {
    const { parse, doc, regions } = run("Some **bold text** and more.\n", [{ op: "del", find: "bold text" }]);
    const wrong: SuggestPayloadDescriptor = { op: "delete", anchor: "bold text", spliceByteOffset: 16, blockFallback: false };
    expect(hostAccept(parse.source, wrong)).toBe("Some **** and more.\n");
    const v = judge(parse, doc, regions[0]!, wrong);
    expect(v.quoteAtOffset).toBe(true);
    expect(v.located).toBe(false);
  });

  it("table cell: deleting a bold cell's last word lands on accept", () => {
    const { parse, doc, regions } = run("| a | b |\n| --- | --- |\n| **bold text** | two |\n", [{ op: "del", find: "text" }]);
    const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
    // The row frame check sends it to the row quote: the serialized row
    // writes the remaining space as `&#x20;`, outside the fine quote's frame.
    expect(d.tableRule).toBe("row");
    const accepted = flatText(parseMarkdownToPm(hostAccept(parse.source, d), schema).doc);
    expect(accepted).toBe(flatText(parseMarkdownToPm(serializeDocument(parse, editedDoc(doc, regions[0]!)), schema).doc));
  });

  it("table cell: emptying a bold cell takes the cell rule, not the fine hint", () => {
    const { parse, doc, regions } = run("| a | b |\n| --- | --- |\n| **bold** | two |\n", [{ op: "del", find: "bold" }]);
    const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
    expect(d.tableRule).not.toBe("selection");
    expect(d.anchor).not.toBe("bold");
    expect(judge(parse, doc, regions[0]!, d)).toEqual({ quoteAtOffset: true, surrogateSafe: true, located: true });
  });
});

// ---- #1482: a replace at a mark edge, a flanking-changing edit outside ------

/** Each text run of `doc` with the inline marks it carries (suggestion marks excluded): the marks a flat-text check cannot see. */
function markedRuns(doc: PMNode): string[] {
  const out: string[] = [];
  doc.descendants((node) => {
    if (!node.isText) return true;
    const marks = node.marks
      .map((m) => m.type.name)
      .filter((n) => n !== "suggestIns" && n !== "suggestDel")
      .sort();
    const prev = out[out.length - 1];
    const tag = `[${marks.join("+")}]`;
    if (prev !== undefined && prev.startsWith(tag)) out[out.length - 1] = prev + node.text!;
    else out.push(tag + node.text!);
    return false;
  });
  return out;
}

describe("suggestion anchors: edits that would stop a delimiter run flanking (#1482)", () => {
  // Quoted finely, each of these leaves a delimiter that no longer opens or
  // closes on accept (`**bold  **`, `word_em_`). Each takes the whole-block
  // replace, and its accept reparses with the marks the edited document has.
  // `~~` is not here: strikethrough parses as a mark and is edited in place,
  // but a block holding one anchors its suggestions on the minimal changed
  // span (`anchorsByChangedSpan`), whose body is the serialized block's own
  // bytes (`keep ~~gone text~~` with a space over `text` quotes ` text~~`),
  // never this fine path (see "changed span: strike" above).
  // `seen`: an insert whose wrong body the oracle's flat-text judge rejects
  // too (a re-paired `_` changes the text; a lost `**` does not).
  const cases: { name: string; src: string; edit: Edit; wrong: [string, string, string | null, number]; seen?: true }[] = [
    { name: "replace: a space typed over `text` in **bold text**", src: "Some **bold text** and more.\n", edit: { op: "over", find: "text", text: " " }, wrong: ["replace", "text", " ", 16] },
    { name: "replace: a space typed over `bold` in **bold text**", src: "Some **bold text** and more.\n", edit: { op: "over", find: "bold", text: " " }, wrong: ["replace", "bold", " ", 11] },
    { name: "replace: a space at the end of __bold text__", src: "Some __bold text__ and more.\n", edit: { op: "over", find: "text", text: " " }, wrong: ["replace", "text", " ", 16] },
    { name: "replace: a space at the end of *em text*", src: "Some *em text* and more.\n", edit: { op: "over", find: "text", text: " " }, wrong: ["replace", "text", " ", 13] },
    { name: "replace: a space at the end of _em text_", src: "Some _em text_ and more.\n", edit: { op: "over", find: "text", text: " " }, wrong: ["replace", "text", " ", 13] },
    { name: "delete: the space before _em_", src: "a word _em_ b\n", edit: { op: "del", find: " em", len: 1 }, wrong: ["delete", " ", null, 7] },
    { name: "delete: the space after _em_", src: "a _em_ word b\n", edit: { op: "del", find: " word", len: 1 }, wrong: ["delete", " ", null, 7] },
    { name: "delete: the space before __em__", src: "a word __em__ b\n", edit: { op: "del", find: " em", len: 1 }, wrong: ["delete", " ", null, 7] },
    { name: "replace: a letter typed over the space before _em_", src: "a word _em_ b\n", edit: { op: "over", find: " em", len: 1, text: "x" }, wrong: ["replace", " ", "x", 7] },
    { name: "insert: a space typed at the end of **bold**", src: "Some **bold** and\n", edit: { op: "ins", find: "bold", at: 4, text: " " }, wrong: ["insert", "Some **bold", " ", 11] },
    // The node kinds survive these, but a delimiter re-pairs with a LATER
    // one: the skeleton alone cannot see it, what each node covers can.
    { name: "replace: `o ` typed over foo's last letter re-pairs _ with my_var_", src: "_foo_ my_var_ end\n", edit: { op: "over", find: "foo", at: 2, len: 1, text: "o " }, wrong: ["replace", "o", "o ", 4] },
    { name: "insert: ` bar ` at the end of _foo_ re-pairs _ with some_var_", src: "Read _foo_ then some_var_ end\n", edit: { op: "ins", find: "foo", at: 3, text: " bar " }, wrong: ["insert", "Read _foo", " bar ", 9], seen: true },
    // Typed at a strong's content start, the insert lands before its opener;
    // a typed delimiter there opens a node over the old one.
    { name: "insert: `__x` at the start of __em__ opens a strong over x__em", src: "a __em__ b\n", edit: { op: "ins", find: "em", text: "__x" }, wrong: ["insert", "a ", "__x", 2], seen: true },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const { parse, doc, regions } = run(c.src, [c.edit]);
      expect(regions).toHaveLength(1);
      const region = regions[0]!;
      const d = descriptorOf(snapshotRegion(doc, region, parse));
      expect(d.blockFallback).toBe(true);
      expect(judge(parse, doc, region, d)).toEqual({ quoteAtOffset: true, surrogateSafe: true, located: true });
      // The accept reparses with the edited document's marks intact.
      const edited = parseMarkdownToPm(serializeDocument(parse, editedDoc(doc, region)), schema).doc;
      expect(markedRuns(parseMarkdownToPm(hostAccept(parse.source, d), schema).doc)).toEqual(markedRuns(edited));
      // The fine body it replaced breaks the delimiters, and the oracle sees it.
      const [op, anchor, replacement, spliceByteOffset] = c.wrong;
      const wrong: SuggestPayloadDescriptor = {
        op: op as SuggestPayloadDescriptor["op"],
        anchor,
        ...(replacement === null ? {} : { replacement }),
        spliceByteOffset,
        blockFallback: false,
      };
      const v = judge(parse, doc, region, wrong);
      expect(v.quoteAtOffset).toBe(true);
      if (op !== "insert" || c.seen === true) expect(v.located).toBe(false);
      expect(markedRuns(parseMarkdownToPm(hostAccept(parse.source, wrong), schema).doc)).not.toEqual(markedRuns(edited));
    });
  }

  // `_x` typed at the start of `_em_` is the same shape, and leaves the fine
  // path; its whole-block body is not asserted here, because the serializer
  // writes that block as `a _&#x78;_&#x65;m_ b` (an emphasis over `x`), its
  // own defect outside this anchor check.
  it("insert: `_x` at the start of _em_ leaves the fine path (the fine body opens an emphasis over x_em)", () => {
    const { parse, doc, regions } = run("a _em_ b\n", [{ op: "ins", find: "em", text: "_x" }]);
    expect(regions).toHaveLength(1);
    expect(descriptorOf(snapshotRegion(doc, regions[0]!, parse)).blockFallback).toBe(true);
    const wrong: SuggestPayloadDescriptor = { op: "insert", anchor: "a ", replacement: "_x", spliceByteOffset: 2, blockFallback: false };
    expect(hostAccept(parse.source, wrong)).toBe("a _x_em_ b\n");
    expect(judge(parse, doc, regions[0]!, wrong)).toEqual({ quoteAtOffset: true, surrogateSafe: true, located: false });
  });

  // Controls: the same shapes where the delimiters still flank stay fine (the
  // space ones quote `word ` with it: #1511, a later space repeats it). A
  // `*` run may open or close intraword (CommonMark), `_` may not; inline
  // code and link text keep their syntax with whitespace at an edge.
  const fine: { name: string; src: string; edit: Edit; anchor: string }[] = [
    { name: "delete: the space before *em* (`*` opens intraword)", src: "a word *em* b\n", edit: { op: "del", find: " em", len: 1 }, anchor: "word " },
    { name: "delete: the space before **em**", src: "a word **em** b\n", edit: { op: "del", find: " em", len: 1 }, anchor: "word " },
    { name: "replace: a letter over the space before *em*", src: "a word *em* b\n", edit: { op: "over", find: " em", len: 1, text: "x" }, anchor: "word " },
    { name: "replace: letters over the end of **bold text**", src: "Some **bold text** and more.\n", edit: { op: "over", find: "text", text: "TXT" }, anchor: "text" },
    { name: "replace: a space at the end of inline code", src: "Some `code text` and more.\n", edit: { op: "over", find: "text", text: " " }, anchor: "text" },
    { name: "replace: a space at the end of link text", src: "Some [link text](u) and more.\n", edit: { op: "over", find: "text", text: " " }, anchor: "text" },
    { name: "insert: a letter at the end of **bold**", src: "Some **bold** and\n", edit: { op: "ins", find: "bold", at: 4, text: "x" }, anchor: "Some **bold" },
  ];
  for (const c of fine) {
    it(`stays fine: ${c.name}`, () => {
      const { parse, doc, regions } = run(c.src, [c.edit]);
      expect(regions).toHaveLength(1);
      const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
      expect({ fallback: d.blockFallback, anchor: d.anchor }).toEqual({ fallback: false, anchor: c.anchor });
      expect(judge(parse, doc, regions[0]!, d)).toEqual({ quoteAtOffset: true, surrogateSafe: true, located: true });
    });
  }
});

// ---- #1511: the real host accepts the quote where the author edited -----------

const STAMP = {
  marker: { author: "Reviewer", principalId: "01TEST", principalKind: "user" as const },
  commitAuthor: { name: "Reviewer", email: "r@e.local" },
  usedFallback: false,
};

/**
 * The document after the REAL host adds `d` as a suggestion and accepts it
 * (engine marker-ops.ts `computeAddMarker` + `computeDecideSuggestion`). The
 * host keeps no offset for a suggestion: it places the envelope after the
 * paragraph and accepts at the occurrence of the quote ending nearest before
 * the envelope, which `hostAccept` (the quote at `spliceByteOffset`) cannot
 * see.
 */
function realAccept(source: string, d: SuggestPayloadDescriptor): string {
  const added = computeAddMarker(
    source,
    {
      type: "suggestion",
      baseVersionId: "v1",
      anchor: { quote: d.anchor, spliceByteOffset: d.spliceByteOffset },
      payload: d.op === "delete" ? { op: "delete" } : { op: d.op, replacement: d.replacement ?? "" },
    },
    STAMP,
    "doc.md"
  );
  if (!added.ok) throw new Error(`computeAddMarker refused ${JSON.stringify(wireOf(d))}: ${added.code}`);
  const accepted = computeDecideSuggestion(added.newContent, added.marker.id, "accept", STAMP);
  if (!accepted.ok) throw new Error(`computeDecideSuggestion refused ${JSON.stringify(wireOf(d))}: ${accepted.code}`);
  return accepted.newContent;
}

function bodyOf([op, anchor, replacement, spliceByteOffset]: [string, string, string | null, number]): SuggestPayloadDescriptor {
  return {
    op: op as SuggestPayloadDescriptor["op"],
    anchor,
    ...(replacement === null ? {} : { replacement }),
    spliceByteOffset,
    blockFallback: false,
  };
}

describe("suggestion anchors: the host accepts the edited occurrence (#1511)", () => {
  // Each quote also occurs LATER in its block, where the host would accept
  // it: the envelope lands after the paragraph and accept takes the
  // occurrence ending nearest before it. The quote is widened until it
  // cannot. `accepted` is the source with exactly the edited bytes changed;
  // `narrow` is the pre-#1511 body, quoted on the right bytes, which the real
  // host accepted elsewhere.
  const cases: { name: string; src: string; edit: Edit; accepted: string; narrow: [string, string, string | null, number] }[] = [
    {
      name: "a single space deleted, in a block holding a marker envelope",
      src: `word one more ${MARKER}\n`,
      edit: { op: "del", find: " ", len: 1 },
      accepted: `wordone more ${MARKER}\n`,
      narrow: ["delete", " ", null, 5],
    },
    {
      name: "a single space deleted, before an envelope mid-paragraph",
      src: `word one ${MARKER} more\n`,
      edit: { op: "del", find: " ", len: 1 },
      accepted: `wordone ${MARKER} more\n`,
      narrow: ["delete", " ", null, 5],
    },
    {
      name: "a single space deleted, no envelope",
      src: "word one more\n",
      edit: { op: "del", find: " ", len: 1 },
      accepted: "wordone more\n",
      narrow: ["delete", " ", null, 5],
    },
    {
      name: "the 2nd of three identical words deleted",
      src: DOCS.dupWords!,
      edit: { op: "del", find: "cat", nth: 1 },
      accepted: "the cat and the  sat on the mat with the cat\n",
      narrow: ["delete", "cat", null, 19],
    },
    {
      name: "a letter typed over a space a later space repeats",
      src: "a word *em* b\n",
      edit: { op: "over", find: " em", len: 1, text: "x" },
      accepted: "a wordx*em* b\n",
      narrow: ["replace", " ", "x", 7],
    },
    {
      name: "an insert whose preceding window repeats later",
      src: "a a a\n",
      edit: { op: "ins", find: "a", at: 1, text: "Z" },
      accepted: "aZ a a\n",
      narrow: ["insert", "a", "Z", 1],
    },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const { parse, doc, regions } = run(c.src, [c.edit]);
      expect(regions).toHaveLength(1);
      const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
      expect(d.blockFallback).toBe(false);
      expect(parse.source.slice(d.spliceByteOffset - d.anchor.length, d.spliceByteOffset)).toBe(d.anchor);
      expect(hostAccept(parse.source, d)).toBe(c.accepted);
      expect(realAccept(parse.source, d)).toBe(c.accepted);
      // The narrow body names the right bytes, and the real host accepted it elsewhere.
      const narrow = bodyOf(c.narrow);
      expect(hostAccept(parse.source, narrow)).toBe(c.accepted);
      expect(realAccept(parse.source, narrow)).not.toBe(c.accepted);
    });
  }

  it("a quote that repeats only in a LATER block stays narrow", () => {
    const { parse, doc, regions } = run("alpha beta\n\nalpha beta\n", [{ op: "del", find: "beta" }]);
    const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
    expect(wireOf(d)).toEqual(["delete", "beta", null, 10]);
    expect(realAccept(parse.source, d)).toBe("alpha \n\nalpha beta\n");
  });

  it.each([
    ["a word typed over", { op: "over", find: "the", nth: 0, text: "THE" } as Edit, ["replace", "the", "THE", 9], "- x\n- THE\n- the\n"],
    ["an insert at the item's end", { op: "ins", find: "the", nth: 0, at: 3, text: "!" } as Edit, ["insert", "the", "!", 9], "- x\n- the!\n- the\n"],
  ] as const)("#1511 verify: %s in a list item a later item repeats stays in its item", (_name, edit, wire, accepted) => {
    const src = "- x\n- the\n- the\n";
    const { parse, doc, regions } = run(src, [edit]);
    const d = descriptorOf(snapshotRegion(doc, regions[0]!, parse));
    expect(wireOf(d)).toEqual(wire);
    // The real host places the envelope inside item 2 and accepts there.
    const added = computeAddMarker(
      src,
      {
        type: "suggestion",
        baseVersionId: "v1",
        anchor: { quote: d.anchor, spliceByteOffset: d.spliceByteOffset },
        payload: d.op === "delete" ? { op: "delete" } : { op: d.op, replacement: d.replacement ?? "" },
      },
      STAMP,
      "doc.md"
    );
    if (!added.ok) throw new Error(added.code);
    expect(added.newContent.startsWith("- x\n- the\n  <!--")).toBe(true);
    expect(realAccept(src, d)).toBe(accepted);
  });

  it("every directed case: the real host's accept reads as the edited document", () => {
    const failures: string[] = [];
    for (const c of DIRECTED) {
      const { parse, doc, regions } = run(c.src, c.edits);
      for (const region of regions) {
        const d = descriptorOf(snapshotRegion(doc, region, parse));
        const expected = flatText(parseMarkdownToPm(serializeDocument(parse, editedDoc(doc, region)), schema).doc);
        if (flatText(parseMarkdownToPm(realAccept(parse.source, d), schema).doc) !== expected) {
          failures.push(`${c.name} ${JSON.stringify(wireOf(d))}`);
        }
      }
    }
    expect(failures).toEqual([]);
  });
});

// ---- fuzz (oracle-judged) ----------------------------------------------------

const FUZZ_KINDS: readonly OpKind[] = [...OP_KINDS, ...OP_KINDS, "sweep", "undo", "retract"];
const GOLDEN = ["images-edge.md", "pre-760-edit-escapes.md", "source-fidelity.md"];

function hasLoneSurrogate(s: string): boolean {
  return /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);
}

describe("suggestion anchors: seeded fuzz, oracle-judged", () => {
  const docs: [string, string][] = [
    ...Object.entries(DOCS),
    ...GOLDEN.map((f): [string, string] => [f, readFileSync(path.join(HERE, "golden-corpus", f), "utf8")]),
  ];
  for (const [name, src] of docs) {
    it(`${name}: every fine quote sits at its offset and lands on the edited text`, () => {
      const parse = parseMarkdownToPm(src, schema);
      const failures: string[] = [];
      let judged = 0;
      for (let seed = 1; seed <= 10; seed++) {
        let state = stateOf(parse);
        const rng = mulberry32(seed * 7919);
        for (let step = 0; step < 10; step++) {
          state = applyRandomOpLogged(state, rng, FUZZ_KINDS).state;
          for (const region of scanPendingRegions(state.doc)) {
            const o = snapshotRegion(state.doc, region, parse);
            if (o === null || "refused" in o) continue;
            const { del, ins } = regionTexts(region);
            const v = judge(parse, state.doc, region, o);
            judged++;
            const tag = `${name} seed=${seed} step=${step} ${JSON.stringify(wireOf(o))}`;
            if (!v.quoteAtOffset) failures.push(`quote not at offset: ${tag}`);
            // The random driver deletes single UTF-16 units: a lone-surrogate
            // region splits a pair by construction. It also types at any
            // UTF-16 offset, inside a pair too.
            const before = state.doc.textBetween(Math.max(0, region.from - 1), region.from, "", "");
            const after = state.doc.textBetween(region.to, Math.min(state.doc.content.size, region.to + 1), "", "");
            const insidePair = /^[\ud800-\udbff]$/.test(before) && /^[\udc00-\udfff]$/.test(after);
            const lone = hasLoneSurrogate(del + ins) || insidePair;
            if (!v.surrogateSafe && !lone) failures.push(`surrogate split: ${tag}`);
            // A whole-block replace is applyRegion's serialized block by
            // construction; its flat text differs only by whitespace the
            // parser trims (a block left ending in a space).
            if (v.located === false && !lone && !o.blockFallback) failures.push(`mislocated: ${tag}`);
            // #1511: the real host accepts the quote at spliceByteOffset, not
            // at another occurrence. An empty anchor is the known v1
            // last-resort insert the host orphans (pm-suggest-payload.ts).
            if (!lone && o.anchor !== "" && realAccept(parse.source, o) !== hostAccept(parse.source, o)) {
              failures.push(`host accepts elsewhere: ${tag}`);
            }
          }
        }
      }
      expect(judged).toBeGreaterThan(0);
      expect(failures.slice(0, 5)).toEqual([]);
    }, 60_000);
  }
});
