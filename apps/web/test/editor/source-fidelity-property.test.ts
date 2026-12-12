// Issue #760 (spec specs/suggest-mode-source-fidelity-design.md §8): seeded
// property test over generated sources. No new dependency — a mulberry32 PRNG.
//
//   P1  every block is editable with serialize === slice (or, since #1455,
//       serialize bytes that re-project to the same node), or opaque with
//       rawText === slice; a no-op serializeDocument returns the source.
//   P2  random inserts into text (including right after a "\n" and after a hard
//       break) re-serialize to bytes that reparse as ONE block with the same
//       fingerprint (node types, characters with mark names, atom rawText).
//       Inserts into `code` text are excluded: that mismatch is pre-existing.
//       Spaces/tabs touching a line edge are compared loosely: mdast drops
//       them (a typed "a " at the end of a list item or heading line), which
//       is insignificant whitespace, not structure — the same class the spec
//       keeps as islands on load. An insert that leaves a pre-existing P3
//       class (below) gets P3's weaker check.
//   P3  the same holds for bold and italic `addMark` over random ranges — the
//       dirty-save proof for D6's mark grouping. Two PRE-EXISTING serializer
//       classes (reproduced identically with the pre-#760 serializer, so not
//       #760's to fix) only get the weaker one-block + markers check: two
//       bold/italic/link spans that partially overlap (the split leaves two
//       same-character delimiter runs touching, `***` then `**`), and a
//       bold/italic span whose edge is whitespace, an atom or a hard break.
//   P4  the marker-envelope multiset is unchanged by the no-op save and by
//       every P2/P3 edit.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import type { Nodes as MdastNodes, Root } from "mdast";
import { findCommentRegions } from "@draftmesh/contracts";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, reprojectBlock } from "../../src/editor/pm/md-to-pm";
import { equalIgnoring } from "../../src/editor/pm/pm-probe";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";

const schema = buildPmSchema();

let warnSpy: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  warnSpy.mockRestore();
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Rng {
  private readonly next: () => number;
  constructor(seed: number) {
    this.next = mulberry32(seed);
  }
  int(lo: number, hiInclusive: number): number {
    return lo + Math.floor(this.next() * (hiInclusive - lo + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)]!;
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
}

// ---------------------------------------------------------------------------
// Generator: words, "\n", ordinals, `#` forms, `~ = - * >`, mark spans,
// markers, both hard breaks, trailing spaces, leading spaces/tabs on
// continuation lines, and rule lines.
// ---------------------------------------------------------------------------
const WORDS = ["alpha", "beta", "gamma", "spec", "review", "memory", "owner", "draft_mesh", "x"];
const RULES = ["---", "***", "___", "* * *", "- - -", "-- -", "---  ", " ***", "  ---", "----------"];

function markerText(rng: Rng, id: number): string {
  const json = `{"type":"comment","id":"p-${id}","author":"maya","payload":{"text":"n${id}"}}`;
  return rng.chance(0.5) ? `<!-- @draftmesh${json} -->` : `<!--@draftmesh${json}-->`;
}

function inlineToken(rng: Rng, id: () => number): string {
  switch (rng.int(0, 24)) {
    case 0:
      return "**Label:**";
    case 1:
      return "[x_y](https://example.com/x_y)";
    case 2:
      return "*a **b** c*";
    case 3:
      return "**a *b* c**";
    case 4:
      return "`co_de`";
    case 5:
      return markerText(rng, id());
    case 6:
      return "*emph*";
    case 7:
      return "**strong**";
    case 8:
      return "[t](http://u)";
    case 9:
      return "#707";
    case 10:
      return "2026.";
    default:
      return rng.pick(WORDS);
  }
}

function continuationLead(rng: Rng): string {
  switch (rng.int(0, 16)) {
    case 0:
      return `${rng.pick(["1", "01", "0", "5", "10", "2026", "7"])}${rng.pick([".", ")"])} `;
    case 1:
      return rng.pick(["#707 ", "#x ", "# ", "## ", "#"]);
    case 2:
      return rng.pick(["~5 ", "=5 ", "- ", "+ ", "* ", "> "]);
    case 3:
      return rng.pick(["  ", "\t", " "]);
    default:
      return "";
  }
}

function paragraph(rng: Rng, id: () => number): string {
  const lines = rng.int(1, 4);
  let out = rng.chance(0.1) ? rng.pick(["#330 ", "#x ", "5. "]) : "";
  for (let i = 0; i < lines; i++) {
    if (i > 0) out += rng.pick(["\n", "\n", "\n", "  \n", "\\\n", " \n"]) + continuationLead(rng);
    const n = rng.int(1, 4);
    const segs: string[] = [];
    for (let k = 0; k < n; k++) segs.push(inlineToken(rng, id));
    out += segs.join(" ");
  }
  if (rng.chance(0.1)) out += rng.pick(["  ", "\t", " "]);
  return out;
}

function block(rng: Rng, id: () => number): string {
  switch (rng.int(0, 15)) {
    case 0:
    case 1:
      return rng.pick(RULES);
    case 2:
      return `${rng.pick(["#", "##"])} ${paragraph(rng, id).split("\n")[0]}`;
    case 3:
      return rng.pick(["- a\n  5. b", "1. a\n2. b", "- a\n- b #9"]);
    case 4:
      return rng.pick(["> a\n> #9 b", "> quoted *a **b** c*", "> ---"]);
    case 5:
      return markerText(rng, id());
    case 6:
      return rng.pick(["para\n***", "Sub\n---", "para\n---"]);
    default:
      return paragraph(rng, id);
  }
}

function generate(seed: number): string {
  const rng = new Rng(seed);
  let next = seed * 1000;
  const id = () => ++next;
  const count = rng.int(1, 7);
  let doc = "";
  for (let i = 0; i < count; i++) {
    if (i > 0) doc += rng.pick(["\n\n", "\n\n", "\n"]);
    doc += block(rng, id);
  }
  if (rng.chance(0.7)) doc += "\n";
  if (rng.chance(0.1)) doc = doc.replace(/\n/g, "\r\n");
  return doc;
}

// ---------------------------------------------------------------------------
// Fingerprints and helpers.
// ---------------------------------------------------------------------------
function markers(s: string): string[] {
  const out: string[] = [];
  for (const region of findCommentRegions(s)) {
    const inner = s.slice(region.start + 4, region.end - 3).trim();
    if (inner.startsWith("@draftmesh{")) out.push(s.slice(region.start, region.end));
  }
  return out.sort();
}

function markKey(names: string[]): string {
  return names.length === 0 ? "" : `|${[...names].sort().join(",")}`;
}

function pmMarkName(m: Mark): string {
  return m.type.name === "link" ? `link(${String(m.attrs.href)})` : m.type.name;
}

function fingerprintPm(node: PMNode): string[] {
  const out: string[] = [];
  const walk = (n: PMNode): void => {
    if (n.isText) {
      const key = markKey(n.marks.map(pmMarkName));
      for (const ch of n.text ?? "") out.push(`c:${ch}${key}`);
      return;
    }
    if (n.type.name === "hardBreak") {
      out.push("br");
      return;
    }
    if (n.isAtom && typeof n.attrs.rawText === "string") {
      out.push(`a:${n.attrs.rawText as string}`);
      return;
    }
    out.push(`<${n.type.name === "heading" ? `heading${String(n.attrs.level)}` : n.type.name}`);
    n.forEach(walk);
    out.push(">");
  };
  walk(node);
  return out;
}

function fingerprintMdast(root: Root, src: string): string[] {
  const out: string[] = [];
  const walk = (n: MdastNodes, marks: string[]): void => {
    switch (n.type) {
      case "text":
        for (const ch of n.value) out.push(`c:${ch}${markKey(marks)}`);
        return;
      case "inlineCode":
        for (const ch of n.value) out.push(`c:${ch}${markKey([...marks, "code"])}`);
        return;
      case "strong":
        n.children.forEach((c) => walk(c, [...marks, "bold"]));
        return;
      case "emphasis":
        n.children.forEach((c) => walk(c, [...marks, "italic"]));
        return;
      case "link":
        n.children.forEach((c) => walk(c, [...marks, `link(${n.url})`]));
        return;
      case "break":
        out.push("br");
        return;
      case "html":
        out.push(`a:${n.value}`);
        return;
      case "thematicBreak": {
        const from = n.position?.start.offset;
        const to = n.position?.end.offset;
        out.push(from === undefined || to === undefined ? "?rule" : `a:${src.slice(from, to)}`);
        return;
      }
      case "paragraph":
      case "blockquote":
      case "listItem":
      case "heading":
      case "list": {
        const name =
          n.type === "heading"
            ? `heading${n.depth}`
            : n.type === "list"
              ? n.ordered
                ? "orderedList"
                : "bulletList"
              : n.type;
        out.push(`<${name}`);
        n.children.forEach((c) => walk(c as MdastNodes, marks));
        out.push(">");
        return;
      }
      case "code":
        // #1458: a top-level code block is a codeBlock textblock whose text
        // is the code (line endings as the editor holds them).
        out.push("<codeBlock");
        for (const ch of n.value.replace(/\r\n/g, "\n")) out.push(`c:${ch}`);
        out.push(">");
        return;
      default:
        out.push(`?${n.type}`);
    }
  };
  root.children.forEach((c) => walk(c, []));
  return out;
}

const LINE_EDGE = (t: string | undefined): boolean =>
  t === undefined || t === "br" || t.startsWith("<") || t === ">" || /^c:[\r\n]/.test(t);
const IS_BLANK = (t: string | undefined): boolean => t !== undefined && /^c:[ \t]/.test(t);

/** Drop spaces/tabs that touch a line edge (start, end, "\n", a break, a block boundary). */
function looseWhitespace(fp: string[]): string[] {
  let cur = fp;
  for (;;) {
    const next = cur.filter((t, k) => !(IS_BLANK(t) && (LINE_EDGE(cur[k - 1]) || LINE_EDGE(cur[k + 1]))));
    if (next.length === cur.length) return next;
    cur = next;
  }
}

/** The node's bytes reparse as one block with the node's own fingerprint. Returns a failure string or null. */
function sameStructure(edited: PMNode, mode: "strict" | "loose-whitespace" | "one-block" = "strict"): string | null {
  let out: string;
  try {
    out = serializeBlockNode(edited);
  } catch (e) {
    return `serialize threw ${String(e)}`;
  }
  const root = parseBlockMdast(out);
  if (root.children.length !== 1) return `reparse has ${root.children.length} blocks: ${JSON.stringify(out)}`;
  if (mode === "one-block") return null;
  const norm = mode === "loose-whitespace" ? looseWhitespace : (fp: string[]) => fp;
  if (norm(fingerprintPm(edited)).join("\u0001") !== norm(fingerprintMdast(root, out)).join("\u0001")) {
    return `reparse fingerprint differs: ${JSON.stringify(out)}`;
  }
  return null;
}

function posOfChild(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

interface TextRun {
  pos: number;
  text: string;
  afterHardBreak: boolean;
}

function textRuns(doc: PMNode, index: number): TextRun[] {
  const start = posOfChild(doc, index);
  const runs: TextRun[] = [];
  doc.nodesBetween(start, start + doc.child(index).nodeSize, (node, pos, parent, childIndex) => {
    if (!node.isText) return true;
    if (node.marks.some((m) => m.type.name === "code")) return false;
    const afterHardBreak = parent !== null && childIndex > 0 && parent.child(childIndex - 1).type.name === "hardBreak";
    runs.push({ pos, text: node.text ?? "", afterHardBreak });
    return false;
  });
  return runs;
}

function textblockRanges(doc: PMNode, index: number): Array<{ from: number; to: number }> {
  const start = posOfChild(doc, index);
  const out: Array<{ from: number; to: number }> = [];
  doc.nodesBetween(start, start + doc.child(index).nodeSize, (node, pos) => {
    if (node.isTextblock) {
      if (node.content.size > 1) out.push({ from: pos + 1, to: pos + 1 + node.content.size });
      return false;
    }
    return true;
  });
  return out;
}

const ATTENTION = new Set(["bold", "italic", "link"]);

/**
 * The pre-existing P3 classes (see the header): "crossing" when two
 * bold/italic/link spans partially overlap in a textblock, "edge" when a
 * bold/italic span starts or ends on whitespace or a non-text leaf, "break"
 * when it contains a hard break. null otherwise.
 */
function preexistingMarkClass(block: PMNode): "crossing" | "edge" | "break" | null {
  let found: "crossing" | "edge" | "break" | null = null;
  const visit = (tb: PMNode): boolean => {
    if (found !== null) return false;
    if (!tb.isTextblock) return true;
    const kids: PMNode[] = [];
    tb.forEach((c) => kids.push(c));
    const runs: Array<{ mark: Mark; start: number; end: number }> = [];
    kids.forEach((kid, idx) => {
      for (const m of kid.marks) {
        if (!ATTENTION.has(m.type.name)) continue;
        const open = runs.find((r) => r.end === idx && r.mark.eq(m));
        if (open) open.end = idx + 1;
        else runs.push({ mark: m, start: idx, end: idx + 1 });
      }
    });
    for (const a of runs) {
      for (const b of runs) if (a.start < b.start && b.start < a.end && a.end < b.end) found = "crossing";
    }
    if (found !== null) return false;
    for (const r of runs) {
      if (r.mark.type.name === "link") continue;
      const first = kids[r.start]!;
      const last = kids[r.end - 1]!;
      if (!first.isText || !last.isText || /^\s/.test(first.text ?? "") || /\s$/.test(last.text ?? "")) {
        found = "edge";
        return false;
      }
      for (let q = r.start; q < r.end; q++) {
        if (kids[q]!.type.name === "hardBreak") {
          found = "break";
          return false;
        }
      }
    }
    return false;
  };
  if (block.isTextblock) visit(block);
  else block.descendants(visit);
  return found;
}

const INSERTS = ["5. ", "2) ", "1. ", "01. ", "# ", "#707 ", "#x", "#", "~5 ", "- ", "> ", "_", "*", "q", " ", "x_y"];

const SEEDS = Array.from({ length: 400 }, (_, i) => i + 1);
const corpus = SEEDS.map((seed) => ({ seed, src: generate(seed) }));

describe("#760 source-fidelity property test (400 seeded sources)", () => {
  const tally = { inserts: 0, afterNewline: 0, afterHardBreak: 0, marks: 0, strictMarks: 0, editableParagraphs: 0, rules: 0 };

  it("the generator is deterministic and reaches the #760 constructs", () => {
    expect(generate(7)).toBe(generate(7));
    const all = corpus.map((c) => c.src).join("\n\n");
    for (const probe of ["\n5. ", "\n#707", "[x_y]", "*a **b** c*", "* * *", "@draftmesh{", "\r\n", "  \n", "\\\n", "\n\t"]) {
      expect(all.includes(probe), probe).toBe(true);
    }
  });

  it("P1 + P4: every block is lossless or an exact island, and a no-op save is byte-identical with markers intact", () => {
    const failures: string[] = [];
    for (const { seed, src } of corpus) {
      const parse = parseMarkdownToPm(src, schema);
      parse.blocks.forEach((b, i) => {
        const slice = src.slice(b.from, b.to);
        const node = parse.doc.child(i);
        if (b.editable) {
          if (node.type.name === "paragraph") tally.editableParagraphs += 1;
          if (node.type.name === "thematicBreak") tally.rules += 1;
          // #1455: lossless is the slice itself (arm 1/2) or bytes that re-project to the node (arm 3).
          const whole = serializeBlockNode(node);
          if (whole !== slice) {
            const back = reprojectBlock(schema, whole);
            if (back === null || !equalIgnoring(back, node)) failures.push(`seed ${seed} block ${i}: editable but not lossless`);
          }
        } else if (node.type.name !== "opaqueBlock" || node.attrs.rawText !== slice) {
          failures.push(`seed ${seed} block ${i}: island without its exact slice`);
        }
      });
      const out = serializeDocument(parse, parse.doc);
      if (out !== src) failures.push(`seed ${seed}: no-op save differs`);
      if (JSON.stringify(markers(out)) !== JSON.stringify(markers(src))) failures.push(`seed ${seed}: no-op moved markers`);
    }
    expect(failures.slice(0, 8)).toEqual([]);
    expect(tally.editableParagraphs).toBeGreaterThan(300);
    expect(tally.rules).toBeGreaterThan(40);
  });

  it("P2 + P4: six random inserts per text block keep one block with the same fingerprint and every marker", () => {
    const failures: string[] = [];
    for (const { seed, src } of corpus) {
      const rng = new Rng(seed * 31337);
      const parse = parseMarkdownToPm(src, schema);
      const before = markers(src);
      parse.blocks.forEach((b, i) => {
        if (!b.editable) return;
        const runs = textRuns(parse.doc, i);
        if (runs.length === 0) return;
        for (let t = 0; t < 6; t++) {
          const run = rng.pick(runs);
          const newlines: number[] = [];
          for (let k = 0; k < run.text.length; k++) if (run.text[k] === "\n") newlines.push(k + 1);
          let offset: number;
          const roll = rng.int(0, 2);
          if (roll === 0 && newlines.length > 0) {
            offset = rng.pick(newlines);
            tally.afterNewline += 1;
          } else if (roll === 1 && run.afterHardBreak) {
            offset = 0;
            tally.afterHardBreak += 1;
          } else {
            offset = rng.int(0, run.text.length);
          }
          const token = rng.pick(INSERTS);
          const state = EditorState.create({ schema, doc: parse.doc });
          const doc = state.apply(state.tr.insertText(token, run.pos + offset)).doc;
          tally.inserts += 1;
          // An insert at a span's end inherits its marks, so a token ending in a
          // space can leave a whitespace-edged span: the pre-existing P3 class.
          const preexisting = preexistingMarkClass(doc.child(i));
          const failure = sameStructure(doc.child(i), preexisting === null ? "loose-whitespace" : "one-block");
          if (failure !== null) failures.push(`seed ${seed} block ${i} insert ${JSON.stringify(token)}: ${failure}`);
          const saved = serializeDocument(parse, doc);
          if (JSON.stringify(markers(saved)) !== JSON.stringify(before)) failures.push(`seed ${seed} block ${i}: insert moved markers`);
        }
      });
    }
    expect(failures.slice(0, 8)).toEqual([]);
    expect(tally.inserts).toBeGreaterThan(1500);
    expect(tally.afterNewline).toBeGreaterThan(100);
    expect(tally.afterHardBreak).toBeGreaterThan(30);
  });

  it("P3 + P4: bold and italic over random ranges keep one block with the same fingerprint and every marker (D6)", () => {
    const failures: string[] = [];
    for (const { seed, src } of corpus) {
      const rng = new Rng(seed * 7717);
      const parse = parseMarkdownToPm(src, schema);
      const before = markers(src);
      parse.blocks.forEach((b, i) => {
        if (!b.editable) return;
        const ranges = textblockRanges(parse.doc, i);
        if (ranges.length === 0) return;
        for (let t = 0; t < 4; t++) {
          const range = rng.pick(ranges);
          const from = rng.int(range.from, range.to - 1);
          const to = rng.int(from + 1, Math.min(range.to, from + 14));
          const mark = rng.chance(0.5) ? schema.marks.bold!.create() : schema.marks.italic!.create();
          const state = EditorState.create({ schema, doc: parse.doc });
          const doc = state.apply(state.tr.addMark(from, to, mark)).doc;
          tally.marks += 1;
          const preexisting = preexistingMarkClass(doc.child(i));
          if (preexisting === null) tally.strictMarks += 1;
          const failure = sameStructure(doc.child(i), preexisting === null ? "strict" : "one-block");
          if (failure !== null) failures.push(`seed ${seed} block ${i} ${mark.type.name} [${from},${to}): ${failure}`);
          const saved = serializeDocument(parse, doc);
          if (JSON.stringify(markers(saved)) !== JSON.stringify(before)) failures.push(`seed ${seed} block ${i}: mark moved markers`);
        }
      });
    }
    expect(failures.slice(0, 8)).toEqual([]);
    expect(tally.marks).toBeGreaterThan(1000);
    expect(tally.strictMarks).toBeGreaterThan(1000);
  });
});

describe("#760 golden fixture source-fidelity.md", () => {
  it("projects with no islands at all", () => {
    const here = fileURLToPath(new URL(".", import.meta.url));
    const src = readFileSync(path.resolve(here, "golden-corpus", "source-fidelity.md"), "utf8");
    const parse = parseMarkdownToPm(src, schema);
    expect(parse.blocks.filter((b) => !b.editable).map((b) => [b.kind, src.slice(b.from, b.to)])).toEqual([]);
    expect(parse.blocks.filter((b) => b.kind === "HorizontalRule")).toHaveLength(9);
  });
});
