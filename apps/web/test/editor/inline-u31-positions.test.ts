// @vitest-environment jsdom
//
// #1456 (one-model editor U3.1): everything that enumerates inline nodes/marks
// or maps PM positions to source, over generated documents full of the four
// new constructs (autolink literals, inline HTML, strike, non-canonical code
// spans). From the adversarial verify's "positions" lens; its red repros were
// fixed in fix round 1 and are pinned in inline-autolink-strike and
// inline-html-code-span. Inputs are generated here; no product content.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import { createElement, createRef } from "react";
import { findCommentRegions } from "@draftmesh/contracts";
import { createTestVersionBackend } from "../../../../test/helpers/version-store-fixture";
import type { DocPrincipal, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { DOMParser as PMDOMParser, DOMSerializer, type Mark, type Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { Transform } from "@tiptap/pm/transform";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, parseMarkdownToPmProgressive, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { hydrateParse } from "../../src/editor/pm/pm-hydrate";
import { literalEdgeStoredMarks } from "../../src/editor/pm/pm-literal-autolink-edge";
import { pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { anchorsByChangedSpan, snapshotRegion, snapshotRegionPayload, type SuggestPayloadDescriptor } from "../../src/editor/pm/pm-suggest-payload";
import { buildDeleteCaptureTr, buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { snapCut, tokenAtoms } from "../../src/editor/pm/pm-suggest-min-span";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { stripPendingSuggestions } from "../../src/editor/pm/pm-suggest-strip";
import { sanitizePastedHtml } from "../../src/editor/pm/pm-paste";
import type { SpliceOutcome } from "../../src/editor/pm/pm-splice";
import { applyRandomOpLogged, mulberry32, OP_KINDS } from "./suggest-capture-driver";

const schema = buildPmSchema();
const reparseSchema = buildPmSchema();

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => {
  vi.restoreAllMocks();
});

class Rng {
  private readonly next: () => number;
  constructor(seed: number) {
    this.next = mulberry32(seed);
  }
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.next() * (hi - lo + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!;
  }
}

// -- Generated documents --------------------------------------------------------

const WORDS = ["alpha", "beta", "gamma", "delta", "notes", "agent", "review", "draft"];
const words = (rng: Rng, n: number): string => Array.from({ length: n }, () => rng.pick(WORDS)).join(" ");

function construct(rng: Rng, inTable = false): string {
  const n = rng.int(1, 99);
  const options = [
    () => `https://ex.test/p${n}`,
    () => `www.ex${n}.test`,
    () => `a${n}@ex.test`,
    () => `<https://ex.test/a${n}>`,
    () => `~~${words(rng, rng.int(1, 2))}~~`,
    () => `~${words(rng, 1)}~`,
    () => "`` a`b ``",
    () => `\` ${words(rng, 1)} \``,
    () => `\`\`${words(rng, 1)}\`\``,
    () => "`` `tick ``",
    () => `<kbd>${words(rng, 1)}</kbd>`,
    () => (inTable ? "<br>" : `${words(rng, 1)}<br>${words(rng, 1)}`),
    () => "<!-- note -->",
    () => `<span class="x">${words(rng, 1)}</span>`,
    () => `<sup>${n}</sup>`,
    () => `**~~${words(rng, 2)}~~**`,
    () => `*https://ex.test/e${n}*`,
    () => `~~https://ex.test/s${n}~~`,
    () => `[link ~~${words(rng, 1)}~~](http://e.test/${n})`,
    () => `~~\`${words(rng, 1)}\`~~`,
    () => `**${words(rng, 1)}**`,
    () => `*${words(rng, 1)}*`,
    () => `\`${words(rng, 1)}\``,
    () => words(rng, rng.int(1, 3)),
  ];
  return rng.pick(options)();
}

function sentence(rng: Rng, inTable = false): string {
  const parts: string[] = [words(rng, 1)];
  for (let i = rng.int(2, 5); i > 0; i--) parts.push(construct(rng, inTable));
  parts.push(words(rng, 1));
  return parts.join(" ");
}

function block(rng: Rng): string {
  switch (rng.int(0, 6)) {
    case 0:
      return `${"#".repeat(rng.int(1, 3))} ${sentence(rng)}`;
    case 1: {
      const items: string[] = [];
      for (let i = rng.int(2, 3); i > 0; i--) items.push(`- ${sentence(rng)}`);
      return items.join("\n");
    }
    case 2:
      return `> ${sentence(rng)}`;
    case 3:
      return `| h1 | h2 |\n| --- | --- |\n| ${sentence(rng, true)} | ${sentence(rng, true)} |`;
    default:
      return rng.int(0, 2) === 0 ? `${sentence(rng)}\n${sentence(rng)}` : sentence(rng);
  }
}

function generateDoc(seed: number): string {
  const rng = new Rng(seed);
  const blocks: string[] = [];
  for (let i = rng.int(3, 6); i > 0; i--) blocks.push(block(rng));
  return blocks.join("\n\n") + "\n";
}

// -- Meaning signature ------------------------------------------------------------

const ATTENTION = new Set(["bold", "italic", "strike"]);
const SUGGEST = new Set(["suggestIns", "suggestDel"]);

function markKey(marks: readonly Mark[], whitespace: boolean): string {
  return marks
    .filter((m) => !SUGGEST.has(m.type.name) && !(whitespace && ATTENTION.has(m.type.name)))
    .map((m) => (m.type.name === "link" ? `link(${String(m.attrs["href"])}|${String(m.attrs["title"] ?? "")})` : m.type.name))
    .sort()
    .join("+");
}

/** What a node means: text with mark keys (form attributes ignored), atoms by raw bytes, structure by type. */
function sig(node: PMNode): string {
  if (node.isTextblock) {
    let out = "";
    let key: string | null = null;
    node.forEach((child) => {
      if (child.isText) {
        for (const ch of child.text ?? "") {
          const k = markKey(child.marks, /\s/.test(ch));
          if (k !== key) {
            out += `⟦${k}⟧`;
            key = k;
          }
          out += ch;
        }
      } else {
        key = null;
        const raw = child.attrs["rawText"] ?? child.attrs["src"] ?? "";
        out += `⟪${child.type.name}:${String(raw)}⟫`;
      }
    });
    const norm = out
      .replace(/[ \t]*\n[ \t]*/g, "\n")
      .replace(/^(⟦[^⟧]*⟧)?[ \t]+/, "$1")
      .replace(/[ \t]+$/, "")
      .replace(/⟦[^⟧]*⟧(?=⟦|⟪|$)/g, "");
    return `${node.type.name}(${norm})`;
  }
  if (node.isLeaf) return `${node.type.name}`;
  const parts: string[] = [];
  node.forEach((child) => parts.push(sig(child)));
  return `${node.type.name}[${parts.join(",")}]`;
}

// -- Edits ------------------------------------------------------------------------

interface Edit {
  label: string;
  doc: PMNode;
}

function textblocksOf(doc: PMNode, index: number): Array<{ from: number; to: number; node: PMNode }> {
  let start = 0;
  for (let i = 0; i < index; i++) start += doc.child(i).nodeSize;
  const out: Array<{ from: number; to: number; node: PMNode }> = [];
  doc.nodesBetween(start, start + doc.child(index).nodeSize, (node, pos) => {
    if (node.isTextblock) {
      out.push({ from: pos + 1, to: pos + node.nodeSize - 1, node });
      return false;
    }
    return true;
  });
  return out;
}

const INSERTS = ["x", "word", " ", "~", "`", "*", ".", ")", "a.b", "<", "/q"];

function randomEdit(rng: Rng, doc: PMNode, index: number): Edit | null {
  const tbs = textblocksOf(doc, index).filter((tb) => tb.to > tb.from);
  if (tbs.length === 0) return null;
  const tb = rng.pick(tbs);
  const state = EditorState.create({ schema, doc });
  const kind = rng.pick(["insert", "insert", "insert", "delete", "delete", "mark", "atom"] as const);
  if (kind === "insert") {
    const pos = rng.int(tb.from, tb.to);
    const text = rng.pick(INSERTS);
    const withSel = state.apply(state.tr.setSelection(TextSelection.create(doc, pos)));
    const stored = literalEdgeStoredMarks(withSel);
    let tr = withSel.tr;
    if (stored !== null) tr = tr.setStoredMarks(stored);
    return { label: `insert ${JSON.stringify(text)}@${pos}`, doc: withSel.apply(tr.insertText(text)).doc };
  }
  if (kind === "delete") {
    const from = rng.int(tb.from, tb.to - 1);
    const to = Math.min(tb.to, from + rng.int(1, 6));
    return { label: `delete [${from},${to})`, doc: state.apply(state.tr.delete(from, to)).doc };
  }
  if (kind === "atom") {
    let at = -1;
    doc.nodesBetween(tb.from, tb.to, (node, pos) => {
      if (at < 0 && node.type.name === "htmlInline" && rng.int(0, 1) === 0) at = pos;
      return true;
    });
    if (at < 0) return null;
    return { label: `delete atom@${at}`, doc: state.apply(state.tr.delete(at, at + 1)).doc };
  }
  const from = rng.int(tb.from, tb.to - 1);
  const to = Math.min(tb.to, from + rng.int(1, 8));
  const markType = rng.pick([schema.marks["bold"]!, schema.marks["italic"]!, schema.marks["strike"]!, schema.marks["code"]!]);
  let has = false;
  doc.nodesBetween(from, to, (node) => {
    if (node.isText && markType.isInSet(node.marks)) has = true;
  });
  const tr = has ? state.tr.removeMark(from, to, markType) : state.tr.addMark(from, to, markType.create());
  return { label: `${has ? "remove" : "add"} ${markType.name} [${from},${to})`, doc: state.apply(tr).doc };
}

interface Tally {
  docs: number;
  blocks: number;
  editableBlocks: number;
  edits: number;
  spliced: number;
  fallback: number;
  /**
   * A table edit whose save reloads as an island: byte-safe (the island keeps
   * the bytes), counted, not failed. Known residual: the table's strict cell
   * pass escapes a link destination (`http\://www\.x.test`) after a strike
   * over part of a `www.` literal beside other constructs.
   */
  tableReloadIsland: string[];
  otherThrow: string[];
  outsideMoved: string[];
  blockCount: string[];
  meaning: string[];
  reloadIsland: string[];
  spanDisagree: string[];
  spanBytes: string[];
}

const tally: Tally = {
  docs: 0,
  blocks: 0,
  editableBlocks: 0,
  edits: 0,
  spliced: 0,
  fallback: 0,
  tableReloadIsland: [],
  otherThrow: [],
  outsideMoved: [],
  blockCount: [],
  meaning: [],
  reloadIsland: [],
  spanDisagree: [],
  spanBytes: [],
};

function checkSpans(name: string, source: string, parse: ParseResult): void {
  let built;
  try {
    built = buildPmWithSpans(source, schema);
  } catch (error) {
    tally.spanDisagree.push(`${name}: builder threw ${String(error)}`);
    return;
  }
  for (let i = 0; i < parse.doc.childCount; i++) {
    if (!parse.blocks[i]!.editable) continue;
    if (!built.doc.child(i).eq(parse.doc.child(i))) {
      tally.spanDisagree.push(`${name} block ${i}: span builder doc differs`);
      continue;
    }
    built.doc.child(i).descendants((node) => {
      if (!node.isInline) return true;
      const span = built.spans.get(node);
      if (span === undefined) {
        tally.spanBytes.push(`${name} block ${i}: no span for ${node.type.name}`);
        return false;
      }
      const bytes = source.slice(span.from, span.to);
      if (node.type.name === "htmlInline") {
        if (bytes !== node.attrs["rawText"]) tally.spanBytes.push(`${name} block ${i}: htmlInline span ${JSON.stringify(bytes)} != ${JSON.stringify(node.attrs["rawText"])}`);
      } else if (node.isText) {
        for (const line of (node.text ?? "").split("\n")) {
          if (line !== "" && !bytes.includes(line)) {
            tally.spanBytes.push(`${name} block ${i}: text ${JSON.stringify(line)} not in span ${JSON.stringify(bytes)}`);
          }
        }
      }
      return false;
    });
  }
}

function runEdits(name: string, source: string, parse: ParseResult, rng: Rng, n: number): void {
  const targets = parse.blocks.map((_, i) => i).filter((i) => parse.blocks[i]!.editable && !parse.doc.child(i).isAtom);
  if (targets.length === 0) return;
  for (let k = 0; k < n; k++) {
    const index = rng.pick(targets);
    const edit = randomEdit(rng, parse.doc, index);
    if (edit === null) continue;
    const block = parse.blocks[index]!;
    const label = `${name} block ${index} ${edit.label}\n  slice:  ${JSON.stringify(source.slice(block.from, block.to))}`;
    const outcomes: SpliceOutcome[] = [];
    let out: string;
    try {
      out = serializeDocument(parse, edit.doc, { spliceObserver: (o) => outcomes.push(o) });
    } catch (error) {
      tally.otherThrow.push(`${label}\n  threw ${String(error)}`);
      continue;
    }
    tally.edits++;
    const outcome = outcomes[0];
    if (outcome?.kind === "spliced") tally.spliced++;
    else tally.fallback++;
    const before = source.slice(0, block.from);
    const after = source.slice(block.to);
    if (!out.startsWith(before) || !out.endsWith(after)) {
      tally.outsideMoved.push(label);
      continue;
    }
    const middle = out.slice(before.length, out.length - after.length);
    const detail = `${label}\n  output: ${JSON.stringify(middle)}\n  outcome: ${JSON.stringify(outcome)}`;
    const reparse = parseMarkdownToPm(out, reparseSchema);
    if (reparse.doc.childCount !== edit.doc.childCount) {
      tally.blockCount.push(detail);
      continue;
    }
    if (!reparse.blocks[index]!.editable) {
      if (edit.doc.child(index).type.name === "table") tally.tableReloadIsland.push(detail);
      else tally.reloadIsland.push(detail);
      continue;
    }
    const want = sig(edit.doc.child(index));
    const got = sig(reparse.doc.child(index));
    if (want !== got) tally.meaning.push(`${detail}\n  want: ${want}\n  got:  ${got}`);
  }
}

// -- Suggest payloads -----------------------------------------------------------------

interface SuggestTally {
  regions: number;
  refusedOrNull: number;
  anchorMisplaced: string[];
  acceptMeaning: string[];
}

const suggestTally: SuggestTally = { regions: 0, refusedOrNull: 0, anchorMisplaced: [], acceptMeaning: [] };
const stripFailures: string[] = [];

/** The doc with every pending region accepted: del text removed, ins text kept. */
function acceptAll(doc: PMNode): PMNode {
  const del = schema.marks["suggestDel"]!;
  const ins = schema.marks["suggestIns"]!;
  const spans: Array<{ from: number; to: number }> = [];
  doc.descendants((node, pos) => {
    if (node.isText && del.isInSet(node.marks)) spans.push({ from: pos, to: pos + node.nodeSize });
    return true;
  });
  const tr = new Transform(doc);
  for (const span of spans.sort((a, b) => b.from - a.from)) tr.delete(span.from, span.to);
  tr.removeMark(0, tr.doc.content.size, ins);
  return tr.doc;
}

function runSuggest(name: string, parse: ParseResult, seeds: number): void {
  for (let s = 1; s <= seeds; s++) {
    const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const rng = mulberry32(s * 977 + name.length);
    const { state, description } = applyRandomOpLogged(state0, rng, OP_KINDS);
    if (serializeDocument(parse, stripPendingSuggestions(state.doc)) !== parse.source) stripFailures.push(`${name} seed ${s} ${description}`);
    const regions = scanPendingRegions(state.doc);
    if (regions.length !== 1) continue;
    const region = regions[0]!;
    suggestTally.regions++;
    let touchesLink = false;
    state.doc.nodesBetween(Math.max(0, region.from - 1), Math.min(state.doc.content.size, region.to + 1), (node, pos) => {
      if (node.isText && node.marks.some((m) => m.type.name === "link") && pos < region.to && pos + node.nodeSize > region.from) touchesLink = true;
      return true;
    });
    if (touchesLink) continue;
    const outcome = snapshotRegion(state.doc, region, parse);
    if (outcome === null || "refused" in outcome) {
      suggestTally.refusedOrNull++;
      continue;
    }
    const block = parse.blocks[region.blockIndex]!;
    const label = `${name} seed ${s} ${description}\n  slice: ${JSON.stringify(parse.source.slice(block.from, block.to))}\n  payload: ${JSON.stringify(outcome)}`;
    const start = outcome.op === "insert" ? outcome.spliceByteOffset - outcome.anchor.length : outcome.spliceByteOffset - outcome.anchor.length;
    if (parse.source.slice(start, outcome.spliceByteOffset) !== outcome.anchor) {
      suggestTally.anchorMisplaced.push(label);
      continue;
    }
    const accepted =
      outcome.op === "insert"
        ? parse.source.slice(0, outcome.spliceByteOffset) + (outcome.replacement ?? "") + parse.source.slice(outcome.spliceByteOffset)
        : parse.source.slice(0, start) + (outcome.replacement ?? "") + parse.source.slice(outcome.spliceByteOffset);
    const expected = acceptAll(state.doc);
    const reparse = parseMarkdownToPm(accepted, reparseSchema);
    if (reparse.doc.childCount !== expected.childCount || !reparse.blocks[region.blockIndex]!.editable) {
      suggestTally.acceptMeaning.push(`${label}\n  accepted block count/island`);
      continue;
    }
    const want = sig(expected.child(region.blockIndex));
    const got = sig(reparse.doc.child(region.blockIndex));
    const textOnly = (x: string): string => x.replace(/⟦[^⟧]*⟧/g, "");
    if (want !== got && textOnly(want) === textOnly(got)) continue;
    if (want !== got) {
      const b2 = reparse.blocks[region.blockIndex]!;
      suggestTally.acceptMeaning.push(`${label}\n  accepted: ${JSON.stringify(accepted.slice(b2.from, b2.to))}\n  want: ${want}\n  got:  ${got}`);
    }
  }
}

// -- Selection anchors ---------------------------------------------------------------

const selectionMisquotes: string[] = [];

function runSelections(name: string, parse: ParseResult): void {
  parse.doc.forEach((top, offset, index) => {
    const block = parse.blocks[index]!;
    if (!block.editable || block.reprojected === true || top.isAtom) return;
    top.descendants((node, rel) => {
      if (!node.isText) return true;
      const text = node.text ?? "";
      if (text.length < 2 || /[\n\\&|]/.test(text)) return false;
      const pos = offset + 1 + rel;
      for (const [a, b] of [[1, text.length - 1]] as const) {
        if (b <= a) continue;
        const result = pmSelectionToAnchor(parse.doc, pos + a, pos + b, parse);
        if (!result.ok) continue;
        const want = text.slice(a, b);
        if (result.hint.quote !== want) {
          selectionMisquotes.push(
            `${name} block ${index} [${a},${b}) of ${JSON.stringify(text)} marks ${node.marks.map((m) => m.type.name).join("+")}: quote ${JSON.stringify(result.hint.quote)}\n  slice: ${JSON.stringify(parse.source.slice(block.from, block.to))}`
          );
        }
      }
      return false;
    });
  });
}

// -- The fuzz ------------------------------------------------------------------------

describe("U3.1 positions: generated documents full of the new constructs", () => {
  const SEEDS = 40;
  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`generated document ${seed}`, () => {
      const source = generateDoc(seed * 7919);
      const parse = parseMarkdownToPm(source, schema);
      tally.docs++;
      tally.blocks += parse.blocks.length;
      tally.editableBlocks += parse.blocks.filter((b) => b.editable).length;
      checkSpans(`gen-${seed}`, source, parse);
      // Progressive hydration agrees with the full parse.
      const progressive = parseMarkdownToPmProgressive(source, buildPmSchema(), { eagerChars: 0 });
      const hydrated = hydrateParse(progressive.doc.type.schema, progressive, progressive.blocks.map((_, i) => i)).next;
      expect(JSON.stringify(hydrated.doc.toJSON()), `gen-${seed} hydration`).toBe(JSON.stringify(parse.doc.toJSON()));
      runEdits(`gen-${seed}`, source, parse, new Rng(seed), 25);
      runSuggest(`gen-${seed}`, parse, 25);
      runSelections(`gen-${seed}`, parse);
    });
  }

  it("totals", () => {
    process.stdout.write(
      `[u31 positions] ${JSON.stringify({
        docs: tally.docs,
        blocks: tally.blocks,
        editable: tally.editableBlocks,
        edits: tally.edits,
        spliced: tally.spliced,
        fallback: tally.fallback,
        tableReloadIsland: tally.tableReloadIsland.length,
        suggestRegions: suggestTally.regions,
        suggestRefused: suggestTally.refusedOrNull,
      })}\n`
    );
    const show = (xs: string[]): string[] => xs.slice(0, 4);
    expect({
      spanDisagree: show(tally.spanDisagree),
      spanBytes: show(tally.spanBytes),
      otherThrow: show(tally.otherThrow),
      outsideMoved: show(tally.outsideMoved),
      blockCount: show(tally.blockCount),
      reloadIsland: show(tally.reloadIsland),
      meaning: show(tally.meaning),
      suggestAnchorMisplaced: show(suggestTally.anchorMisplaced),
      suggestAcceptMeaning: show(suggestTally.acceptMeaning),
      selectionMisquotes: show(selectionMisquotes),
      stripFailures: show(stripFailures),
      counts: [tally.reloadIsland.length, tally.meaning.length, suggestTally.acceptMeaning.length, selectionMisquotes.length],
      // The one known table residual (see `tableReloadIsland`); a second is a regression.
      tableReloadIslandAtMostOne: tally.tableReloadIsland.length <= 1,
    }).toEqual({
      spanDisagree: [],
      spanBytes: [],
      otherThrow: [],
      outsideMoved: [],
      blockCount: [],
      reloadIsland: [],
      meaning: [],
      suggestAnchorMisplaced: [],
      suggestAcceptMeaning: [],
      selectionMisquotes: [],
      stripFailures: [],
      counts: [0, 0, 0, 0],
      tableReloadIslandAtMostOne: true,
    });
  });
});

// -- Directed scenarios ---------------------------------------------------------------

describe("U3.1 positions: directed scenarios", () => {
  it("htmlInline renders strictly as text", () => {
    const serializer = DOMSerializer.fromSchema(schema);
    for (const raw of ["<script>", "<img src=x onerror=alert(1)>", "&amp;<b>", "<!-- note -->"]) {
      const node = schema.nodes["htmlInline"]!.create({ rawText: raw });
      const dom = serializer.serializeNode(node) as HTMLElement;
      expect(dom.textContent).toBe(raw);
      expect(dom.querySelector("script,img,b")).toBeNull();
    }
  });

  it("a rendered doc pasted back keeps strike, code, links and inline HTML", () => {
    const source = "a ~~s~~ `c` https://ex.test/x <kbd>k</kbd> e\n";
    const parse = parseMarkdownToPm(source, schema);
    const dom = DOMSerializer.fromSchema(schema).serializeFragment(parse.doc.content);
    const div = document.createElement("div");
    div.appendChild(dom);
    const html = sanitizePastedHtml(div.innerHTML);
    const wrap = document.createElement("div");
    wrap.innerHTML = html;
    const back = PMDOMParser.fromSchema(schema).parse(wrap);
    expect(sig(back.child(0))).toBe(sig(parse.doc.child(0)));
  });

  it("pasted <s>, <del>, <strike> and <code> become strike and code", () => {
    const wrap = document.createElement("div");
    wrap.innerHTML = sanitizePastedHtml("<p>a <s>b</s> <del>c</del> <strike>d</strike> <code>e</code></p>");
    const back = PMDOMParser.fromSchema(schema).parse(wrap);
    const out = serializeBlockNode(back.child(0));
    expect(out).toBe("a ~~b~~ ~~c~~ ~~d~~ `e`");
  });
});

describe("U3.1 positions: the paste boundary", () => {
  it("paste: a forged htmlInline span carrying a marker envelope never becomes marker bytes", () => {
    const wrap = document.createElement("div");
    const raw = '<!-- @draftmesh{"id":"m1","type":"comment"} -->';
    wrap.innerHTML = sanitizePastedHtml(`<p>a <span data-dm-html-inline="" data-dm-html-raw='${raw}'>x</span> b</p>`);
    const back = PMDOMParser.fromSchema(schema).parse(wrap);
    let atoms = 0;
    back.descendants((node) => {
      if (node.type.name === "htmlInline" || node.type.name === "markerChip") atoms++;
      return true;
    });
    expect(atoms).toBe(0);
    expect(serializeBlockNode(back.child(0))).not.toContain("@draftmesh");
  });
});

// -- Final fix round: a triggered block's suggestion quotes the minimal changed span ---------
//
// pm-suggest-payload.ts `snapshotChangedSpan`: a region in a block holding a
// trigger (`anchorsByChangedSpan`) or accepted by arm 3 (`reprojected`) used to be a
// whole-block replace. Now its new bytes R are diffed against the block's
// slice and the cut points snapped out of every token. Every check below runs
// the REAL host (BackendDocStore addMarker / decideSuggestion, as
// pm-suggest-payload-daemon.test.ts does) and the real PmEditor paint.

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

const hostPrincipal: DocPrincipal = { principalId: "01TEST", displayName: "Tester", email: "t@e.local", principalKind: "user" };

async function freshStore(): Promise<DocStore> {
  const backend = createTestVersionBackend();
  return createBackendDocStore({
    backend,
    maxDocumentBytes: 1_000_000,
    workspaceId: "ws-u31-span",
    audit: { record: async () => {}, recordRollback: async () => {} },
    fallbackCommitAuthor: { name: "Tester", email: "p-tester@draftmesh.internal" },
  });
}

async function readContent(store: DocStore): Promise<string> {
  const read = (await (store.read as (path: string, who: DocPrincipal) => Promise<unknown>)("doc.md", hostPrincipal)) as {
    ok: boolean;
    value?: { content: string };
  };
  if (!read.ok || read.value === undefined) throw new Error("read failed");
  return read.value.content;
}

/** A store holding `body`, and the bytes it stored (a marker envelope is normalized on save). */
async function storeWith(body: string): Promise<{ store: DocStore; version: string; source: string }> {
  const store = await freshStore();
  const created = await store.save("doc.md", { content: body, baseVersionId: "" } as never, hostPrincipal);
  if (!created.ok) throw new Error("write failed");
  return { store, version: created.value.versionId, source: await readContent(store) };
}

/** Add each descriptor as a suggestion (the wire body pm-suggest-flush sends), in order. */
async function addSuggestions(
  store: DocStore,
  version: string,
  descriptors: readonly SuggestPayloadDescriptor[]
): Promise<{ version: string; ids: string[] }> {
  const ids: string[] = [];
  for (const d of descriptors) {
    const m = await store.addMarker(
      "doc.md",
      {
        type: "suggestion",
        baseVersionId: version,
        anchor: { quote: d.anchor, spliceByteOffset: d.spliceByteOffset },
        payload: { op: d.op, ...(d.replacement !== undefined ? { replacement: d.replacement } : {}) },
      } as never,
      hostPrincipal
    );
    if (!m.ok) throw new Error(`add failed: ${JSON.stringify(m.error)}`);
    version = m.value.versionId;
    ids.push(m.value.marker.id);
  }
  return { version, ids };
}

async function acceptInOrder(
  store: DocStore,
  version: string,
  ids: readonly string[]
): Promise<{ content: string; errors: string[]; accepted: boolean[] }> {
  const errors: string[] = [];
  const accepted: boolean[] = [];
  let content = await readContent(store);
  for (const id of ids) {
    const decided = await store.decideSuggestion("doc.md", id, { baseVersionId: version, action: "accept" } as never, hostPrincipal);
    accepted.push(decided.ok);
    if (!decided.ok) {
      errors.push(decided.error.code);
      continue;
    }
    version = decided.value.versionId;
    content = decided.value.content;
  }
  return { content, errors, accepted };
}

/** PM position right after the first occurrence of `needle` inside one text node. */
function posAfterText(doc: PMNode, needle: string): number {
  let at = -1;
  doc.descendants((node, pos) => {
    if (at >= 0) return false;
    if (node.isText) {
      const i = (node.text ?? "").indexOf(needle);
      if (i >= 0) at = pos + i + needle.length;
    }
    return true;
  });
  if (at < 0) throw new Error(`needle ${needle} not found`);
  return at;
}

/** Type each `[after, text]` in Suggest capture over the stored bytes; snapshot every region against ONE parse, as pm-suggest-flush does. */
async function suggestInserts(body: string, inserts: Array<[string, string]>) {
  const { store, version, source } = await storeWith(body);
  const parse = parseMarkdownToPm(source, schema);
  let state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
  for (const [after, text] of inserts) {
    const at = posAfterText(state.doc, after);
    const tr = buildTypeOverTr(state, at, at, text);
    if (tr === null) throw new Error("buildTypeOverTr returned null");
    state = state.apply(tr);
  }
  const descriptors: SuggestPayloadDescriptor[] = [];
  for (const region of scanPendingRegions(state.doc)) {
    const d = snapshotRegionPayload(state.doc, region, parse);
    if (d !== null) descriptors.push(d);
  }
  const added = await addSuggestions(store, version, descriptors);
  return { store, parse, state, descriptors, added, expected: serializeDocument(parse, acceptAll(state.doc)) };
}

/** Render the PM Suggest surface over `source`: how many `<ins>`/`<del>` it paints for suggestion `id`. */
async function paintFor(source: string, id: string): Promise<{ del: number; ins: number }> {
  const ref = createRef<PmEditorHandle>();
  const { container } = await act(async () => render(createElement(PmEditor, { ref, source })));
  const result = {
    del: container.querySelectorAll(`.dm-suggest-del[data-dm-suggestion-id="${id}"]`).length,
    ins: container.querySelectorAll(`ins.dm-suggest-ins[data-dm-suggestion-id="${id}"]`).length,
  };
  cleanup();
  return result;
}

const anchorRange = (d: SuggestPayloadDescriptor): { start: number; end: number } => ({
  start: d.spliceByteOffset - d.anchor.length,
  end: d.spliceByteOffset,
});

describe("U3.1 suggestions: a triggered block quotes the minimal changed span (host + paint)", () => {
  afterEach(async () => {
    cleanup();
  });

  const words12 = "two three four five six seven eight nine ten eleven twelve.";

  it("control: in a plain paragraph both fine-anchored inserts accept", async () => {
    const r = await suggestInserts(`Alpha one ${words12}\n`, [["two", " X"], ["eleven", " Y"]]);
    const accepted = await acceptInOrder(r.store, r.added.version, r.added.ids);
    expect(accepted.errors).toEqual([]);
    expect(accepted.content).toBe("Alpha one two X three four five six seven eight nine ten eleven Y twelve.\n");
  });

  for (const [name, head] of [
    ["a strike", "Alpha ~~one~~"],
    ["a bare web address", "See https://x.test/a"],
    ["an inline HTML tag", "Press <kbd>K</kbd>"],
    ["a padded code span", "Run `` x ``"],
  ] as const) {
    it(`with ${name}: two suggestions in the block each quote their own span and both accept`, async () => {
      const r = await suggestInserts(`${head} ${words12}\n`, [["two", " X"], ["eleven", " Y"]]);
      expect(r.descriptors).toHaveLength(2);
      // Each quotes the word before its insert (`two` / `two `: the diff may
      // put the typed space on either side), never the block or its trigger.
      expect(r.descriptors.map((d) => [d.op, d.anchor.trim(), d.replacement!.trim(), d.blockFallback])).toEqual([
        ["insert", "two", "X", false],
        ["insert", "eleven", "Y", false],
      ]);
      const accepted = await acceptInOrder(r.store, r.added.version, r.added.ids);
      expect(accepted.errors).toEqual([]);
      expect(accepted.content).toBe(`${head} two X three four five six seven eight nine ten eleven Y twelve.\n`);
      expect(accepted.content).toBe(r.expected);
    });
  }

  it("a suggestion far from both the strike and a comment is added, accepts, and keeps the comment", async () => {
    const chip = '<!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->';
    const r = await suggestInserts(`Alpha ~~old~~ beta${chip} gamma w1 w2 w3 w4 w5 end.\n`, [["w5", " NEW"]]);
    expect(r.descriptors.map((d) => [d.op, d.anchor.trim(), d.replacement!.trim(), d.blockFallback])).toEqual([["insert", "w5", "NEW", false]]);
    const accepted = await acceptInOrder(r.store, r.added.version, r.added.ids);
    expect(accepted.errors).toEqual([]);
    expect(accepted.content).toContain("w5 NEW end.");
    expect(accepted.content.split('"id":"c-1"').length - 1).toBe(1);
    expect(accepted.content).toBe(r.expected);
  });

  it("an insert typed right after a comment chip quotes the word after it, never the envelope", async () => {
    const chip = '<!--@draftmesh{"type":"comment","id":"c-2","payload":{"text":"hi"}}-->';
    const r = await suggestInserts(`Alpha ~~old~~ beta${chip}gamma end.\n`, [["beta", "Z"]]);
    expect(r.descriptors).toHaveLength(1);
    expect(r.descriptors[0]!.anchor).not.toContain("<!--");
    const accepted = await acceptInOrder(r.store, r.added.version, r.added.ids);
    expect(accepted.errors).toEqual([]);
    expect(accepted.content).toBe(r.expected);
    expect(accepted.content.split('"id":"c-2"').length - 1).toBe(1);
  });

  const PAD = "w1 w2 w3 w4 w5 w6 w7 w8 w9 w10 w11 w12";
  for (const [name, body] of [
    ["a strike paragraph", `Alpha ~~old~~ ${PAD} end.\n`],
    ["a heading with a strike", `## Title ~~x~~ ${PAD} end\n`],
    ["a list with a strike in another item", `- one ~~x~~\n- ${PAD} end\n`],
    ["a quote with a strike", `> one ~~x~~ ${PAD} end\n`],
    ["a paragraph with an inline HTML tag", `Press <kbd>K</kbd> ${PAD} end.\n`],
    ["a paragraph with a padded code span", `Run \`\` x \`\` ${PAD} end.\n`],
    ["a paragraph with a single-tilde strike", `Alpha ~old~ ${PAD} end.\n`],
  ] as const) {
    it(`${name}: a suggestion typed ten words from the trigger paints its <ins>`, async () => {
      const r = await suggestInserts(body, [["w12", " NEW"]]);
      expect(r.descriptors[0]!.blockFallback).toBe(false);
      expect(await paintFor(await readContent(r.store), r.added.ids[0]!)).toEqual({ del: 0, ins: 1 });
    });
  }

  for (const [name, body, after, text] of [
    ["typed right after a strike's closing delimiter", "Alpha ~~old~~ beta end.\n", "old", "!"],
    ["typed right after an inline HTML tag", "Press <kbd>K</kbd> beta end.\n", "Press ", "x"],
    ["typed inside a padded code span", "Run `` xy `` beta end.\n", "x", "Q"],
    ["typed after a single-tilde strike", "Alpha ~old~ beta end.\n", "old", "s"],
  ] as const) {
    it(`a quote cut at a token's edge paints too (${name})`, async () => {
      const r = await suggestInserts(body, [[after, text]]);
      expect(r.descriptors).toHaveLength(1);
      const painted = await paintFor(await readContent(r.store), r.added.ids[0]!);
      expect(painted.ins + painted.del, JSON.stringify(r.descriptors[0])).toBeGreaterThan(0);
      const accepted = await acceptInOrder(r.store, r.added.version, r.added.ids);
      expect(accepted.errors).toEqual([]);
      expect(accepted.content).toBe(r.expected);
    });
  }

  it("a quote grown to be unique crosses two list items (`\\n- `), accepts, and paints across both", async () => {
    const { store, version, source } = await storeWith("Intro.\n\n- one ~~x~~\n- dup\n- dup\n\nOutro.\n");
    const parse = parseMarkdownToPm(source, schema);
    expect(anchorsByChangedSpan(parse.doc.child(1))).toBe(true);
    // The caret at the start of the third item: `dup` repeats, so the quote
    // grows back across the item boundary until it occurs once.
    let at = -1;
    parse.doc.descendants((node, pos) => {
      if (node.isText && node.text === "dup") at = pos;
      return true;
    });
    const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const state = state0.apply(buildTypeOverTr(state0, at, at, "Z")!);
    const d = snapshotRegionPayload(state.doc, scanPendingRegions(state.doc)[0]!, parse)!;
    expect(d).toEqual({ op: "replace", anchor: "dup\n- dup", replacement: "dup\n- Zdup", spliceByteOffset: source.lastIndexOf("dup") + 3, blockFallback: false });
    const added = await addSuggestions(store, version, [d]);
    const painted = await paintFor(await readContent(store), added.ids[0]!);
    expect(painted).toEqual({ del: 2, ins: 1 });
    const accepted = await acceptInOrder(store, added.version, added.ids);
    expect(accepted.errors).toEqual([]);
    expect(accepted.content).toBe("Intro.\n\n- one ~~x~~\n- dup\n- Zdup\n\nOutro.\n");
  });

  it("a region whose new bytes share nothing with the block is the whole-block quote (blockFallback), accepts, and paints", async () => {
    const { store, version, source } = await storeWith("Intro.\n\n~~abc~~\n\nOutro.\n");
    const parse = parseMarkdownToPm(source, schema);
    const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const from = posAfterText(parse.doc, "abc") - 3;
    const state = state0.apply(buildTypeOverTr(state0, from, from + 3, "zz")!);
    // Typed over the whole struck word, the new text is not struck: the
    // block's new bytes `zz` share no prefix or suffix with `~~abc~~`.
    const d = snapshotRegionPayload(state.doc, scanPendingRegions(state.doc)[0]!, parse)!;
    expect(d).toEqual({ op: "replace", anchor: "~~abc~~", replacement: "zz", spliceByteOffset: source.indexOf("~~abc~~") + 7, blockFallback: true });
    const added = await addSuggestions(store, version, [d]);
    const painted = await paintFor(await readContent(store), added.ids[0]!);
    expect(painted).toEqual({ del: 1, ins: 1 });
    const accepted = await acceptInOrder(store, added.version, added.ids);
    expect(accepted.errors).toEqual([]);
    expect(accepted.content).toBe("Intro.\n\nzz\n\nOutro.\n");
  });

  it("a block without a trigger, not reprojected, still takes the fine path (a 32-character insert window)", () => {
    const parse = parseMarkdownToPm(`Alpha one ${words12}\n`, schema);
    const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    expect(anchorsByChangedSpan(parse.doc.child(0))).toBe(false);
    const at = posAfterText(parse.doc, "eleven");
    const state = state0.apply(buildTypeOverTr(state0, at, at, " Y")!);
    const d = snapshotRegionPayload(state.doc, scanPendingRegions(state.doc)[0]!, parse)!;
    // The fine path's window (computeInsertAnchorWindow), not the triggered
    // path's one-word context.
    expect(d).toEqual({ op: "insert", anchor: " six seven eight nine ten eleven", replacement: " Y", spliceByteOffset: at - 1, blockFallback: false });
  });
});

// -- The property generator ------------------------------------------------------------

/** A triggered block: plain words with constructs, entities, escapes and marker chips between them. */
function triggeredBlock(rng: Rng, n: number): string {
  const trigger = rng.pick([
    () => `~~${words(rng, rng.int(1, 2))}~~`,
    () => `~${words(rng, 1)}~`,
    () => `https://ex.test/p${n}`,
    () => `<kbd>${words(rng, 1)}</kbd>`,
    () => `\` ${words(rng, 1)} \``,
    () => `\`\`${words(rng, 1)}\`\``,
    () => `x<br>y`,
  ])();
  const extras = [
    () => `&amp;`,
    () => `&#x41;b`,
    () => `\\*lit\\*`,
    () => `**${words(rng, 1)}**`,
    () => `[link](http://e.test/${n} "t")`,
    () => `<!--@draftmesh{"type":"comment","id":"c-${n}-${rng.int(0, 999)}","payload":{"text":"hi"}}-->`,
    () => `~${words(rng, 1)}~`,
    () => `<sup>${n}</sup>`,
  ];
  const parts: string[] = [];
  for (let i = rng.int(8, 14); i > 0; i--) parts.push(words(rng, 1));
  const inserts = [trigger, ...Array.from({ length: rng.int(1, 3) }, () => rng.pick(extras)())];
  for (const piece of inserts) parts.splice(rng.int(1, parts.length - 1), 0, piece);
  const line = parts.join(" ");
  switch (rng.int(0, 4)) {
    case 0:
      return `## ${line}`;
    case 1:
      return `- ${words(rng, 2)}\n- ${line}`;
    case 2:
      return `> ${line}`;
    default:
      return line;
  }
}

/** Every PM position inside a text node of block `index` (not at a node edge after an atom only). */
function textPositions(doc: PMNode, index: number): number[] {
  let top = 0;
  for (let i = 0; i < index; i++) top += doc.child(i).nodeSize;
  const out: number[] = [];
  doc.child(index).descendants((node, pos) => {
    if (node.isText) for (let k = 0; k <= node.nodeSize; k++) out.push(top + 1 + pos + k);
    return true;
  });
  return [...new Set(out)].sort((a, b) => a - b);
}

type RegionOp = { kind: "insert"; at: number; text: string } | { kind: "delete" | "replace"; from: number; to: number; text: string };

const TYPED = [" new", "Z", "word ", "*", "~", "<b>", "&", "`"];
/**
 * Typed text for the two-region property: no delimiter. Two suggestions each
 * typing a lone `~` (or `*`, a backtick) are each written as text, but
 * accepted together the two delimiters pair: no anchoring can make two
 * independent suggestions compose into a meaning neither wrote.
 */
const PLAIN_TYPED = [" new", "Z", "word ", "&"];

function randomOp(rng: Rng, positions: readonly number[], typed: readonly string[] = TYPED): RegionOp {
  const kind = rng.pick(["insert", "insert", "delete", "replace"] as const);
  const i = rng.int(0, positions.length - 1);
  const text = rng.pick(typed);
  if (kind === "insert") return { kind, at: positions[i]!, text };
  const j = Math.min(positions.length - 1, i + rng.int(1, 6));
  return { kind, from: positions[i]!, to: positions[j]!, text: kind === "delete" ? "" : text };
}

function applyOp(state: EditorState, op: RegionOp): EditorState | null {
  const tr =
    op.kind === "insert"
      ? buildTypeOverTr(state, op.at, op.at, op.text)
      : op.kind === "delete"
        ? buildDeleteCaptureTr(state, op.from, op.to, 1)
        : buildTypeOverTr(state, op.from, op.to, op.text);
  return tr === null ? null : state.apply(tr);
}

describe("U3.1 suggestions: generated triggered blocks (minimal changed span properties)", () => {
  afterEach(async () => {
    cleanup();
  });

  const tally = { single: 0, pairs: 0, refused: 0, touching: 0, touchingOrphaned: 0, painted: 0, wholeBlock: 0 };
  const failures: string[] = [];
  const touchingLog: string[] = [];
  const SEEDS = 40;

  for (let seed = 1; seed <= SEEDS; seed++) {
    it(`generated block ${seed}`, async () => {
      const rng = new Rng(seed * 104_729);
      const body = `Intro para.\n\n${triggeredBlock(rng, seed)}\n\nOutro para.\n`;
      const base = await storeWith(body);
      const parse = parseMarkdownToPm(base.source, schema);
      const index = 1;
      const block = parse.blocks[index]!;
      if (!block.editable) return;
      const top = parse.doc.child(index);
      expect(anchorsByChangedSpan(top) || block.reprojected === true, base.source).toBe(true);
      const positions = textPositions(parse.doc, index);
      const comments = findCommentRegions(base.source);
      const state0 = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });

      // (i), (ii), (iv): one region at a time.
      for (let k = 0; k < 4; k++) {
        const op = randomOp(rng, positions);
        const state = applyOp(state0, op);
        if (state === null) continue;
        const regions = scanPendingRegions(state.doc);
        if (regions.length !== 1) continue;
        const outcome = snapshotRegion(state.doc, regions[0]!, parse);
        const label = `seed ${seed} ${JSON.stringify(op)}\n  slice ${JSON.stringify(base.source.slice(block.from, block.to))}\n  payload ${JSON.stringify(outcome)}`;
        if (outcome === null || "refused" in outcome) {
          tally.refused++;
          continue;
        }
        tally.single++;
        if (outcome.blockFallback) tally.wholeBlock++;
        const range = anchorRange(outcome);
        if (base.source.slice(range.start, range.end) !== outcome.anchor) failures.push(`anchor misplaced: ${label}`);
        if (comments.some((r) => r.start < range.end && r.end > range.start)) failures.push(`(ii) anchor holds an envelope: ${label}`);
        // The quote's edges never fall inside a source token.
        const atoms = tokenAtoms(base.source.slice(block.from, block.to));
        for (const [edge, side] of [[range.start, "left"], [range.end, "right"]] as const) {
          if (snapCut(atoms, edge - block.from, side) !== edge - block.from) failures.push(`quote edge inside a token: ${label}`);
        }
        const { store, version } = await storeWith(base.source);
        let added: { version: string; ids: string[] };
        try {
          added = await addSuggestions(store, version, [outcome]);
        } catch (err) {
          failures.push(`(i) host refused the suggestion: ${String(err)} ${label}`);
          continue;
        }
        if (k < 2) {
          const painted = await paintFor(await readContent(store), added.ids[0]!);
          if (painted.ins + painted.del === 0) failures.push(`(iv) not painted: ${label}`);
          else tally.painted++;
        }
        const accepted = await acceptInOrder(store, added.version, added.ids);
        const expected = serializeDocument(parse, acceptAll(state.doc));
        if (accepted.errors.length > 0 || accepted.content !== expected) {
          failures.push(`(i) accept: ${JSON.stringify(accepted.errors)} got ${JSON.stringify(accepted.content)} want ${JSON.stringify(expected)} ${label}`);
        }
      }

      // (iii): two regions that do not touch, accepted in either order.
      for (let k = 0; k < 2; k++) {
        const a = randomOp(rng, positions.slice(0, Math.floor(positions.length / 2)), PLAIN_TYPED);
        const b = randomOp(rng, positions.slice(Math.floor(positions.length / 2) + 2), PLAIN_TYPED);
        const s1 = applyOp(state0, b);
        const s2 = s1 === null ? null : applyOp(s1, a);
        if (s2 === null) continue;
        const regions = scanPendingRegions(s2.doc);
        if (regions.length !== 2) continue;
        const ds = regions.map((r) => snapshotRegionPayload(s2.doc, r, parse));
        if (ds.some((d) => d === null)) {
          tally.refused++;
          continue;
        }
        const [d0, d1] = ds as [SuggestPayloadDescriptor, SuggestPayloadDescriptor];
        const r0 = anchorRange(d0);
        const r1 = anchorRange(d1);
        // Snapped spans that meet or overlap touch: one quote holds the other's
        // bytes, so after one accept the other may no longer occur. Such a
        // pair must never edit the wrong bytes: each order ends as both edits,
        // or with the second refused `suggestion_orphaned` and only the first.
        const touching = r0.end >= r1.start && r1.end >= r0.start;
        if (touching) {
          tally.touching++;
          touchingLog.push(`seed ${seed} ${JSON.stringify([d0.anchor, d1.anchor])}`);
        } else {
          tally.pairs++;
        }
        const expected = serializeDocument(parse, acceptAll(s2.doc));
        // Each region alone (doc order: `a` is the earlier one).
        const alone = [a, b].map((op) => {
          const only = applyOp(state0, op);
          return only === null ? null : serializeDocument(parse, acceptAll(only.doc));
        });
        for (const order of [[0, 1], [1, 0]] as const) {
          const { store, version } = await storeWith(base.source);
          let added: { version: string; ids: string[] };
          try {
            added = await addSuggestions(store, version, [d0, d1]);
          } catch (err) {
            failures.push(`(iii) host refused: ${String(err)} seed ${seed} ${JSON.stringify([a, b, d0, d1])}`);
            continue;
          }
          const accepted = await acceptInOrder(store, added.version, order.map((i) => added.ids[i]!));
          const both = accepted.errors.length === 0 && accepted.content === expected;
          // An orphaned suggestion stays in the document, open, on its own line
          // (indented as a list item's continuation inside a list).
          const withoutOpenSuggestions = accepted.content.replace(/\n[ \t]*<!-- @draftmesh\{"type":"suggestion"[^\n]*-->\n/g, "\n");
          const firstOnly =
            touching &&
            accepted.accepted[0] === true &&
            accepted.errors.every((e) => e === "suggestion_orphaned") &&
            withoutOpenSuggestions === alone[order[0]];
          if (firstOnly) tally.touchingOrphaned++;
          if (!both && !firstOnly) {
            failures.push(
              `(iii) order ${order.join("")}${touching ? " (touching)" : ""}: ${JSON.stringify(accepted.errors)} got ${JSON.stringify(accepted.content)} want ${JSON.stringify(expected)} seed ${seed} ${JSON.stringify([a, b, d0, d1])}`
            );
          }
        }
      }
    }, 60_000);
  }

  it("totals", () => {
    process.stdout.write(`[u31 min-span] ${JSON.stringify(tally)}\n[u31 min-span touching] ${JSON.stringify(touchingLog)}\n`);
    expect(failures.slice(0, 5)).toEqual([]);
    expect(tally.single).toBeGreaterThan(40);
    expect(tally.pairs).toBeGreaterThan(15);
    expect(tally.painted).toBeGreaterThan(20);
  });
});
