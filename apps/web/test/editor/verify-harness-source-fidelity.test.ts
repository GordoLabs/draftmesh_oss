// #760 source-fidelity VERIFY HARNESS (spec: specs/suggest-mode-source-fidelity-design.md, §5, §8).
//
// The Suggest/Edit PM surface decides the BYTES of every save, through exactly
// two entry points: `parseMarkdownToPm` (md-to-pm.ts — classification plus
// projection) and `serializeDocument` / `serializeBlockNode` (pm-serialize.ts /
// pm-block-serialize.ts). This file drives those real entry points, never a
// re-implementation of them.
//
// Layout:
//   1. UNIVERSAL invariants — green before AND after the #760 build. They are
//      phrased over whatever the projection decides, so a construct that is not
//      editable yet must be an island and still byte-identical, and one that
//      becomes editable must then round-trip. A red here is a real defect.
//        I1  every block: editable ⇒ serializeBlockNode(node) === slice, or
//            (#1455, md-to-pm.ts `acceptConverted` arm 3) the bytes it writes
//            re-project (`reprojectBlock`, `equalIgnoring`) to that node;
//            not editable ⇒ an opaqueBlock whose rawText === slice.
//        I2  a no-op save is byte-identical: serializeDocument(parse, parse.doc),
//            and again with node identity lost (JSON round trip, the shape an
//            edit-then-undo leaves). NB: both take the CLEAN path.
//        I3  serializeBlockNode of EVERY child (every block forced "dirty": the
//            splice's whole-block fallback) is its slice, or (#1455, arm 3)
//            bytes that re-project to the same node.
//        I4  marker envelopes (`<!--@draftmesh{…}-->`, detected the product's way:
//            findCommentRegions, trimmed inner starts with `@draftmesh{`) keep
//            their bytes and offsets across the no-op save and across I5's edit
//            (offsets shift by exactly the inserted length after the edit point).
//        I5  DIRTY path: inserting one letter between two letters of any
//            non-code text run in an editable block yields output that is the
//            source plus exactly that one character, inside that block. For an
//            arm-3 block (#1455: serializeBlockNode does not write its slice)
//            the edited run may be rendered by the serializer, so the check is
//            instead: no byte outside the block moves, no marker envelope
//            changes, and the block's output re-projects to the edited node.
//        I6  DIRTY path, syntax-touching (spec §8 P2): inserting a line-start
//            token ("5. ", "# ", "#707 ", "1. ", "- ", …) right after a "\n" (or
//            at a text run right after a hard break) re-serializes to bytes that
//            reparse as ONE block with the same fingerprint (block types,
//            characters with mark names, atom rawText). A relaxation that
//            changes structure fails here; an extra backslash does not.
//   2. KEPT FALLBACK — constructs the spec says stay islands / stay split even
//      after #760 (D2 "Keeps the fallback", D4 "stays escaped", §8). Green now
//      and after.
//   3. "editable after #760" — the constructs D1/D2/D4/D5/D6 make editable,
//      enumerated from spec §8/D2 plus the real document's pin. RED until the
//      build lands; it is the build's acceptance target.
//
// Fixtures (apps/web/test/editor/source-fidelity-fixtures/):
//   - spec-760-constructs.md — hand-built per spec §8.
//   - agent-memory-design.md — a byte-for-byte snapshot of DraftMesh Docs
//     `specs/agent-memory-design.md`, copied from the synced disk tree
//     (~/DraftMesh/DraftMesh Docs/) on 2026-10-02 (file mtime 2026-09-30,
//     sha256 f32d3867…ab544 before principal ids were replaced with same-length synthetic ones).
//     It is the document issue #760 was measured on.
// Every existing golden-corpus/*.md also runs the universal invariants.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Nodes as MdastNodes, Root } from "mdast";
import { findCommentRegions } from "@draftmesh/contracts";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult, reprojectBlock } from "../../src/editor/pm/md-to-pm";
import { equalIgnoring } from "../../src/editor/pm/pm-probe";
import { LEGACY_SERIALIZATION_ATTR, serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { FROZEN_VERSION, readFrozenFixture, RECORDING, writeFrozenFixture } from "./serializer-escaping-fixtures";

const schema = buildPmSchema();
const HERE = fileURLToPath(new URL(".", import.meta.url));
const FIXTURE_DIR = path.resolve(HERE, "source-fidelity-fixtures");
const GOLDEN_DIR = path.resolve(HERE, "golden-corpus");

// md-to-pm warns once per degraded block under import.meta.env.DEV (true in
// Vitest); hundreds of generated docs would flood the run output.
let warnSpy: ReturnType<typeof vi.spyOn>;
beforeAll(() => {
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterAll(() => {
  warnSpy.mockRestore();
});

// ---------------------------------------------------------------------------
// Deterministic PRNG (mulberry32) — no new dependency.
// ---------------------------------------------------------------------------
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
// Construct alphabet (spec §8 + §2 probe table + D2 variants).
// ---------------------------------------------------------------------------
let markerSeq = 0;
function marker(spaced: boolean): string {
  markerSeq += 1;
  const json = `{"type":"comment","id":"h-${markerSeq}","author":"maya","payload":{"text":"note ${markerSeq}"}}`;
  return spaced ? `<!-- @draftmesh${json} -->` : `<!--@draftmesh${json}-->`;
}

const RULE_VARIANTS = [
  "---",
  "***",
  "___",
  "* * *",
  "- - -",
  "_ _ _",
  "-- -",
  "- ---",
  "---  ",
  "---\t",
  " ***",
  "  ---",
  "   ___",
  "----------",
  "*  *  *",
] as const;

const WORDS = ["alpha", "beta", "gamma", "delta", "spec", "review", "memory", "policy", "entry", "owner"];

function inlineSegment(rng: Rng): string {
  // Indices above 21 fall through to plain words, so constructs that force an
  // island today (bare URL, raw HTML, ~~, same-extent marks, a chip inside
  // emphasis) stay a minority and most paragraphs reach the dirty path.
  switch (rng.int(0, 40)) {
    case 0:
      return "**Label:**";
    case 1:
      return "[x_y](https://example.com/x_y)";
    case 2:
      return "[ExampleCo/draftmesh_example#707](https://github.com/ExampleCo/draftmesh_example/issues/707)";
    case 3:
      return "*a **b** c*";
    case 4:
      return "**a *b* c**";
    case 5:
      return "`code`";
    case 6:
      return marker(rng.chance(0.5));
    case 7:
      return "_under_";
    case 8:
      return "snake_case_word";
    case 9:
      return "#707";
    case 10:
      return "&amp;";
    case 11:
      return "https://bare.example.com";
    case 12:
      return "<b>x</b>";
    case 13:
      return "~~gone~~";
    case 14:
      return "*emph*";
    case 15:
      return "**strong**";
    case 16:
      return "[t](http://u)";
    case 17:
      return "2026.";
    case 18:
      return `*a ${marker(false)} b*`;
    case 19:
      return "**[x](u)**";
    default:
      return rng.pick(WORDS);
  }
}

function continuationPrefix(rng: Rng): string {
  const ordinals = ["1", "01", "0", "5", "10", "2026", "7", "1234567890", "12345678901"];
  switch (rng.int(0, 22)) {
    case 0:
      return `${rng.pick(ordinals)}${rng.pick([".", ")"])} `;
    case 1:
      return "#707 ";
    case 2:
      return "#x ";
    case 3:
      return "# ";
    case 4:
      return "## ";
    case 5:
      return "~5 ";
    case 6:
      return "=5 ";
    case 7:
      return rng.pick(["- ", "+ ", "* ", "> "]);
    case 8:
      return rng.pick(["  ", "\t", " "]);
    case 9:
      return `${marker(rng.chance(0.5))} `;
    case 10:
      return `${rng.pick(["5", "2026", "10"])}. `;
    default:
      return "";
  }
}

function line(rng: Rng): string {
  const n = rng.int(1, 4);
  const segs: string[] = [];
  for (let i = 0; i < n; i++) segs.push(inlineSegment(rng));
  return segs.join(" ");
}

function paragraph(rng: Rng): string {
  const lineCount = rng.int(1, 4);
  let out = rng.chance(0.12) ? rng.pick(["#330 ", "#x ", "5. "]) : "";
  for (let i = 0; i < lineCount; i++) {
    if (i > 0) {
      out += rng.pick(["\n", "\n", "\n", "\n", "  \n", "\\\n", " \n", "\t\n"]);
      out += continuationPrefix(rng);
    }
    out += line(rng);
  }
  if (rng.chance(0.15)) out += rng.pick(["  ", "   ", "\t", " "]);
  return out;
}

function block(rng: Rng): string {
  switch (rng.int(0, 19)) {
    case 0:
    case 1:
      return rng.pick(RULE_VARIANTS);
    case 2:
      return `${rng.pick(["#", "##", "###"])} ${line(rng)}`;
    case 3:
      return rng.pick(["- a\n- b", "1. a\n2. b", "5. a\n6. b", "- a\n  5. b", "* x\n* y"]);
    case 4:
      return rng.pick(["> quoted text", "> a\n> #9 b", "> a\n>\n> ---", "> ---", `> q ${marker(false)}`]);
    case 5:
      return "```js\nconst x = 1;\n```";
    case 6:
      return "| a | b |\n| - | - |\n| 1 | 2 |";
    case 7:
      return marker(rng.chance(0.5));
    case 8:
      return rng.pick(["para\n---", "Sub\n---", "Title\n=====", "para\n***", "x\n==="]);
    case 9:
      return "    ---";
    case 10:
      return `${marker(false)}\n${rng.pick(RULE_VARIANTS)}\n${marker(true)}`;
    default:
      return paragraph(rng);
  }
}

function generateDoc(seed: number): string {
  const rng = new Rng(seed);
  markerSeq = seed * 1000; // marker ids are part of the bytes: keep each doc a pure function of its seed
  const count = rng.int(1, 8);
  let doc = rng.chance(0.05) ? "\n" : "";
  for (let i = 0; i < count; i++) {
    if (i > 0) doc += rng.pick(["\n\n", "\n\n", "\n\n", "\n\n", "\n", "\n\n\n"]);
    doc += block(rng);
  }
  if (rng.chance(0.7)) doc += "\n";
  if (rng.chance(0.15)) doc = doc.replace(/\n/g, "\r\n");
  return doc;
}

// ---------------------------------------------------------------------------
// Shared helpers.
// ---------------------------------------------------------------------------
interface MarkerAt {
  start: number;
  text: string;
}

/** Every genuine @draftmesh envelope in `s`, detected the way md-to-pm does. */
function markersOf(s: string): MarkerAt[] {
  const out: MarkerAt[] = [];
  for (const region of findCommentRegions(s)) {
    const inner = s.slice(region.start + 4, region.end - 3).trim();
    if (inner.startsWith("@draftmesh{")) out.push({ start: region.start, text: s.slice(region.start, region.end) });
  }
  return out;
}

function posOfChild(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

function hasCode(marks: readonly Mark[]): boolean {
  return marks.some((m) => m.type.name === "code");
}

/**
 * #1455: `bytes` re-project, as md-to-pm.ts projects one block, to `node`
 * (ignoring the write-profile attributes): the acceptance's arm 3, and the
 * splice's probe.
 */
function reprojectsTo(bytes: string, node: PMNode): boolean {
  try {
    const back = reprojectBlock(schema, bytes);
    return back !== null && equalIgnoring(back, node);
  } catch {
    return false;
  }
}

/** I1: per-block classification invariant. Returns failure strings. */
function checkBlocks(src: string, parse: ParseResult): string[] {
  const failures: string[] = [];
  if (parse.blocks.length > 0 && parse.doc.childCount !== parse.blocks.length) {
    failures.push(`doc.childCount ${parse.doc.childCount} !== blocks ${parse.blocks.length}`);
    return failures;
  }
  parse.blocks.forEach((b, i) => {
    const slice = src.slice(b.from, b.to);
    const node = parse.doc.child(i);
    if (b.editable) {
      let out: string;
      try {
        out = serializeBlockNode(node);
      } catch (e) {
        failures.push(`block ${i} (${b.kind}) editable but serialize threw: ${String(e)}`);
        return;
      }
      // #1455: only an arm-3 block (its range flagged `reprojected`) may differ
      // from its slice; arm 1 and arm 2 blocks get main's exact check.
      if (out !== slice && !(b.reprojected === true && reprojectsTo(out, node))) {
        failures.push(
          `block ${i} (${b.kind}) editable but serialize ${JSON.stringify(out)} is neither slice ${JSON.stringify(slice)} nor its re-projection`
        );
      }
    } else {
      if (node.type.name !== "opaqueBlock") {
        failures.push(`block ${i} (${b.kind}) not editable but node is ${node.type.name}, not opaqueBlock`);
      } else if (node.attrs.rawText !== slice) {
        failures.push(`block ${i} (${b.kind}) island rawText !== slice ${JSON.stringify(slice)}`);
      }
      if (serializeBlockNode(node) !== slice) {
        failures.push(`block ${i} (${b.kind}) island serialize !== slice`);
      }
    }
  });
  return failures;
}

/** I3: every child re-serialized whole: its slice, or (arm 3) bytes that re-project to it. */
function allDirtyFailures(src: string, parse: ParseResult): string[] {
  const failures: string[] = [];
  parse.blocks.forEach((b, i) => {
    const node = parse.doc.child(i);
    const slice = src.slice(b.from, b.to);
    let whole: string;
    try {
      whole = serializeBlockNode(node);
    } catch (e) {
      failures.push(`all-dirty: block ${i} (${b.kind}) serialize threw ${String(e)}`);
      return;
    }
    if (whole !== slice && !(b.reprojected === true && reprojectsTo(whole, node))) {
      failures.push(`all-dirty: block ${i} (${b.kind}) whole-block bytes ${JSON.stringify(whole.slice(0, 200))} are neither its slice nor its re-projection`);
    }
  });
  return failures;
}

/** I2 + I3 + I4 (no-op half). */
function checkNoOp(src: string, parse: ParseResult): string[] {
  const failures: string[] = [];
  const out = serializeDocument(parse, parse.doc);
  if (out !== src) failures.push(`no-op save differs: ${JSON.stringify(out.slice(0, 200))}`);
  const fresh = schema.nodeFromJSON(parse.doc.toJSON());
  if (serializeDocument(parse, fresh) !== src) failures.push("no-op save with identity lost differs");
  failures.push(...allDirtyFailures(src, parse));
  if (JSON.stringify(markersOf(src)) !== JSON.stringify(markersOf(out))) {
    failures.push("marker envelopes moved on no-op save");
  }
  return failures;
}

/** Candidate PM positions strictly between two ASCII letters of a non-code text run inside top-level block `index`. */
function letterGapPositions(doc: PMNode, index: number): number[] {
  const start = posOfChild(doc, index);
  const end = start + doc.child(index).nodeSize;
  const out: number[] = [];
  doc.nodesBetween(start, end, (node, pos) => {
    if (!node.isText) return true;
    if (hasCode(node.marks)) return false;
    const text = node.text ?? "";
    // An angle autolink (`<https://x.y>`, `<a@b.c>`) projects as link text equal to its href; editing that text
    // legitimately re-renders as `[label](href)` — a label change, not a fidelity defect — so it is not a one-char diff.
    const link = node.marks.find((m) => m.type.name === "link");
    // #1456: so does a GFM autolink literal's (`www.x.y` links `http://www.x.y`).
    if (link !== undefined && (link.attrs.href === text || link.attrs.href === `mailto:${text}` || link.attrs.href === `http://${text}`)) return false;
    for (let k = 1; k < text.length; k++) {
      if (/[A-Za-z]/.test(text[k - 1]!) && /[A-Za-z]/.test(text[k]!)) out.push(pos + k);
    }
    return false;
  });
  return out;
}

/** How many dirty-path edits I5/I6 actually performed — guards against a vacuous pass. */
const exercised = {
  letterInserts: 0,
  letterInsertsReprojected: 0,
  lineStartInserts: 0,
  lineStartAfterHardBreak: 0,
  /** #1455: I6 inserts into an arm-3 block that land in a named pre-existing serializer class (weaker check, counted). */
  lineStartArm3PreExisting: 0,
};

/** I5 + I4 (edit half). `pick` chooses which candidate per block; returns failures. */
function checkLetterInserts(src: string, parse: ParseResult, pick: (n: number) => number): string[] {
  const failures: string[] = [];
  const INSERT = "q";
  parse.blocks.forEach((b, i) => {
    if (!b.editable) return;
    const candidates = letterGapPositions(parse.doc, i);
    if (candidates.length === 0) return; // e.g. a rule atom or a chip-only paragraph
    const pos = candidates[pick(candidates.length)]!;
    const state = EditorState.create({ schema, doc: parse.doc });
    const edited = state.apply(state.tr.insertText(INSERT, pos)).doc;
    exercised.letterInserts += 1;
    let out: string;
    try {
      out = serializeDocument(parse, edited);
    } catch (e) {
      failures.push(`block ${i} (${b.kind}) insert: serialize threw ${String(e)}`);
      return;
    }
    const slice = JSON.stringify(src.slice(b.from, b.to));
    // #1455: an arm-3 block (its slice is not the serializer's): the edited run
    // may be rendered, so only bytes outside the block, the envelopes and the
    // block's meaning are promised.
    if (b.reprojected === true) {
      exercised.letterInsertsReprojected += 1;
      const tail = src.length - b.to;
      if (out.length < b.from + tail || out.slice(0, b.from) !== src.slice(0, b.from) || out.slice(out.length - tail) !== src.slice(b.to)) {
        failures.push(`block ${i} (${b.kind}) arm-3 insert changed bytes outside the block: slice ${slice}`);
        return;
      }
      if (JSON.stringify(markersOf(out).map((m) => m.text)) !== JSON.stringify(markersOf(src).map((m) => m.text))) {
        failures.push(`block ${i} (${b.kind}) arm-3 insert changed a marker envelope`);
        return;
      }
      if (!reprojectsTo(out.slice(b.from, out.length - tail), edited.child(i))) {
        failures.push(`block ${i} (${b.kind}) arm-3 insert does not re-project to the edited block: slice ${slice}`);
      }
      return;
    }
    if (b.kind.startsWith("Setext")) {
      // #811: editing heading text retains the exact source underline too.
      const tail = src.length - b.to;
      const region = out.slice(b.from, out.length - tail);
      const ok =
        out.slice(0, b.from) === src.slice(0, b.from) &&
        out.slice(out.length - tail) === src.slice(b.to) &&
        setextTextAndUnderline(region) !== null &&
        oneCharInsertion(setextTextAndUnderline(src.slice(b.from, b.to))!.text, setextTextAndUnderline(region)!.text, INSERT) &&
        setextTextAndUnderline(region)!.underline === setextTextAndUnderline(src.slice(b.from, b.to))!.underline;
      if (!ok) failures.push(`block ${i} (${b.kind}) setext insert changed bytes outside its text: slice ${slice}`);
      if (JSON.stringify(markersOf(out).map((m) => m.text)) !== JSON.stringify(markersOf(src).map((m) => m.text))) {
        failures.push(`block ${i} (${b.kind}) setext insert changed a marker envelope`);
      }
      return;
    }
    if (out.length !== src.length + INSERT.length) {
      failures.push(`block ${i} (${b.kind}) insert changed more than one char: slice ${slice}`);
      return;
    }
    let d = 0;
    while (d < src.length && out[d] === src[d]) d++;
    if (out.slice(0, d) + out.slice(d + INSERT.length) !== src) {
      failures.push(`block ${i} (${b.kind}) insert is not a pure one-char insertion near offset ${d}: slice ${slice}`);
      return;
    }
    if (d < b.from || d > b.to) {
      failures.push(`block ${i} (${b.kind}) insertion landed at ${d}, outside [${b.from}, ${b.to}]`);
      return;
    }
    const expected = markersOf(src).map((m) => ({ start: m.start >= d ? m.start + INSERT.length : m.start, text: m.text }));
    if (JSON.stringify(markersOf(out)) !== JSON.stringify(expected)) {
      failures.push(`block ${i} (${b.kind}) insert moved a marker envelope`);
    }
  });
  return failures;
}

function setextTextAndUnderline(block: string): { text: string; underline: string } | null {
  const nl = block.lastIndexOf("\n");
  if (nl < 0) return null;
  const underline = /^ {0,3}(=+|-+)[ \t\r]*$/.exec(block.slice(nl + 1));
  return underline === null ? null : { text: block.slice(0, nl), underline: block.slice(nl + 1) };
}

function oneCharInsertion(before: string, after: string, inserted: string): boolean {
  if (after.length !== before.length + inserted.length) return false;
  let d = 0;
  while (d < before.length && after[d] === before[d]) d++;
  return after.slice(0, d) + after.slice(d + inserted.length) === before;
}

// --- I6 fingerprints -------------------------------------------------------

function markKey(names: string[]): string {
  return names.length === 0 ? "" : `|${[...names].sort().join(",")}`;
}

function pmMarkName(m: Mark): string {
  return m.type.name === "link" ? `link(${String(m.attrs.href)})` : m.type.name;
}

/** Block types, characters with mark names, atom rawText. */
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
    const name = n.type.name === "heading" ? `heading${String(n.attrs.level)}` : n.type.name;
    out.push(`<${name}`);
    const at = out.length;
    n.forEach(walk);
    if (n.type.name === "tableCell" || n.type.name === "tableHeaderCell") trimCellRuns(out, at);
    out.push(">");
  };
  walk(node);
  return out;
}

/** #1172 Unit 4: GFM trims a table cell, so a cell's outer unmarked whitespace is not part of its fingerprint. */
function trimCellRuns(out: string[], from: number): void {
  const blank = (entry: string | undefined): boolean => entry === "c: " || entry === "c:\t";
  while (out.length > from && blank(out[from])) out.splice(from, 1);
  while (out.length > from && blank(out[out.length - 1])) out.pop();
}

function fingerprintMdast(root: Root, src: string): string[] {
  const out: string[] = [];
  const spanOf = (n: MdastNodes): string => {
    const from = n.position?.start.offset;
    const to = n.position?.end.offset;
    return from === undefined || to === undefined ? `?${n.type}` : src.slice(from, to);
  };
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
      case "delete":
        // #1456: GFM strikethrough is the `strike` mark.
        n.children.forEach((c) => walk(c, [...marks, "strike"]));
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
      case "image":
      case "thematicBreak":
        out.push(`a:${spanOf(n)}`);
        return;
      case "table":
        // #1172 Unit 4: the PM shape — the first row's cells are header cells.
        out.push("<table");
        n.children.forEach((row, r) => {
          out.push("<tableRow");
          for (const cell of row.children) {
            out.push(r === 0 ? "<tableHeaderCell" : "<tableCell");
            const at = out.length;
            cell.children.forEach((c) => walk(c as MdastNodes, marks));
            trimCellRuns(out, at);
            out.push(">");
          }
          out.push(">");
        });
        out.push(">");
        return;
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

/** PM positions at a line start inside top-level block `index`: after a "\n" in text, or a text run right after a hard break. */
function lineStartPositions(doc: PMNode, index: number): number[] {
  const start = posOfChild(doc, index);
  const end = start + doc.child(index).nodeSize;
  const out: number[] = [];
  doc.nodesBetween(start, end, (node, pos, parent, childIndex) => {
    if (!node.isText) return true;
    if (hasCode(node.marks)) return false;
    const text = node.text ?? "";
    for (let k = 0; k < text.length; k++) if (text[k] === "\n") out.push(pos + k + 1);
    if (parent !== null && childIndex > 0 && parent.child(childIndex - 1).type.name === "hardBreak") out.push(pos);
    return false;
  });
  return out;
}

const LINE_START_TOKENS = [
  "5. ",
  "2) ",
  "10) ",
  "0. ",
  "1. ",
  "1) ",
  "01. ",
  "# ",
  "## ",
  "#x",
  "#707 ",
  "#",
  "~5 ",
  "- ",
  "+ ",
  "* ",
  "> ",
] as const;

function checkLineStartInserts(
  parse: ParseResult,
  choose: (positions: number[]) => Array<{ pos: number; token: string }>
): string[] {
  const failures: string[] = [];
  parse.blocks.forEach((b, i) => {
    if (!b.editable) return;
    const positions = lineStartPositions(parse.doc, i);
    if (positions.length === 0) return;
    // #1455: an arm-3 block (its slice is not the serializer's) can hold text
    // an arm-1 block never could, so the whole-block fallback measured here
    // meets the pre-existing serializer classes I7 and I9 already name
    // (`preExistingInsertClass`); those inserts get the weaker one-block check.
    const arm3 = b.reprojected === true;
    for (const { pos, token } of choose(positions)) {
      const state = EditorState.create({ schema, doc: parse.doc });
      const editedNode = state.apply(state.tr.insertText(token, pos)).doc.child(i);
      exercised.lineStartInserts += 1;
      if (parse.doc.resolve(pos).nodeBefore?.type.name === "hardBreak") exercised.lineStartAfterHardBreak += 1;
      let out: string;
      try {
        out = serializeBlockNode(editedNode);
      } catch (e) {
        failures.push(`block ${i} token ${JSON.stringify(token)}: serialize threw ${String(e)}`);
        continue;
      }
      const root = fromMarkdown(out, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
      if (arm3 && preExistingInsertClass(editedNode, token, { arm3: true })) {
        exercised.lineStartArm3PreExisting += 1;
        if (root.children.length !== 1) {
          failures.push(`block ${i} token ${JSON.stringify(token)}: reparse has ${root.children.length} blocks: ${JSON.stringify(out)}`);
        }
        continue;
      }
      if (root.children.length !== 1) {
        failures.push(`block ${i} token ${JSON.stringify(token)}: reparse has ${root.children.length} blocks: ${JSON.stringify(out)}`);
        continue;
      }
      if (fingerprintPm(editedNode).join("\u0001") !== fingerprintMdast(root, out).join("\u0001")) {
        failures.push(`block ${i} token ${JSON.stringify(token)}: reparse fingerprint differs: ${JSON.stringify(out)}`);
      }
    }
  });
  return failures;
}

// ---------------------------------------------------------------------------
// Corpus.
// ---------------------------------------------------------------------------
const handFixture = readFileSync(path.join(FIXTURE_DIR, "spec-760-constructs.md"), "utf8");
const agentMemory = readFileSync(path.join(FIXTURE_DIR, "agent-memory-design.md"), "utf8");
const goldenFiles = readdirSync(GOLDEN_DIR)
  .filter((n) => n.endsWith(".md"))
  .sort();

/** Single-construct sources: spec §8 kept + relaxed lists, D2 rule variants. */
const SINGLE_SOURCES: string[] = [
  // already editable today (spec §2)
  "one\ntwo",
  "x  \ny",
  "x\\\ny",
  "**Label:** a\n**Other:** b",
  // relaxed by D4/D5/D6
  "a\n5. b",
  "a\n2) b",
  "a\n10) b",
  "a\n2026. b",
  "a\n0. b",
  "a\n#707 b",
  "#330 and",
  "#x",
  "a\n#x b",
  "[x_y](u)",
  "*a **b** c*",
  "**a *b* c**",
  "x  \n7. b",
  "- a\n  5. b",
  "> a\n> #9 b",
  // kept escaped / split / island
  "a\n1. b",
  "a\n01. b",
  "a\n1) b",
  "a\n# b",
  "a\n#",
  "5. b",
  "# b",
  "x  \n1. b",
  "a\n  b",
  "a \nb",
  "a\t\nb",
  "a\n~5 b",
  "a\n=5 b",
  "> ---",
  "    ---",
  "para\n---",
  "para\n***",
  `a ${marker(false)}\nb`,
  `a\n${marker(false)} b`,
  // rules alone and embedded
  ...RULE_VARIANTS,
  ...RULE_VARIANTS.map((r) => `p\n\n${r}\n\np`),
  "p\r\n\r\n---\r\n\r\np",
  "p\n\n***\n",
];

// DM_760_SEEDS / DM_760_LENS_SEEDS widen the fuzz for a verify round (default 320 / 1100).
const SEEDS = Array.from({ length: Number(process.env["DM_760_SEEDS"] ?? 320) }, (_, i) => i + 1);
const generated = SEEDS.map((seed) => ({ seed, src: generateDoc(seed) }));

const NAMED: Array<{ name: string; src: string }> = [
  { name: "spec-760-constructs.md", src: handFixture },
  { name: "agent-memory-design.md (snapshot)", src: agentMemory },
  ...goldenFiles.map((n) => ({ name: `golden-corpus/${n}`, src: readFileSync(path.join(GOLDEN_DIR, n), "utf8") })),
  ...SINGLE_SOURCES.map((s) => ({ name: `single ${JSON.stringify(s)}`, src: s })),
];

function summarize(failures: string[]): string[] {
  return failures.slice(0, 8);
}

// ---------------------------------------------------------------------------
// 1. Universal invariants — green before and after #760.
// ---------------------------------------------------------------------------
describe("#760 verify harness — universal invariants (green before and after)", () => {
  describe("fixtures and single constructs", () => {
    for (const { name, src } of NAMED) {
      describe(name, () => {
        const parse = parseMarkdownToPm(src, schema);

        it("I1 every block is editable-and-lossless or an island carrying its exact slice", () => {
          expect(checkBlocks(src, parse)).toEqual([]);
        });

        it("I2/I3/I4 no-op, identity-lost and all-dirty saves are byte-identical; markers stay put", () => {
          expect(checkNoOp(src, parse)).toEqual([]);
        });

        it("I5/I4 a one-letter edit in each editable block is a one-character diff; markers shift only by it", () => {
          const rng = new Rng(src.length + 17);
          expect(summarize(checkLetterInserts(src, parse, (n) => rng.int(0, n - 1)))).toEqual([]);
        });

        it("I6 a line-start token inserted after a soft or hard break never changes the block's structure", () => {
          const failures = checkLineStartInserts(parse, (positions) =>
            positions.flatMap((pos) => LINE_START_TOKENS.map((token) => ({ pos, token })))
          );
          expect(summarize(failures)).toEqual([]);
        });
      });
    }
  });

  describe(`seeded generator (${SEEDS.length} seeds, mulberry32)`, () => {
    // Count only this describe's edits, so a `-t 'seeded generator'` run judges non-vacuity on its own.
    beforeAll(() => {
      exercised.letterInserts = 0;
      exercised.lineStartInserts = 0;
      exercised.lineStartAfterHardBreak = 0;
    });

    it("is deterministic and reaches the #760 constructs", () => {
      expect(generateDoc(42)).toBe(generateDoc(42));
      expect(new Set(generated.map((g) => g.src)).size).toBeGreaterThan(SEEDS.length * 0.95);
      const all = generated.map((g) => g.src).join("\n\n");
      for (const probe of ["\n5. ", "\n#707 ", "[x_y]", "*a **b** c*", "- - -", "@draftmesh{", "\r\n", "  \n", "\\\n"]) {
        expect(all.includes(probe), probe).toBe(true);
      }
    });

    it("I1 every block of every generated doc is editable-and-lossless or an exact island", () => {
      const failures = generated.flatMap(({ seed, src }) =>
        checkBlocks(src, parseMarkdownToPm(src, schema)).map((f) => `seed ${seed}: ${f}`)
      );
      expect(summarize(failures)).toEqual([]);
    });

    it("I2/I3/I4 every generated doc's no-op save is byte-identical with markers in place", () => {
      const failures = generated.flatMap(({ seed, src }) =>
        checkNoOp(src, parseMarkdownToPm(src, schema)).map((f) => `seed ${seed}: ${f}`)
      );
      expect(summarize(failures)).toEqual([]);
    });

    it("I5/I4 a one-letter edit in each editable block of every generated doc is a one-character diff", () => {
      const failures = generated.flatMap(({ seed, src }) => {
        const rng = new Rng(seed * 7919);
        return checkLetterInserts(src, parseMarkdownToPm(src, schema), (n) => rng.int(0, n - 1)).map(
          (f) => `seed ${seed}: ${f}`
        );
      });
      expect(summarize(failures)).toEqual([]);
    });

    it("harness self-test: the I6 fingerprint agrees on a lossless pair and the reparse catches a split", () => {
      const src = "**a** *b* [x](u) `c`\nd  \ne";
      const node = parseMarkdownToPm(src, schema).doc.child(0);
      const root = fromMarkdown(src, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
      expect(fingerprintMdast(root, src)).toEqual(fingerprintPm(node));
      const unescaped = fromMarkdown("a\n1. b", { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
      expect(unescaped.children).toHaveLength(2);
      const renamed = fromMarkdown("**a** *b* [x](v) `c`\nd  \ne", { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
      expect(fingerprintMdast(renamed, "")).not.toEqual(fingerprintPm(node));
    });

    it("I6 line-start token inserts in every generated doc keep each block's structure", () => {
      const failures = generated.flatMap(({ seed, src }) => {
        const rng = new Rng(seed * 104729);
        return checkLineStartInserts(parseMarkdownToPm(src, schema), (positions) =>
          Array.from({ length: Math.min(8, positions.length * 4) }, () => ({
            pos: rng.pick(positions),
            token: rng.pick(LINE_START_TOKENS),
          }))
        ).map((f) => `seed ${seed}: ${f}`);
      });
      expect(summarize(failures)).toEqual([]);
    });

    it("the dirty-path checks above were not vacuous", () => {
      // Measured at 63e40270 (pre-#760): 235 / 104 / 34. Most wrapped generated
      // paragraphs are islands today; these grow as #760 turns them editable.
      process.stdout.write(`[760 harness] ${JSON.stringify(exercised)}\n`);
      expect(exercised.letterInserts).toBeGreaterThan(150);
      expect(exercised.lineStartInserts).toBeGreaterThan(60);
      expect(exercised.lineStartAfterHardBreak).toBeGreaterThan(15);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Kept fallback — green before and after #760.
// ---------------------------------------------------------------------------
describe("#760 verify harness — kept fallback (green before and after)", () => {
  const one = (src: string) => parseMarkdownToPm(src, schema);

  it("a nested rule `> ---` stays an island with its bytes (D2)", () => {
    const p = one("> ---");
    expect(p.blocks.map((b) => [b.kind, b.editable])).toEqual([["Blockquote", false]]);
    expect(p.doc.child(0).attrs.rawText).toBe("> ---");
  });

  it("`    ---` is an indented code block, never a rule (D2; editable since #1458)", () => {
    const p = one("    ---");
    expect(p.blocks.map((b) => [b.kind, b.editable])).toEqual([["CodeBlock", true]]);
    expect(p.doc.child(0).type.name).toBe("codeBlock");
  });

  it("#811 `para\\n---` is editable with its unequal underline retained", () => {
    const p = one("para\n---");
    expect(p.blocks.map((b) => [b.kind, b.editable])).toEqual([["SetextHeading2", true]]);
    expect(p.doc.child(0).attrs.mdSetextUnderline).toBe("---");
    expect(serializeBlockNode(p.doc.child(0))).toBe("para\n---");
  });

  it("a leading `---…---` stays Frontmatter (D2)", () => {
    const p = one("---\ntitle: x\n---\n\nbody\n");
    // #1459: the frontmatter atom (a real node owning its bytes, not an island).
    expect([p.blocks[0]!.kind, p.blocks[0]!.editable, p.doc.child(0).type.name]).toEqual(["Frontmatter", true, "frontmatter"]);
  });

  it("`a\\n1. b`, `a\\n1) b` and `a\\n# b` still split into two blocks (D4: only `1` interrupts; ATX needs a space)", () => {
    expect(one("a\n1. b").blocks.map((b) => b.kind)).toEqual(["Paragraph", "OrderedList"]);
    expect(one("a\n1) b").blocks.map((b) => b.kind)).toEqual(["Paragraph", "OrderedList"]);
    expect(one("a\n# b").blocks.map((b) => b.kind)).toEqual(["Paragraph", "ATXHeading1"]);
  });

  for (const src of ["a\n01. b", "a\n  b", "a \nb", "a\t\nb", "a\n~5 b"]) {
    it(`${JSON.stringify(src)} is one editable paragraph since #1455 (arm 3): its slice survives a no-op, its serializer bytes re-project`, () => {
      // #760 kept these as islands (the serializer writes an escape the source
      // lacks, or drops whitespace mdast drops). Since #1455 they are accepted
      // because those bytes read back as the same paragraph; the source bytes
      // stay on disk until the user edits the run that holds them.
      const p = one(src);
      expect(p.blocks.map((b) => [b.kind, b.editable])).toEqual([["Paragraph", true]]);
      expect(p.doc.child(0).type.name).toBe("paragraph");
      expect(p.blocks[0]!.reprojected).toBe(true);
      const whole = serializeBlockNode(p.doc.child(0));
      expect(whole).not.toBe(src);
      expect(reprojectsTo(whole, p.doc.child(0))).toBe(true);
      expect(serializeDocument(p, p.doc)).toBe(src);
    });
  }

  it("a marker at a continuation-line start keeps its exact bytes wherever it lands (§5.2, #738 territory)", () => {
    const m = marker(false);
    const src = `a\n${m} b`;
    const p = one(src);
    const holder = p.blocks.findIndex((b) => src.slice(b.from, b.to).includes(m));
    expect(holder).toBeGreaterThanOrEqual(0);
    expect(serializeBlockNode(p.doc.child(holder))).toBe(src.slice(p.blocks[holder]!.from, p.blocks[holder]!.to));
    expect(serializeDocument(p, p.doc)).toBe(src);
  });

  it("an inline marker in a soft-wrapped paragraph is a chip carrying its rawText (§8 `a <M>\\nb`)", () => {
    const m = marker(true);
    const p = one(`a ${m}\nb`);
    expect(p.blocks.map((b) => [b.kind, b.editable])).toEqual([["Paragraph", true]]);
    const chips: string[] = [];
    p.doc.descendants((n) => {
      if (n.type.name === "markerChip") chips.push(n.attrs.rawText as string);
    });
    expect(chips).toEqual([m]);
  });
});

// ---------------------------------------------------------------------------
// 3. Editable after #760 — RED until the build lands.
// ---------------------------------------------------------------------------
describe("editable after #760", () => {
  const RELAXED_EDITABLE = [
    "a\n5. b",
    "a\n2) b",
    "a\n10) b",
    "a\n2026. b",
    "a\n0. b",
    "a\n#707 b",
    "#330 and",
    "#x",
    "a\n#x b",
    "[x_y](u)",
    "[draftmesh_example](https://example.com)",
    "*a **b** c*",
    "**a *b* c**",
    "x  \n7. b",
    "x\\\n#9 b",
    "- a\n  5. b",
    "> a\n> #9 b",
  ];

  for (const src of RELAXED_EDITABLE) {
    it(`${JSON.stringify(src)} is one editable block that round-trips byte-for-byte (D4/D5/D6)`, () => {
      const p = parseMarkdownToPm(src, schema);
      expect(p.blocks).toHaveLength(1);
      expect(p.blocks[0]!.editable).toBe(true);
      expect(serializeBlockNode(p.doc.child(0))).toBe(src);
    });
  }

  for (const rule of RULE_VARIANTS) {
    for (const src of [rule, `p\n\n${rule}\n\np`]) {
      it(`rule ${JSON.stringify(rule)} in ${JSON.stringify(src)} is an editable HorizontalRule carrying its slice (D1/D2)`, () => {
        const p = parseMarkdownToPm(src, schema);
        const idx = p.blocks.findIndex((b) => b.kind === "HorizontalRule");
        expect(idx).toBeGreaterThanOrEqual(0);
        const b = p.blocks[idx]!;
        expect(b.editable).toBe(true);
        expect(serializeBlockNode(p.doc.child(idx))).toBe(src.slice(b.from, b.to));
      });
    }
  }

  it("a CRLF rule is an editable HorizontalRule (D2: the `\\r` is carried as-is)", () => {
    const src = "p\r\n\r\n---\r\n\r\np";
    const p = parseMarkdownToPm(src, schema);
    const idx = p.blocks.findIndex((b) => b.kind === "HorizontalRule");
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(p.blocks[idx]!.editable).toBe(true);
    expect(serializeDocument(p, p.doc)).toBe(src);
  });

  it("spec-760-constructs.md: the only island left is the nested-rule fallback", () => {
    const p = parseMarkdownToPm(handFixture, schema);
    const islands = p.blocks.filter((b) => !b.editable).map((b) => [b.kind, handFixture.slice(b.from, b.to)]);
    // #1458: the indented `    ---` (whose range starts at its line start,
    // #1179) is an editable code block now.
    expect(islands).toEqual([["Blockquote", "> quoted\n>\n> ---"]]);
  });

  it("agent-memory-design.md: no islands, its 2 code blocks and 7 tables are editable (spec §3, §9; #1172 Unit 4; #1458)", () => {
    const p = parseMarkdownToPm(agentMemory, schema);
    const counts: Record<string, number> = {};
    for (const b of p.blocks) if (!b.editable) counts[b.kind] = (counts[b.kind] ?? 0) + 1;
    expect(counts).toEqual({});
    expect(p.blocks.filter((b) => b.kind === "FencedCode" && b.editable)).toHaveLength(2);
    expect(p.blocks.filter((b) => b.kind === "Table" && b.editable)).toHaveLength(7);
  });
});

// ---------------------------------------------------------------------------
// 4. LENS: adversarial byte-fidelity fuzz (verify round, 2026-10-02).
//
// A second generator over construct INTERACTIONS the build did not model:
// escapes adjacent to emphasis, link labels with brackets/backticks/marks,
// emphasis spanning soft and hard breaks, rules immediately after lists /
// blockquotes / HTML blocks with a one-newline gap, setext underlines of every
// shape, tabs, NBSP, astral characters (surrogate pairs), entity references,
// autolinks, whitespace-only gap lines, trailing whitespace at EOF, no trailing
// newline, CR-only and CRLF line endings, a BOM. Every doc runs I1–I6, plus:
//
//   I7  DIRTY path, any syntax character: inserting one of SYNTAX_TOKENS at
//       ANY offset of a non-code text run (start, middle, end) re-serializes to
//       bytes that reparse as ONE block with the same fingerprint. Plain
//       spaces/tabs are left out on purpose: mdast drops them at a line edge
//       (the #436 class the spec keeps as islands on load), which is not
//       structure.
//   I8  CROSS-BLOCK isolation: for every I6/I7 edit, `serializeDocument`'s
//       output equals the source outside the edited block's own [from, to) —
//       the leading bytes, every other block, every gap and the trailing bytes
//       are byte-identical. A user edit in one block never changes another.
//       #1455: and the edited block's new bytes reload, in the document, as
//       an editable block equal to the edited node (`crossBlockFailure`).
// ---------------------------------------------------------------------------
const LENS_WORDS = ["alpha", "beta", "gamma", "spec", "review", "memory", "policy", "x", "y"];

function lensInline(rng: Rng): string {
  switch (rng.int(0, 95)) {
    // escapes adjacent to emphasis
    case 0:
      return "\\*a*";
    case 1:
      return "*a\\*";
    case 2:
      return "\\**b**";
    case 3:
      return "**a\\**";
    case 4:
      return "\\_x_";
    case 5:
      return "a\\_b_";
    case 6:
      return "*a*\\*";
    case 7:
      return "\\\\*a*";
    case 8:
      return "*\\*a*";
    case 9:
      return "*a\\\\*";
    case 10:
      return "_\\_a_";
    case 11:
      return "\\*\\*";
    // link labels with brackets / backticks / marks / escapes / titles
    case 12:
      return "[a [b] c](u)";
    case 13:
      return "[`c`](u)";
    case 14:
      return "[a\\]b](u)";
    case 15:
      return "[a*b*](u)";
    case 16:
      return "[a_b_c](u)";
    case 17:
      return "[_x_](u)";
    case 18:
      return '[x](u "t")';
    case 19:
      return "[x](<u v>)";
    case 20:
      return "[](u)";
    case 21:
      return "[a\\_b](u)";
    case 22:
      return "[a**b**](u)";
    case 23:
      return "[x_](u)";
    case 24:
      return "[_x](u)";
    case 25:
      return "[a `b_c` d](u)";
    case 26:
      return "[a[b](u)";
    case 27:
      return "[😀_a_](u)";
    case 28:
      return "[x_y z_w](u)";
    // emphasis spanning soft / hard breaks
    case 29:
      return "*a\nb*";
    case 30:
      return "**a\n5. b**";
    case 31:
      return "*a\n#x b*";
    case 32:
      return "_a\nb_";
    case 33:
      return "*a  \nb*";
    case 34:
      return "**a\\\nb**";
    case 35:
      return "*a\n1. b*";
    case 36:
      return "_a\n# b_";
    // autolinks and bare urls
    case 37:
      return "<https://x.y>";
    case 38:
      return "<mailto:a@b.c>";
    case 39:
      return "<a@b.c>";
    case 40:
      return "www.example.com";
    case 41:
      return "https://x_y.z/a_b";
    case 42:
      return "<http://x>_y";
    case 43:
      return "<https://x.y/_a_>";
    // entity references
    case 44:
      return "&amp;";
    case 45:
      return "&lt;x";
    case 46:
      return "&#x20;";
    case 47:
      return "&#65;";
    case 48:
      return "&nbsp;";
    case 49:
      return "&notanentity;";
    case 50:
      return "AT&T";
    case 51:
      return "a & b";
    case 52:
      return "&";
    case 53:
      return "&#x1F600;";
    // NBSP, astral, combining
    case 54:
      return "a b";
    case 55:
      return " a";
    case 56:
      return "* a*";
    case 57:
      return "_a _";
    case 58:
      return "a _b_";
    case 59:
      return "😀";
    case 60:
      return "a😀b";
    case 61:
      return "*😀*";
    case 62:
      return "_😀_x";
    case 63:
      return "😀_a_";
    case 64:
      return "[😀](u)";
    case 65:
      return "𝔘𝔫𝔦";
    case 66:
      return "👨‍👩‍👧";
    case 67:
      return "é";
    case 68:
      return "😀*a*";
    case 69:
      return "a_😀_";
    // tabs mid-line
    case 70:
      return "a\tb";
    // bare delimiter characters
    case 71:
      return "2 * 3";
    case 72:
      return "a*b";
    case 73:
      return "a_b";
    case 74:
      return "*";
    case 75:
      return "_";
    case 76:
      return "**";
    case 77:
      return "a * b * c";
    // backticks
    case 78:
      return "`";
    case 79:
      return "``a``";
    case 80:
      return "`a``b`";
    case 81:
      return "`  a  `";
    // brackets / images / html-ish / misc
    case 82:
      return "[x]";
    case 83:
      return "[x][y]";
    case 84:
      return "![i](s)";
    case 85:
      return "[![i](s)](u)";
    case 86:
      return "<!-- note -->";
    case 87:
      return "a <b";
    case 88:
      return "a > b";
    case 89:
      return "~~a~~";
    case 90:
      return "~a~";
    case 91:
      return "|a|b|";
    case 92:
      return "\\";
    case 93:
      return "\\a";
    case 94:
      return marker(rng.chance(0.5));
    default:
      return rng.pick(LENS_WORDS);
  }
}

function lensContinuation(rng: Rng): string {
  switch (rng.int(0, 30)) {
    case 0:
      return "\t";
    case 1:
      return " ";
    case 2:
      return rng.pick([" ", "  ", "   ", "    "]);
    case 3:
      return rng.pick(["=", "==", "= = ="]);
    case 4:
      return rng.pick(["---", "***", "___", "- - -", "* * *", "--", "-"]);
    case 5:
      return rng.pick(["> ", ">", "- ", "+ ", "* "]);
    case 6:
      return rng.pick(["#", "# ", "#x", "#707", "##x", "#\t", "#😀"]);
    case 7:
      return `${rng.pick(["1", "01", "0", "5", "10", "1234567890", "12345678901"])}${rng.pick([".", ")"])} `;
    case 8:
      return rng.pick(["\\", "\\#x", "\\5. ", "\\- "]);
    case 9:
      return `${marker(rng.chance(0.5))}`;
    case 10:
      return "&#x20;";
    case 11:
      return rng.pick(["😀", "😀 ", "😀5. "]);
    case 12:
      return rng.pick(["|", "| a |", "```", "~~~", "<div>", "<!--", "[x]: u", "[x]:"]);
    default:
      return "";
  }
}

function lensParagraph(rng: Rng): string {
  const lineCount = rng.int(1, 4);
  let out = rng.chance(0.1) ? rng.pick(["#330 ", "#x ", "5. ", "\t", " ", "😀 "]) : "";
  for (let i = 0; i < lineCount; i++) {
    if (i > 0) {
      out += rng.pick(["\n", "\n", "\n", "  \n", "\\\n", " \n", "\t\n", " \n", "   \n", "\\\\\n"]);
      out += lensContinuation(rng);
    }
    const n = rng.int(1, 4);
    const segs: string[] = [];
    for (let k = 0; k < n; k++) segs.push(lensInline(rng));
    out += segs.join(rng.chance(0.1) ? "" : " ");
  }
  if (rng.chance(0.15)) out += rng.pick(["  ", "   ", "\t", " ", " ", "\\"]);
  return out;
}

function lensBlock(rng: Rng): string {
  const rule = () => rng.pick(RULE_VARIANTS);
  switch (rng.int(0, 27)) {
    case 0:
      return rule();
    // rules immediately after lists / blockquotes / HTML blocks
    case 1:
      return `${rng.pick(["- a", "* a", "+ a", "1. a", "1) a", "- a\n- b", "-\ta"])}\n${rule()}`;
    case 2:
      return `${rng.pick(["> q", "> q\n> r", "> q\n>", "> **q**"])}\n${rule()}`;
    case 3:
      return `${rng.pick([marker(false), "<div>\n</div>", "<!-- note -->", "<!--\nnote\n-->"])}\n${rule()}`;
    case 4:
      return `${rng.pick(["- a", "> q"])}\n${rng.pick(["> ***", "- ---", "> - - -", "  ***"])}`;
    // setext shapes
    case 5:
      return rng.pick([
        "a\n==",
        "a\n= = =",
        "a\n---  ",
        "a\nb\n---",
        "*a*\n===",
        "a\n--",
        "   a\n   ---",
        "a\n\t---",
        "a\n    ---",
        "a\n=== b",
        "a\n---\n---",
        "a\n==\n==",
        "**a**\n--\nb",
        "a\\\n---",
        "a  \n===",
        `a ${marker(false)}\n---`,
      ]);
    // code
    case 6:
      return rng.pick(["    ---", "\t---", "    a", "\ta", "```\n---\n```", "~~~\n***\n~~~", "````md\n```\n````"]);
    case 7:
      return "| a | b |\n| - | - |\n| 1 | 2 |";
    case 8:
      return rng.pick(["# a #", "#\ta", "# a\t", "#", "# 😀", "## *a\nb*", "# a", "###### x ######"]);
    case 9:
      return rng.pick(["- a\n  5. b", "-\ta\n-\tb", "1. a\n\n   5. b", "* a\n\n  * b", "- [x_y](u)\n- `c`", "- a\n  ---", "- a\n\n  ---"]);
    case 10:
      return rng.pick(["> a\n5. b", "> a\n> 5. b", "> #x", "> a\n#x b", ">\ta", "> a\n>\n> 5. b", "> *a\n> b*"]);
    case 11:
      return marker(rng.chance(0.5));
    case 12:
      return `${marker(false)}\n${rule()}\n${marker(true)}`;
    case 13:
      return rng.pick(["\\---", "\\***", "\\# x", "\\5. x", "\\> x", "\\- x", "\\\\---"]);
    case 14:
      return rng.pick(["---\n---", "***\n***", "- - -\n- - -", "---\n***\n___"]);
    default:
      return lensParagraph(rng);
  }
}

function generateLensDoc(seed: number): string {
  const rng = new Rng(seed);
  markerSeq = 5_000_000 + seed * 1000;
  const count = rng.int(1, 7);
  let doc = rng.chance(0.06) ? rng.pick(["\n", " ", "\n\n", "﻿", "\t"]) : "";
  for (let i = 0; i < count; i++) {
    if (i > 0) doc += rng.pick(["\n\n", "\n\n", "\n\n", "\n", "\n \n", "\n\t\n", "\n\n\n", "\n  \n  \n", "\n \n"]);
    doc += lensBlock(rng);
  }
  doc += rng.pick(["", "", "\n", "\n", "\n\n", "  ", "\n  ", "\n\n\n", "\t\n", "\n\t", " \n"]);
  switch (rng.int(0, 19)) {
    case 0:
    case 1:
      return doc.replace(/\n/g, "\r\n");
    case 2:
      return doc.replace(/\n/g, "\r");
    default:
      return doc;
  }
}

/** Every PM position inside (and at the edges of) a non-code text run within top-level block `index`. */
function textPositions(doc: PMNode, index: number): number[] {
  const start = posOfChild(doc, index);
  const end = start + doc.child(index).nodeSize;
  const out: number[] = [];
  doc.nodesBetween(start, end, (node, pos) => {
    if (!node.isText) return true;
    if (hasCode(node.marks)) return false;
    const text = node.text ?? "";
    for (let k = 0; k <= text.length; k++) {
      // Never between the two halves of a surrogate pair: no input method puts a caret there.
      if (k > 0 && k < text.length && /[\ud800-\udbff]/.test(text[k - 1]!) && /[\udc00-\udfff]/.test(text[k]!)) continue;
      out.push(pos + k);
    }
    return false;
  });
  return out;
}

/** True when `pos` sits strictly inside a line of its text run: a non-whitespace character on both sides. A typed/pasted soft "\n" only ever lands there (Enter splits the block, Shift+Enter is a hardBreak node); a "\n" at a line edge would be mdast-insignificant whitespace, not structure. */
function isMidLine(doc: PMNode, pos: number): boolean {
  const $pos = doc.resolve(pos);
  const before = $pos.nodeBefore;
  const after = $pos.nodeAfter;
  if (before === null || after === null || !before.isText || !after.isText) return false;
  const prev = (before.text ?? "").slice(-1);
  const next = (after.text ?? "").charAt(0);
  return prev !== "" && next !== "" && !/\s/.test(prev) && !/\s/.test(next);
}

const SYNTAX_TOKENS = [
  "*",
  "**",
  "_",
  "__",
  "\\",
  "`",
  "[",
  "]",
  "[x](u)",
  "&",
  "&amp;",
  "<",
  ">",
  "#",
  "~",
  "|",
  "!",
  "😀",
  " ",
  "é",
  "é",
  "1.",
  "1. ",
  "-",
  "- ",
  "+",
  "=",
  "===",
  "---",
  "***",
  "\n",
  "\n5. ",
  "\n# ",
  "\n---",
  "\n===",
  "\n> ",
  "\n- ",
  "<!--",
  "-->",
  "(",
  ")",
  '"',
  "'",
  ":",
  "\t",
] as const;

const lensExercised = { syntaxInserts: 0, syntaxStrict: 0, crossBlockChecks: 0, markStrict: 0, markWeak: 0 };

/** Concatenated text of every text leaf under `node`. */
function plainTextOf(node: PMNode): string {
  let out = "";
  node.descendants((n) => {
    if (n.isText) out += n.text ?? "";
  });
  return out;
}

/**
 * PRE-EXISTING serializer classes, reproduced byte-for-byte with origin/main's
 * `pm-block-serialize.ts` during this verify round (so not #760's to fix; filed
 * as notes). An edit that lands in one of them gets the weaker "one block +
 * markers intact" check instead of the fingerprint:
 *   - narrowed `_` escaping decides per text node, blind to the mark delimiter
 *     that follows/precedes the node (`a _b_ c` + typed `_` after "b" →
 *     `a _b__ c`, one `_` falls out of the emphasis);
 *   - a backslash typed before a delimiter is not doubled (`*a*` + `\` before
 *     the closing `*` → `*a\*`, the emphasis is swallowed; `*a\\*` + `_` →
 *     `*a\_*`, the literal backslash is lost);
 *   - mdast-util-to-markdown's `_`/`*` attention encoding classifies the
 *     adjacent UTF-16 code unit, so an astral character or NBSP touching a
 *     delimiter is split/encoded (`a _b_ c` + 😀 before `_b_` →
 *     `a \ud83d&#xDE00;_&#x62;_ c`: a lone surrogate reaches the file);
 *   - a `-`/`=` run typed on a soft-wrapped continuation line of a block whose
 *     text already starts with an escaped `-` (`\---` + "\n" after the first
 *     dash → `\-\n--`, a setext underline);
 *   - a space/tab typed at a line edge is dropped by mdast on reparse (#436).
 */
function preExistingInsertClass(editedNode: PMNode, token: string, options: { arm3?: boolean } = {}): boolean {
  const text = plainTextOf(editedNode);
  if (token === "_" || token === "__" || token === "\\" || token === "😀" || token === "\u00a0") return true;
  if (/[_\\]/.test(text)) return true;
  if (/[\ud800-\udfff\u00a0]/.test(text)) return true;
  if (lineEdgeWhitespace(editedNode)) return true;
  // mdast-util-to-markdown escapes only the FIRST line-leading `-`/`=` run of a
  // text whose line 1 starts with one (`-\n--` → `\-\n--`, a setext underline).
  if (/^[-=*+]/.test(text) && /\n[ \t]*[-=*+]/.test(text)) return true;
  // #1455, arm-3 blocks only: the same class with the first `-` run on a LATER
  // line (`a\n    ---` is an arm-3 paragraph whose text is `a\n---`; a "\n"
  // typed after its first dash is written `a\n\-\n--`): two line-leading
  // runs anywhere. An arm-1 block's text never holds one (main's rule).
  if (options.arm3 === true && (text.match(/(^|\n)[ \t]*[-=*+]/g) ?? []).length >= 2) return true;
  return false;
}

/** A space or tab touching a line edge inside any textblock of `node` (start or end of the textblock, or either side of a soft "\n"). */
function lineEdgeWhitespace(node: PMNode): boolean {
  let found = false;
  const probe = (tb: PMNode): void => {
    if (!found && /(^|\n)[ \t]|[ \t](\n|$)/.test(tb.textContent)) found = true;
  };
  if (node.isTextblock) probe(node);
  node.descendants((n) => {
    if (n.isTextblock) probe(n);
    return !found;
  });
  return found;
}

/** `a` and `b` as JSON without the `ignored` attribute keys (and `equalIgnoring`'s own). */
function equalWithout(a: PMNode, b: PMNode, ignored: readonly string[]): boolean {
  const drop = new Set([...ignored, LEGACY_SERIALIZATION_ATTR, "mdSoftWrapBefore"]);
  const strip = (n: PMNode): string => JSON.stringify(n.toJSON(), (key, value: unknown) => (drop.has(key) ? undefined : value));
  return strip(a) === strip(b);
}

/** `equalIgnoring`, also blind to a mark's `mdMarker` (which delimiter writes it, never what it means). */
const equalIgnoringMdMarker = (a: PMNode, b: PMNode): boolean => equalWithout(a, b, ["mdMarker"]);

/** A neighbouring block reloaded as the same block: an island's `sourceFrom` moves with the bytes before it. */
const sameNeighbour = (a: PMNode, b: PMNode): boolean => equalWithout(a, b, ["sourceFrom"]);

/**
 * I8: `serializeDocument` of `edited` equals `src` everywhere outside block
 * `i`'s own range, and (#1455) the edited block's new bytes mean the edited
 * block IN THE DOCUMENT: the whole output re-parsed (`parseMarkdownToPm`) has
 * the same blocks, and block `i` is editable on reload and equal
 * (`equalIgnoring`) to the edited node. The splice is the intended writer of
 * a dirty block for every arm, so main's `middle === serializeBlockNode(edited)`
 * no longer describes the bytes; their meaning in document context does.
 *
 * Relaxations, each for bytes that are exactly the whole-block serialization
 * W (`pm-block-serialize.ts` is unchanged from origin/main, so W is main's
 * own dirty-block write) and each reproduced on an arm-1 block this round:
 *   - `strict` false: the caller's PRE-EXISTING serializer classes
 *     (`preExistingInsertClass` / `preExistingMarkClass`): W cannot mean the
 *     edited block there either. For an arm-1/arm-2 block W is byte-for-byte
 *     main's write, so main's form (`middle === W`) is the check; an arm-3
 *     block was an island on main, so its W must still leave every OTHER
 *     block meaning what it meant (its container geometry can differ from
 *     the source's and absorb a neighbour), while W itself may reload as
 *     several blocks or an island (the class's own loss, proven on arm 1);
 *   - a heading whose text holds a typed newline: W is a setext heading,
 *     which absorbs a paragraph line directly before it (`para\n## ab` +
 *     "\n" in the heading reloads as one setext heading on main too);
 *   - a mark's `mdMarker` alone differs: D6 grouping writes an adjacent
 *     `_x_` as `*x*` (same emphasis, another delimiter).
 * Bytes other than W (the splice's) always get the full check.
 */
function crossBlockFailure(src: string, parse: ParseResult, edited: PMNode, i: number, what: string, strict: boolean): string | null {
  const b = parse.blocks[i]!;
  let out: string;
  try {
    out = serializeDocument(parse, edited);
  } catch (e) {
    return `block ${i} ${what}: serializeDocument threw ${String(e)}`;
  }
  lensExercised.crossBlockChecks += 1;
  const head = src.slice(0, b.from);
  const tail = src.slice(b.to);
  if (!out.startsWith(head)) {
    return `block ${i} ${what}: bytes BEFORE the edited block changed: ${JSON.stringify(out.slice(0, b.from))} !== ${JSON.stringify(head)}`;
  }
  if (!out.endsWith(tail) || out.length < head.length + tail.length) {
    return `block ${i} ${what}: bytes AFTER the edited block changed: ${JSON.stringify(out.slice(-tail.length))} !== ${JSON.stringify(tail)}`;
  }
  const middle = out.slice(head.length, out.length - tail.length);
  const editedNode = edited.child(i);
  const isW = middle === serializeBlockNode(editedNode);
  if (isW && editedNode.type.name === "heading" && editedNode.textContent.includes("\n")) return null;
  if (isW && !strict && b.reprojected !== true) return null;
  let back: ParseResult;
  try {
    back = parseMarkdownToPm(out, schema);
  } catch (e) {
    return `block ${i} ${what}: reload threw ${String(e)}`;
  }
  if (isW && !strict) {
    // Arm 3 only (arm 1/2 returned above): the neighbours, aligned from each end.
    const n = edited.childCount;
    const k = back.doc.childCount;
    if (k < n) return `block ${i} ${what}: the output reloads as ${k} blocks, not ${n}: a neighbouring block was absorbed: ${JSON.stringify(middle)}`;
    for (let j = 0; j < i; j++) {
      if (!sameNeighbour(back.doc.child(j), edited.child(j))) return `block ${i} ${what}: block ${j} before it changed meaning on reload: ${JSON.stringify(middle)}`;
    }
    for (let j = 1; j < n - i; j++) {
      if (!sameNeighbour(back.doc.child(k - j), edited.child(n - j))) return `block ${i} ${what}: block ${n - j} after it changed meaning on reload: ${JSON.stringify(middle)}`;
    }
    return null;
  }
  if (back.blocks.length !== parse.blocks.length || back.doc.childCount !== edited.childCount) {
    return `block ${i} ${what}: the output reloads as ${back.blocks.length} blocks, not ${parse.blocks.length}: ${JSON.stringify(middle)}`;
  }
  if (!back.blocks[i]!.editable) {
    return `block ${i} ${what}: the edited block reloads as an island: ${JSON.stringify(middle)}`;
  }
  const reloaded = back.doc.child(i);
  if (equalIgnoring(reloaded, editedNode)) return null;
  if (isW && equalIgnoringMdMarker(reloaded, editedNode)) return null;
  return `block ${i} ${what}: the edited block's bytes do not re-project to the edited node in the document: ${JSON.stringify(middle)}`;
}

/** I7 (+ I8): syntax-token inserts at arbitrary text offsets. `choose` picks (pos, token) pairs per block. */
function checkSyntaxInserts(
  src: string,
  parse: ParseResult,
  choose: (positions: number[]) => Array<{ pos: number; token: string }>
): string[] {
  const failures: string[] = [];
  if (parse.doc.childCount !== parse.blocks.length) return failures;
  parse.blocks.forEach((b, i) => {
    if (!b.editable) return;
    const positions = textPositions(parse.doc, i);
    if (positions.length === 0) return;
    for (const { pos, token } of choose(positions)) {
      if ((token.startsWith("\n") || token === "\t") && !isMidLine(parse.doc, pos)) continue;
      // Pre-existing (identical bytes at origin/main, found at lens seed 101539
      // in the 3000-seed round): a typed `<!--` is written `\<!--`, which the
      // comment scanner (findCommentRegions, no escape awareness) pairs with a
      // later REAL marker's `-->`, so the envelope "moves" for this check and
      // the chip is not found on reload (bytes intact; the block becomes an
      // island). Not a serializer question — skipped when a marker follows.
      if (token === "<!--" && markersOf(src.slice(b.from, b.to)).length > 0) continue;
      const state = EditorState.create({ schema, doc: parse.doc });
      const editedDoc = state.apply(state.tr.insertText(token, pos)).doc;
      if (editedDoc.childCount !== parse.doc.childCount) continue; // PM split/joined blocks: not a serializer question
      const editedNode = editedDoc.child(i);
      lensExercised.syntaxInserts += 1;
      const what = `token ${JSON.stringify(token)} at ${pos} (slice ${JSON.stringify(src.slice(b.from, b.to))})`;
      let out: string;
      try {
        out = serializeBlockNode(editedNode);
      } catch (e) {
        failures.push(`block ${i} ${what}: serialize threw ${String(e)}`);
        continue;
      }
      const root = fromMarkdown(out, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
      const strict = !preExistingInsertClass(editedNode, token, { arm3: b.reprojected === true });
      if (strict) lensExercised.syntaxStrict += 1;
      if (strict && root.children.length !== 1) {
        failures.push(`block ${i} ${what}: reparse has ${root.children.length} blocks: ${JSON.stringify(out)}`);
      } else if (strict && fingerprintPm(editedNode).join("\u0001") !== fingerprintMdast(root, out).join("\u0001")) {
        failures.push(`block ${i} ${what}: reparse fingerprint differs: ${JSON.stringify(out)}`);
      } else if (JSON.stringify(markersOf(out).map((m) => m.text)) !== JSON.stringify(markersOf(src.slice(b.from, b.to)).map((m) => m.text))) {
        failures.push(`block ${i} ${what}: a marker envelope changed: ${JSON.stringify(out)}`);
      }
      const cross = crossBlockFailure(src, parse, editedDoc, i, what, strict);
      if (cross !== null) failures.push(cross);
    }
  });
  return failures;
}

/**
 * I9 (D6 mark grouping on the dirty path): bold/italic `addMark` over a random
 * range of a block. Strict (fingerprint) unless the range is one of the
 * classes the spec's property test already names as pre-existing — a partial
 * overlap with an existing bold/italic/link span, an edge on whitespace, an
 * atom or a hard break, a same-type span touching the new one — or one of
 * `preExistingInsertClass`'s text classes. Those get the weaker check.
 */
function checkMarkApplications(
  src: string,
  parse: ParseResult,
  choose: (positions: number[]) => Array<{ from: number; to: number; markName: "bold" | "italic" }>
): string[] {
  const failures: string[] = [];
  if (parse.doc.childCount !== parse.blocks.length) return failures;
  parse.blocks.forEach((b, i) => {
    if (!b.editable) return;
    const positions = textPositions(parse.doc, i);
    if (positions.length < 2) return;
    for (const { from, to, markName } of choose(positions)) {
      if (from >= to) continue;
      const mark = schema.marks[markName]!.create(markName === "bold" ? { mdMarker: "**" } : { mdMarker: "*" });
      const state = EditorState.create({ schema, doc: parse.doc });
      const editedDoc = state.apply(state.tr.addMark(from, to, mark)).doc;
      const editedNode = editedDoc.child(i);
      const what = `${markName}[${from},${to}) (slice ${JSON.stringify(src.slice(b.from, b.to))})`;
      let out: string;
      try {
        out = serializeBlockNode(editedNode);
      } catch (e) {
        failures.push(`block ${i} ${what}: serialize threw ${String(e)}`);
        continue;
      }
      const strict = !preExistingMarkClass(parse.doc, from, to, mark, editedNode);
      if (strict) lensExercised.markStrict += 1;
      else lensExercised.markWeak += 1;
      const root = fromMarkdown(out, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
      if (strict && root.children.length !== 1) {
        failures.push(`block ${i} ${what}: reparse has ${root.children.length} blocks: ${JSON.stringify(out)}`);
      } else if (strict && fingerprintPm(editedNode).join("\u0001") !== fingerprintMdast(root, out).join("\u0001")) {
        failures.push(`block ${i} ${what}: reparse fingerprint differs: ${JSON.stringify(out)}`);
      } else if (JSON.stringify(markersOf(out).map((m) => m.text)) !== JSON.stringify(markersOf(src.slice(b.from, b.to)).map((m) => m.text))) {
        failures.push(`block ${i} ${what}: a marker envelope changed: ${JSON.stringify(out)}`);
      }
      const cross = crossBlockFailure(src, parse, editedDoc, i, what, strict);
      if (cross !== null) failures.push(cross);
    }
  });
  return failures;
}

function preExistingMarkClass(doc: PMNode, from: number, to: number, mark: Mark, editedNode: PMNode): boolean {
  const text = plainTextOf(editedNode);
  if (/[_\\\u00a0]/.test(text)) return true;
  if (lineEdgeWhitespace(editedNode)) return true;
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  const edgeChar = (ch: string | undefined) => ch === undefined || /\s/.test(ch) || /[\ud800-\udfff]/.test(ch);
  const before = $from.nodeBefore;
  const after = $to.nodeAfter;
  const firstIn = $from.nodeAfter;
  const lastIn = $to.nodeBefore;
  // An edge on whitespace / an atom / a hard break / an astral character (the surrogate-split class, see FINDING-1).
  if (firstIn === null || !firstIn.isText || edgeChar((firstIn.text ?? "").charAt(0))) return true;
  if (lastIn === null || !lastIn.isText || edgeChar((lastIn.text ?? "").slice(-1))) return true;
  if (before !== null && (!before.isText || edgeChar((before.text ?? "").slice(-1)))) return true;
  if (after !== null && (!after.isText || edgeChar((after.text ?? "").charAt(0)))) return true;
  // A same-type span touching the new one, or a partial overlap with any bold/italic/link span.
  const outer = new Set(["bold", "italic", "link"]);
  if (before !== null && mark.type.isInSet(before.marks)) return true;
  if (after !== null && mark.type.isInSet(after.marks)) return true;
  // Pre-existing (identical bytes at origin/main, lens seeds 102069/102958 in
  // the 3000-seed round): a bold/italic run that TOUCHES a span of the other
  // type with no character between them — `*a*` + bold over the next char →
  // `*a***x**`, which CommonMark reads as one `***` run. Same with D6 or the
  // old grouping; the delimiter adjacency is the library's, not the grouping's.
  const attention = (m: Mark) => m.type.name === "bold" || m.type.name === "italic";
  if (before !== null && before.marks.some(attention)) return true;
  if (after !== null && after.marks.some(attention)) return true;
  // Pre-existing (identical with a canonical `a` code span in place of the
  // `` ``a`` `` that kept these blocks islands until #1456, lens seeds
  // 100382/100783): a bold/italic run applied ACROSS a hard break whose
  // neighbouring emphasis then touches the run's delimiters reads back with
  // the delimiters paired differently. The grouping around the break is the
  // serializer's, not the code span's.
  let spansBreak = false;
  doc.nodesBetween(from, to, (n) => {
    if (n.type.name === "hardBreak") spansBreak = true;
    return !spansBreak;
  });
  if (spansBreak) return true;
  const insideMarks = new Set<string>();
  doc.nodesBetween(from, to, (n) => {
    if (n.isText) for (const m of n.marks) if (outer.has(m.type.name)) insideMarks.add(m.type.name + JSON.stringify(m.attrs));
    return true;
  });
  for (const key of insideMarks) {
    const continuesBefore = before !== null && before.marks.some((m) => m.type.name + JSON.stringify(m.attrs) === key);
    const continuesAfter = after !== null && after.marks.some((m) => m.type.name + JSON.stringify(m.attrs) === key);
    if (continuesBefore || continuesAfter) return true;
  }
  return false;
}

const LENS_SEEDS = Array.from({ length: Number(process.env["DM_760_LENS_SEEDS"] ?? 1100) }, (_, i) => 100_000 + i);
const lensGenerated = LENS_SEEDS.map((seed) => ({ seed, src: generateLensDoc(seed) }));

const LENS_SINGLE_SOURCES: string[] = [
  "😀_a_",
  "a_😀_",
  "😀*a*",
  "[😀_a_](u)",
  " _a_",
  "a _b_ c",
  "\\*a*",
  "*a\\*",
  "\\_x_",
  "*a\nb*",
  "**a\n5. b**",
  "*a\n1. b*",
  "[a [b] c](u)",
  "[`c`](u)",
  "[a*b*](u)",
  "[a_b_c](u)",
  "[x_y z_w](u)",
  "<https://x.y>",
  "<a@b.c>",
  "&amp;",
  "AT&T",
  "a\tb",
  "a\n\tb",
  "- a\n---",
  "- a\n***",
  "- a\n- - -",
  "* a\n* * *",
  "1. a\n---",
  "> q\n---",
  "> q\n***",
  "a\n==",
  "a\n= = =",
  "*a*\n===",
  "a\n--",
  "a\n---\n---",
  "---\n---",
  "- - -\n- - -",
  "\\---",
  "\\***",
  "a  ",
  "a\n",
  "a\n\n",
  "a\n  ",
  "a\t\n",
  "﻿a\n\n---\n",
  "a\rb\r---\r",
  "a\n \nb",
  "a\n \nb",
  "a\n\t\nb",
];

describe("#760 verify LENS — adversarial byte-fidelity fuzz (1100 seeds + singles)", () => {
  const lensNamed: Array<{ name: string; src: string }> = LENS_SINGLE_SOURCES.map((s) => ({
    name: `lens single ${JSON.stringify(s)}`,
    src: s,
  }));

  describe("single constructs", () => {
    for (const { name, src } of lensNamed) {
      describe(name, () => {
        const parse = parseMarkdownToPm(src, schema);
        it("I1 + I2/I3/I4", () => {
          expect(checkBlocks(src, parse)).toEqual([]);
          expect(checkNoOp(src, parse)).toEqual([]);
        });
        it("I5 + I6", () => {
          const rng = new Rng(src.length + 23);
          expect(summarize(checkLetterInserts(src, parse, (n) => rng.int(0, n - 1)))).toEqual([]);
          expect(
            summarize(
              checkLineStartInserts(parse, (positions) =>
                positions.flatMap((pos) => LINE_START_TOKENS.map((token) => ({ pos, token })))
              )
            )
          ).toEqual([]);
        });
        it("I7 + I8 every syntax token at every text offset", () => {
          expect(
            summarize(
              checkSyntaxInserts(src, parse, (positions) =>
                positions.flatMap((pos) => SYNTAX_TOKENS.map((token) => ({ pos, token })))
              )
            )
          ).toEqual([]);
        });
      });
    }
  });

  describe("seeded lens generator", () => {
    it("is deterministic and reaches the lens constructs", () => {
      expect(generateLensDoc(100_042)).toBe(generateLensDoc(100_042));
      expect(new Set(lensGenerated.map((g) => g.src)).size).toBeGreaterThan(LENS_SEEDS.length * 0.95);
      const all = lensGenerated.map((g) => g.src).join("\n\n");
      for (const probe of ["😀_a_", " ", "\\*a*", "[a [b] c](u)", "*a\nb*", "<https://x.y>", "&amp;", "\t", "\r\n", "- a\n---", "> q\n---", "a\n==", "﻿"]) {
        expect(all.includes(probe), JSON.stringify(probe)).toBe(true);
      }
    });

    it("I1 every block of every lens doc is editable-and-lossless or an exact island", () => {
      const failures = lensGenerated.flatMap(({ seed, src }) =>
        checkBlocks(src, parseMarkdownToPm(src, schema)).map((f) => `seed ${seed}: ${f}`)
      );
      expect(summarize(failures)).toEqual([]);
    });

    it("I2/I3/I4 every lens doc's no-op save is byte-identical with markers in place", () => {
      const failures = lensGenerated.flatMap(({ seed, src }) =>
        checkNoOp(src, parseMarkdownToPm(src, schema)).map((f) => `seed ${seed}: ${f}`)
      );
      expect(summarize(failures)).toEqual([]);
    });

    it("I5/I4 a one-letter edit in each editable block of every lens doc is a one-character diff", () => {
      const failures = lensGenerated.flatMap(({ seed, src }) => {
        const rng = new Rng(seed * 7919);
        return checkLetterInserts(src, parseMarkdownToPm(src, schema), (n) => rng.int(0, n - 1)).map(
          (f) => `seed ${seed}: ${f}`
        );
      });
      expect(summarize(failures)).toEqual([]);
    });

    it("I6 line-start token inserts in every lens doc keep each block's structure", () => {
      const failures = lensGenerated.flatMap(({ seed, src }) => {
        const rng = new Rng(seed * 104729);
        return checkLineStartInserts(parseMarkdownToPm(src, schema), (positions) =>
          Array.from({ length: Math.min(6, positions.length * 3) }, () => ({
            pos: rng.pick(positions),
            token: rng.pick(LINE_START_TOKENS),
          }))
        ).map((f) => `seed ${seed}: ${f}`);
      });
      expect(summarize(failures)).toEqual([]);
    });

    // I7 and I9 are the two expensive passes over the lens corpus (each tries
    // every edit against every block of every doc). As one test apiece they
    // ran 68–87 s and 44–57 s on a 2-vCPU CI runner, against the 60 s test
    // timeout. So each runs over the SAME seeds in fixed-size slices, one
    // test per slice, and a last test checks the totals the whole corpus must
    // reach. A seed's edits depend only on that seed (`new Rng(seed * …)`), so
    // slicing changes neither which docs run nor what is tried on them; and
    // the slice size is fixed, so widening with DM_760_LENS_SEEDS adds slices
    // instead of lengthening one.
    const LENS_SLICE = 100;
    const lensSlices = Array.from({ length: Math.ceil(lensGenerated.length / LENS_SLICE) }, (_, i) =>
      lensGenerated.slice(i * LENS_SLICE, (i + 1) * LENS_SLICE)
    );
    const sliceName = (slice: typeof lensGenerated): string => `seeds ${slice[0]!.seed}–${slice[slice.length - 1]!.seed}`;

    describe("I7 + I8 syntax-token inserts anywhere in every lens doc keep structure and never touch another block", () => {
      // Counted from zero for this pass alone: the single constructs above reach the same counters.
      let sliced = 0;
      beforeAll(() => {
        lensExercised.syntaxInserts = 0;
        lensExercised.crossBlockChecks = 0;
      });
      for (const slice of lensSlices) {
        it(sliceName(slice), () => {
          const failures = slice.flatMap(({ seed, src }) => {
            const rng = new Rng(seed * 15485863);
            return checkSyntaxInserts(src, parseMarkdownToPm(src, schema), (positions) =>
              Array.from({ length: 8 }, () => ({ pos: rng.pick(positions), token: rng.pick(SYNTAX_TOKENS) }))
            ).map((f) => `seed ${seed}: ${f}`);
          });
          expect(summarize(failures)).toEqual([]);
          sliced += slice.length;
        });
      }
      it("every seed ran, and the pass is not vacuous", () => {
        expect(sliced).toBe(LENS_SEEDS.length);
        expect(lensExercised.syntaxInserts).toBeGreaterThan(2000);
        expect(lensExercised.syntaxStrict).toBeGreaterThan(1000);
        expect(lensExercised.crossBlockChecks).toBeGreaterThan(2000);
      });
    });

    describe("I9 + I8 bold/italic over random ranges in every lens doc keep structure (D6) and never touch another block", () => {
      let sliced = 0;
      beforeAll(() => {
        lensExercised.markStrict = 0;
        lensExercised.markWeak = 0;
      });
      for (const slice of lensSlices) {
        it(sliceName(slice), () => {
          const failures = slice.flatMap(({ seed, src }) => {
            const rng = new Rng(seed * 32452843);
            return checkMarkApplications(src, parseMarkdownToPm(src, schema), (positions) =>
              Array.from({ length: 6 }, () => {
                const a = rng.pick(positions);
                const b = rng.pick(positions);
                return { from: Math.min(a, b), to: Math.max(a, b), markName: rng.chance(0.5) ? "bold" : "italic" };
              })
            ).map((f) => `seed ${seed}: ${f}`);
          });
          expect(summarize(failures)).toEqual([]);
          sliced += slice.length;
        });
      }
      it("every seed ran, and the pass is not vacuous", () => {
        expect(sliced).toBe(LENS_SEEDS.length);
        expect(lensExercised.markStrict).toBeGreaterThan(800);
      });
    });
  });

  // -------------------------------------------------------------------------
  // Findings of this verify round. Each `it` pins exact bytes in → bytes out.
  // -------------------------------------------------------------------------
  describe("FINDING-1 (D6 route) — bold peeled across a link and followed by an astral character writes a lone surrogate", () => {
    // mdast-util-to-markdown's attention encoding (`strong.js`/`emphasis.js`
    // → `encodeInfo`) classifies `info.after.charCodeAt(0)`: the HIGH
    // surrogate of 😀 is "a letter", so after a strong whose last inner
    // character is punctuation the library encodes that unit as `&#xD83D;`
    // and leaves the low surrogate raw. origin/main's grouping emitted
    // `**a**[**b**](u)😀…` (the `)` closes a link, no attention encoding);
    // D6 now peels the bold over the link — `**a[b](u)**` — and its closing
    // `**` sits between `)` and 😀, which is the trigger. The emoji becomes
    // `&#xD83D;` + U+DE00 on disk (U+FFFD after any UTF-8 round trip).
    it("`[a[b](u)😀_a_` with bold applied over `a` and `b` (lens seed 100645)", () => {
      const src = "[a[b](u)😀_a_";
      const parse = parseMarkdownToPm(src, schema);
      expect(parse.blocks[0]!.editable).toBe(true);
      const state = EditorState.create({ schema, doc: parse.doc });
      const bold = schema.marks.bold!.create({ mdMarker: "**" });
      // positions: 1 "[" | 2 "a" | 3 "b" (linked) | 4.. "😀_a_"
      const edited = state.apply(state.tr.addMark(2, 4, bold)).doc.child(0);
      const out = serializeBlockNode(edited);
      expect(out).not.toMatch(/&#x[dD][89a-fA-F][0-9a-fA-F]{2};/); // no surrogate code unit as a character reference
      expect(out).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/); // no lone surrogate
      // D6 declines the run next to the astral character, so the old grouping
      // stands: `)` closes the link before 😀 and no attention run touches it.
      // (`**a[b](u)**😀_a_` would not do: micromark reads 😀 as a letter, so
      // that closing `**` cannot close and the bold is lost.)
      expect(out).toBe("[**a**[**b**](u)😀_a_");
    });

    const boldAPeriod = (): string => {
      const parse = parseMarkdownToPm("a.😀", schema);
      const state = EditorState.create({ schema, doc: parse.doc });
      const bold = schema.marks.bold!.create({ mdMarker: "**" });
      return serializeBlockNode(state.apply(state.tr.addMark(1, 3, bold)).doc.child(0));
    };
    it.fails("pre-existing form of the same library defect, reachable on origin/main: `a.` bold followed by 😀 → the astral is written as a character reference", () => {
      expect(boldAPeriod()).toBe("**a.**😀");
    });
    it("#1228: `a.` bold followed by 😀 is written `**a.**&#x1F600;`, lossless, with no lone surrogate", () => {
      const out = boldAPeriod();
      expect(out).toBe("**a.**&#x1F600;");
      expect(out).not.toMatch(LONE_SURROGATE_RE);
    });
  });

  describe("pre-existing serializer classes met by the lens (reproduced identically with origin/main's serializer; notes, not #760 findings)", () => {
    const dirty = (src: string, pos: number, token: string): string => {
      const parse = parseMarkdownToPm(src, schema);
      const state = EditorState.create({ schema, doc: parse.doc });
      return serializeBlockNode(state.apply(state.tr.insertText(token, pos)).doc.child(0));
    };
    it.fails("`a _b_ c` + `_` typed after `b` → one `_` falls out of the emphasis", () => {
      expect(dirty("a _b_ c", 4, "_")).toBe("a _b\\__ c");
    });
    it.fails("`a _b_ c` + 😀 typed before `_b_` → the astral is written as a character reference", () => {
      expect(dirty("a _b_ c", 3, "😀")).toBe("a 😀_b_ c");
    });
    it("#1228: `a _b_ c` + 😀 typed before `_b_` is written `a &#x1F600;_&#x62;_ c`, with no lone surrogate", () => {
      const out = dirty("a _b_ c", 3, "😀");
      expect(out).toBe("a &#x1F600;_&#x62;_ c");
      expect(out).not.toMatch(LONE_SURROGATE_RE);
    });
    it.fails("`😀_a_` (plain text here: micromark reads 😀 as a letter) + `\\` typed before the last `_` → the backslash is consumed as an escape on reload", () => {
      expect(dirty("😀_a_", 5, "\\")).toBe("😀_a\\\\_");
    });
  });

  describe("pre-existing: a backslash typed right before `_` in PROSE is not doubled (not a #760 finding; D5's label path is checked clean here)", () => {
    // `narrowEscapeText` (pre-#760) hands `state.safe()` the text with every
    // `_` swapped for a private-use placeholder; the library doubles a
    // backslash only when ASCII punctuation follows it, sees the placeholder,
    // and leaves the `\` single — it then becomes `\_`, an escape, and the
    // typed backslash is gone on reload. Identical bytes with origin/main.
    // Inside a link LABEL (D5, `narrowLabelUnderscores`) the backslash IS
    // doubled, so #760 does not open a new route.
    const dirtyNode = (src: string, pos: number, token: string): PMNode => {
      const parse = parseMarkdownToPm(src, schema);
      const state = EditorState.create({ schema, doc: parse.doc });
      return state.apply(state.tr.insertText(token, pos)).doc.child(0);
    };
    const reparsesLossless = (node: PMNode): boolean => {
      const out = serializeBlockNode(node);
      const root = fromMarkdown(out, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
      return root.children.length === 1 && fingerprintMdast(root, out).join("\u0001") === fingerprintPm(node).join("\u0001");
    };
    it("D5 label path: `[a_b](u)` + `\\` typed between `a` and `_` round-trips (`[a\\\\\\_b](u)`)", () => {
      const node = dirtyNode("[a_b](u)", 2, "\\");
      expect(serializeBlockNode(node)).toBe("[a\\\\\\_b](u)");
      expect(reparsesLossless(node)).toBe(true);
    });
    it.fails("prose (pre-existing): `a_b` + `\\` typed between `a` and `_` → `a\\_b`, the backslash reloads as an escape", () => {
      expect(reparsesLossless(dirtyNode("a_b", 2, "\\"))).toBe(true);
    });
    it("control: before `.` (no placeholder involved) the backslash is doubled, `a.b` + `\\` → `a\\\\.b`, and round-trips", () => {
      const node = dirtyNode("a.b", 2, "\\");
      expect(serializeBlockNode(node)).toBe("a\\\\.b");
      expect(reparsesLossless(node)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Verify LENS — markers/offsets + the #738 boundary. The "markers around new
// constructs" cases are green; each "FINDING" case is red at the build
// checkpoint 7b23cfda and names the defect it reproduces.
// ---------------------------------------------------------------------------
// Issue #1228 (specs/legacy-serializer-pin-escaping-design.md, D7.2): which
// lens blocks are editable, and which are pinned to the pre-#760 serializer,
// as recorded on mdast-util-to-markdown 2.1.2. A later library version must
// make no lens block an island and pin no block that was not pinned. The
// seeds are the record's, not LENS_SEEDS, so a run widened or narrowed with
// DM_760_LENS_SEEDS still checks exactly what was recorded.
const LENS_EDITABILITY_FIXTURE = "lens-editability-2.1.2.json";

/** One letter per top-level block: E editable, P editable and pinned (legacy), I island. */
function lensEditability(src: string): string {
  const parse = parseMarkdownToPm(src, schema);
  return parse.blocks
    .map((block, i) => (!block.editable ? "I" : parse.doc.child(i).attrs[LEGACY_SERIALIZATION_ATTR] === true ? "P" : "E"))
    .join("");
}

describe("#1228: lens editability is frozen at mdast-util-to-markdown 2.1.2's", () => {
  if (RECORDING) {
    it("records the fixture (2.1.2 only)", () => {
      const seeds: Record<string, string> = {};
      for (let seed = 100_000; seed < 101_100; seed++) seeds[String(seed)] = lensEditability(generateLensDoc(seed));
      writeFrozenFixture(LENS_EDITABILITY_FIXTURE, { seeds });
    });
    return;
  }

  const fixture = readFrozenFixture<{ seeds: Record<string, string> }>(LENS_EDITABILITY_FIXTURE);

  it("the record is 2.1.2's, over the 1100 default lens seeds, and reaches pinned blocks and islands", () => {
    expect(fixture.library).toBe(FROZEN_VERSION);
    expect(Object.keys(fixture.seeds)).toHaveLength(1100);
    const all = Object.values(fixture.seeds).join("");
    expect(all).toMatch(/P/);
    expect(all).toMatch(/I/);
  });

  it("no lens block becomes an island or newly pinned (#1455: an island may become editable, nothing else changes)", () => {
    // The record predates #1455's acceptance arm 3, which turns islands whose
    // serializer bytes re-project into editable blocks (I -> E). Every other
    // difference (a new island, a new or lost pin, a block count change) is a
    // regression the record exists to catch.
    // #1456: an island a new construct unlocks (a code span written `` ``a`` ``)
    // may also be pinned (I -> P): only the pre-#760 serializer reproduces its
    // other bytes, and the pin is what keeps them. An editable block is never
    // newly pinned.
    const changed: string[] = [];
    let unlocked = 0;
    for (const [seed, recorded] of Object.entries(fixture.seeds)) {
      const actual = lensEditability(generateLensDoc(Number(seed)));
      const allowed =
        actual.length === recorded.length &&
        [...actual].every((ch, k) => ch === recorded[k] || (recorded[k] === "I" && (ch === "E" || ch === "P")));
      if (!allowed) changed.push(`seed ${seed}: recorded ${recorded}, got ${actual}`);
      for (let k = 0; k < Math.min(actual.length, recorded.length); k++) if (recorded[k] === "I" && actual[k] === "E") unlocked++;
    }
    expect(changed).toEqual([]);
    expect(unlocked).toBeGreaterThan(0);
  });
});

describe("#760 verify LENS — markers/offsets", () => {
  const MK = `<!--@draftmesh{"type":"comment","id":"lens-m1","author":"maya","payload":{"text":"note"}}-->`;
  const MK2 = `<!-- @draftmesh{"type":"comment","id":"lens-m2","author":"maya","payload":{"text":"n2"}} -->`;

  describe("markers inside, before, after and between newly editable constructs", () => {
    const sources = [
      `a ${MK}\n5. b`,
      `a\n5. b ${MK}`,
      `a ${MK}\n#707 b`,
      `a\n#707 ${MK} b`,
      `**Policy** ${MK}\n5. Under the rule\n6. Then ${MK2} more`,
      `[x_y](u) ${MK}`,
      `[draftmesh_example](u)${MK}`,
      `[x_y ${MK}](u)`,
      `*a **b** c* ${MK}`,
      `*a **b** ${MK} c*`,
      `${MK}\n---\n${MK2}`,
      `text ${MK}\n***`,
      `text ${MK}\n- - -`,
      `text ${MK}\n___`,
      `--- ${MK}`,
      `${MK} ---`,
      `p ${MK}\r\n\r\n---\r\n${MK2}\r\n`,
    ];
    for (const src of sources) {
      it(`${JSON.stringify(src)}: I1-I5 hold and every envelope keeps its bytes and offset`, () => {
        const parse = parseMarkdownToPm(src, schema);
        expect(checkBlocks(src, parse)).toEqual([]);
        expect(checkNoOp(src, parse)).toEqual([]);
        const rng = new Rng(src.length + 31);
        expect(checkLetterInserts(src, parse, (n) => rng.int(0, n - 1))).toEqual([]);
      });
    }

    it("deleting a rule between two standalone markers keeps both envelopes byte-for-byte", () => {
      const src = `p\n\n${MK}\n---\n${MK2}\n\nq\n`;
      const parse = parseMarkdownToPm(src, schema);
      const ruleIndex = parse.blocks.findIndex((b) => b.kind === "HorizontalRule");
      expect(ruleIndex).toBeGreaterThan(0);
      expect(parse.doc.child(ruleIndex).type.name).toBe("thematicBreak");
      const at = posOfChild(parse.doc, ruleIndex);
      const state = EditorState.create({ schema, doc: parse.doc });
      const out = serializeDocument(parse, state.apply(state.tr.delete(at, at + 1)).doc);
      expect(out).not.toContain("---");
      expect(markersOf(out).map((m) => m.text)).toEqual([MK, MK2]);
    });

    it("a Suggest type-over in a newly editable hard-wrapped paragraph anchors on the exact source bytes after a chip", async () => {
      const { buildTypeOverTr, suggestCapturePlugins } = await import("../../src/editor/pm/pm-suggest-capture");
      const { scanPendingRegions } = await import("../../src/editor/pm/pm-suggest-regions");
      const { snapshotRegionPayload } = await import("../../src/editor/pm/pm-suggest-payload");
      const src = `**Policy** ${MK}\n5. Under the rule, see [x_y](https://e.com/x_y).\n#707 tracks it.`;
      const parse = parseMarkdownToPm(src, schema);
      expect(parse.blocks.map((b) => b.editable)).toEqual([true]);
      let at = -1;
      parse.doc.descendants((n, pos) => {
        if (at < 0 && n.isText && (n.text ?? "").includes("tracks")) at = pos + (n.text ?? "").indexOf("tracks");
        return at < 0;
      });
      const state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
      const next = state.apply(buildTypeOverTr(state, at, at + "tracks".length, "follows")!);
      const regions = scanPendingRegions(next.doc);
      expect(regions).toHaveLength(1);
      const d = snapshotRegionPayload(next.doc, regions[0]!, parse);
      expect(d).toEqual({
        op: "replace",
        anchor: "tracks",
        replacement: "follows",
        spliceByteOffset: src.indexOf("tracks") + "tracks".length,
        blockFallback: false,
      });
    });
  });

  it("FINDING: escaped sources the pre-#760 Edit serializer itself wrote stay editable (all editable at origin/main 63e40270)", () => {
    // Before #760 the serializer escaped every line-start `#`, every ordinal
    // `D.`/`D)` at a line start and every link-label `_`, so these are the bytes
    // a DraftMesh Edit save produced. Each was one editable block at origin/main;
    // at the build checkpoint each degrades to an opaqueBlock island, because the
    // probe now compares the RELAXED rendering (`5.`, `#707`, `a_b`) against a
    // slice that holds the escaped form.
    const sources = ["a\n5\\. b", "\\#707 b", "a\n\\#707 b", "[a\\_b](u)", "x  \n7\\. b", "- a\n  5\\. b", "> a\n> \\#9 b"];
    const regressed = sources.filter((src) => {
      const p = parseMarkdownToPm(src, schema);
      return !(p.blocks.length === 1 && p.blocks[0]!.editable);
    });
    expect(regressed).toEqual([]);
  });

  it("FINDING: emptying a hard-wrapped paragraph's first line in Edit leaves the other lines' bytes and markers alone", () => {
    // The agent-memory line-342 shape: delete the `**Policy**` label in Edit.
    // The paragraph text then starts with "\n"; D4 relaxes `5.` after that
    // leading newline although it is now the paragraph's first line, the
    // reparse guard sees a list where the conservative pass has a paragraph,
    // and EVERY relaxation in the block reverts: `6\.`, `draftmesh\_storage`,
    // `\#707` land on lines the user never touched and the marker after them
    // shifts by more than the edit. (`5\.` itself is now correct; the leading
    // "\n" the empty line leaves is pre-existing and not asserted here.)
    const src = `**Policy**\n5. Under direct, see [draftmesh_example](https://x.y/z).\n6. The effective policy ${MK} is min.\n#707 tracks it.\n\nnext\n`;
    const parse = parseMarkdownToPm(src, schema);
    expect(parse.blocks.map((b) => b.editable)).toEqual([true, true]);
    let at = -1;
    parse.doc.descendants((n, pos) => {
      if (at < 0 && n.isText && n.text === "Policy") at = pos;
      return at < 0;
    });
    expect(at).toBeGreaterThan(0);
    const state = EditorState.create({ schema, doc: parse.doc });
    const out = serializeDocument(parse, state.apply(state.tr.delete(at, at + "Policy".length)).doc);
    expect(out).toContain("[draftmesh_example](https://x.y/z)");
    expect(out.endsWith(src.slice(src.indexOf("\n6. The effective")))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Narrow re-verify of the fix checkpoint (51f809eb): attacks only what the fix
// introduced — the `d6-astral-safe` retry (F1), the pre-#760 "legacy" pin
// (F2) and the `paragraphStart` guard in D4 (F3).
// ---------------------------------------------------------------------------
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const SURROGATE_REF_RE = /&#x[dD][89a-fA-F][0-9a-fA-F]{2};/;

/** The same node pinned to the pre-#760 serializer (what md-to-pm.ts builds for a legacy block). */
function legacyOf(node: PMNode): PMNode {
  return node.type.createChecked({ ...node.attrs, [LEGACY_SERIALIZATION_ATTR]: true }, node.content, node.marks);
}

function containsRule(node: PMNode): boolean {
  let found = node.type.name === "thematicBreak";
  node.descendants((n) => {
    if (n.type.name === "thematicBreak") found = true;
    return !found;
  });
  return found;
}

describe("#760 narrow re-verify — fix checkpoint 51f809eb", () => {
  const MK = `<!--@draftmesh{"type":"comment","id":"rv-m1","author":"maya","payload":{"text":"note"}}-->`;

  describe("F1: the d6-astral-safe retry never leaves damage the pre-#760 grouping would not have left", () => {
    it("over every lens doc: no lone surrogate or surrogate character reference in the D6 or the legacy output (bold/italic applications and syntax inserts)", () => {
      const failures: string[] = [];
      let astralReferences = 0;
      for (const { seed, src } of lensGenerated) {
        const parse = parseMarkdownToPm(src, schema);
        if (parse.doc.childCount !== parse.blocks.length) continue;
        const rng = new Rng(seed * 7 + 3);
        parse.blocks.forEach((b, i) => {
          if (!b.editable) return;
          const positions = textPositions(parse.doc, i);
          if (positions.length < 2) return;
          const edits: PMNode[] = [];
          for (let n = 0; n < 6; n++) {
            const a = rng.pick(positions);
            const c = rng.pick(positions);
            if (a === c) continue;
            const markName = rng.chance(0.5) ? "bold" : "italic";
            const mark = schema.marks[markName]!.create(markName === "bold" ? { mdMarker: "**" } : { mdMarker: "*" });
            const state = EditorState.create({ schema, doc: parse.doc });
            edits.push(state.apply(state.tr.addMark(Math.min(a, c), Math.max(a, c), mark)).doc.child(i));
          }
          for (let n = 0; n < 4; n++) {
            const state = EditorState.create({ schema, doc: parse.doc });
            const d = state.apply(state.tr.insertText(rng.pick(["😀", "a", ".", "*", "_"]), rng.pick(positions))).doc;
            if (d.childCount === parse.doc.childCount) edits.push(d.child(i));
          }
          for (const node of edits) {
            if (containsRule(node)) continue;
            const out = serializeBlockNode(node);
            const legacyOut = serializeBlockNode(legacyOf(node));
            for (const [path, text] of [["D6", out], ["legacy", legacyOut]] as const) {
              if (LONE_SURROGATE_RE.test(text) || SURROGATE_REF_RE.test(text)) {
                failures.push(`seed ${seed} block ${i}: ${path} ${JSON.stringify(text)}`);
              }
            }
            if (/&#x[0-9A-F]{5,6};/.test(out)) astralReferences += 1;
          }
        });
      }
      // #1228: mdast-util-to-markdown 2.2.0 writes an astral character beside
      // a delimiter run whole, as a character reference, so neither path
      // leaves the lone surrogate 2.1.2 did (`**a.**😀`). Not vacuous: the
      // lens does reach that encoding.
      expect(summarize(failures)).toEqual([]);
      expect(astralReferences).toBeGreaterThan(0);
    });

    it("single: bold peeled over a link, astral AFTER (`[a[b.](u)😀`) and astral BEFORE (`😀[a[b](u)` with a trailing `.` inside) both keep the old grouping", () => {
      const bold = schema.marks.bold!.create({ mdMarker: "**" });
      const run = (src: string, from: number, to: number): string => {
        const parse = parseMarkdownToPm(src, schema);
        expect(parse.blocks[0]!.editable).toBe(true);
        const state = EditorState.create({ schema, doc: parse.doc });
        return serializeBlockNode(state.apply(state.tr.addMark(from, to, bold)).doc.child(0));
      };
      const after = run("[a[b.](u)😀", 2, 5);
      expect(after).not.toMatch(LONE_SURROGATE_RE);
      expect(after).not.toMatch(SURROGATE_REF_RE);
      expect(fromMarkdown(after, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }).children).toHaveLength(1);
      // 😀 is 2 units: positions 1-2 "😀", 3 "[", 4 "a", 5 "b" — bold over "a" and "b" where the link is `[.b](u)`.
      const before = run("😀[.a[.b](u)", 4, 7);
      expect(before).not.toMatch(LONE_SURROGATE_RE);
      expect(before).not.toMatch(SURROGATE_REF_RE);
    });
  });

  describe("F2: a block only the pre-#760 serializer reproduces is pinned, and stays pinned through its dirty path", () => {
    const pinned = (src: string): { parse: ParseResult; node: PMNode } => {
      const parse = parseMarkdownToPm(src, schema);
      expect(parse.blocks.map((b) => b.editable)).toEqual([true]);
      const node = parse.doc.child(0);
      expect(node.attrs[LEGACY_SERIALIZATION_ATTR]).toBe(true);
      return { parse, node };
    };

    it("`a\\n5\\. b` + one letter → `a\\n5\\. bq` (the user's escape is kept)", () => {
      const { parse } = pinned("a\n5\\. b");
      const state = EditorState.create({ schema, doc: parse.doc });
      expect(serializeDocument(parse, state.apply(state.tr.insertText("q", 7)).doc)).toBe("a\n5\\. bq");
    });

    it("`**a**[**b**](u)` (same-mark spans split at a link) + one letter keeps the split grouping", () => {
      const { parse } = pinned("**a**[**b**](u)");
      const state = EditorState.create({ schema, doc: parse.doc });
      expect(serializeDocument(parse, state.apply(state.tr.insertText("q", 3)).doc)).toBe("**a**[**bq**](u)");
    });

    it("`[a\\_b](u)` and `\\#707 b` are pinned; the pin survives a JSON round trip (edit-then-undo shape)", () => {
      for (const src of ["[a\\_b](u)", "\\#707 b", "> a\n> \\#9 b", "- a\n  5\\. b"]) {
        const { parse } = pinned(src);
        const fresh = schema.nodeFromJSON(parse.doc.toJSON());
        expect(fresh.child(0).attrs[LEGACY_SERIALIZATION_ATTR]).toBe(true);
        expect(serializeDocument(parse, fresh)).toBe(src);
      }
    });

    it("Enter inside a pinned paragraph: both halves serialize to bytes that reparse as the same structure (no new island on reload)", () => {
      const { parse } = pinned("**Policy**\n5\\. Under the rule\n6\\. Then [a\\_b](u) more");
      const state = EditorState.create({ schema, doc: parse.doc });
      let at = -1;
      parse.doc.descendants((n, pos) => {
        if (at < 0 && n.isText && (n.text ?? "").includes("Then")) at = pos + (n.text ?? "").indexOf("Then");
        return at < 0;
      });
      const split = state.apply(state.tr.split(at)).doc;
      expect(split.childCount).toBe(2);
      const out = serializeDocument(parse, split);
      const reparsed = parseMarkdownToPm(out, schema);
      expect(reparsed.blocks.map((b) => b.editable)).toEqual([true, true]);
      // `.trimEnd()`: the split leaves "6. " with a trailing space, which mdast drops on reload (pre-existing #436 class, not #760).
      expect(reparsed.doc.child(0).textContent).toBe(split.child(0).textContent.trimEnd());
      expect(reparsed.doc.child(1).textContent).toBe(split.child(1).textContent);
    });

    it("a Suggest type-over in a pinned block anchors on the source bytes and the payload is a plain replace", async () => {
      const { buildTypeOverTr, suggestCapturePlugins } = await import("../../src/editor/pm/pm-suggest-capture");
      const { scanPendingRegions } = await import("../../src/editor/pm/pm-suggest-regions");
      const { snapshotRegionPayload } = await import("../../src/editor/pm/pm-suggest-payload");
      const src = `**Policy** ${MK}\n5\\. Under the rule, see [a\\_b](u).`;
      const { parse } = pinned(src);
      let at = -1;
      parse.doc.descendants((n, pos) => {
        if (at < 0 && n.isText && (n.text ?? "").includes("rule")) at = pos + (n.text ?? "").indexOf("rule");
        return at < 0;
      });
      const state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
      const next = state.apply(buildTypeOverTr(state, at, at + "rule".length, "law")!);
      const regions = scanPendingRegions(next.doc);
      expect(regions).toHaveLength(1);
      expect(snapshotRegionPayload(next.doc, regions[0]!, parse)).toEqual({
        op: "replace",
        anchor: "rule",
        replacement: "law",
        spliceByteOffset: src.indexOf("rule") + "rule".length,
        blockFallback: false,
      });
    });

    it("the lens corpus exercises pinned blocks on the dirty path (not vacuous)", () => {
      let pinnedBlocks = 0;
      for (const { src } of lensGenerated) {
        const parse = parseMarkdownToPm(src, schema);
        parse.doc.forEach((n) => {
          if (n.attrs[LEGACY_SERIALIZATION_ATTR] === true) pinnedBlocks += 1;
        });
      }
      expect(pinnedBlocks).toBeGreaterThan(0);
    });
  });

  describe("F3: emptying a paragraph's first line never reverts relaxations on lines the user did not touch", () => {
    const emptyLabel = (src: string): string => {
      const parse = parseMarkdownToPm(src, schema);
      expect(parse.blocks[0]!.editable).toBe(true);
      let at = -1;
      parse.doc.descendants((n, pos) => {
        if (at < 0 && n.isText && n.text === "Policy") at = pos;
        return at < 0;
      });
      expect(at).toBeGreaterThan(0);
      const state = EditorState.create({ schema, doc: parse.doc });
      return serializeDocument(parse, state.apply(state.tr.delete(at, at + "Policy".length)).doc);
    };

    it("soft wrap (the fixed shape): only `5.` gains its backslash", () => {
      const src = `**Policy**\n5. Under, see [a_b](u).\n6. The ${MK} policy.\n#707 x.\n`;
      expect(emptyLabel(src)).toBe(`\n5\\. Under, see [a_b](u).\n6. The ${MK} policy.\n#707 x.\n`);
    });

    it("two-space HARD break after the label: the other lines' bytes and the marker stay as they were (F3 hard-break form)", () => {
      // After the delete the paragraph is [hardBreak("  \n"), text("5. Under…")].
      // `paragraphStart` only looks at the paragraph's first TEXT child, so the
      // text after the break takes the `afterBreak` branch and `5.` is relaxed
      // although its line is now the paragraph's first (line 1 is the blank
      // "  "). The reparse guard sees a list, and every relaxation in the block
      // reverts: `[a\_b]`, `6\.`, `\#707` land on untouched lines and the
      // marker shifts by +3 beyond the edit. Bytes out at 51f809eb:
      //   "  \n5\\. Under, see [a\\_b](u).\n6\\. The <MK> policy.\n\\#707 x.\n"
      // The backslash-break form (`\\\n`) is right: its line 1 is non-blank.
      const src = `**Policy**  \n5. Under, see [a_b](u).\n6. The ${MK} policy.\n#707 x.\n`;
      const out = emptyLabel(src);
      expect(out.endsWith(src.slice(src.indexOf("\n6. The"))), JSON.stringify(out)).toBe(true);
      expect(out).toContain("[a_b](u)");
    });

    it("backslash HARD break after the label: the other lines' bytes and the marker stay as they were", () => {
      const src = `**Policy**\\\n5. Under, see [a_b](u).\n6. The ${MK} policy.\n#707 x.\n`;
      const out = emptyLabel(src);
      expect(out.endsWith(src.slice(src.indexOf("\n6. The")))).toBe(true);
      expect(out).toContain("[a_b](u)");
    });

    it("inside a blockquote: the other lines' bytes stay as they were", () => {
      const src = `> **Policy**\n> 5. Under, see [a_b](u).\n> 6. The policy.\n> #707 x.\n`;
      const out = emptyLabel(src);
      expect(out.endsWith(src.slice(src.indexOf("\n> 6. The")))).toBe(true);
      expect(out).toContain("[a_b](u)");
    });

    it.fails("pre-existing (#436/#738, not #760): label followed by a chip on the first line — the relaxed leading space lets ` <!--…-->` reload as an HTML block", () => {
      // The delete leaves [text(" "), chip, text("\n5. Under…")]. #436's
      // relaxSpaceReferences writes the lone first-line space plainly, so line
      // 1 is ` <!--@draftmesh…-->`: an HTML block (start condition 2, up to 3
      // spaces of indent) on reload. The unwrapped form has the same outcome at
      // origin/main (`Policy <MK> rest` → delete "Policy" → ` <MK> rest`
      // reloads as a CommentBlock island, identical bytes from main's
      // serializer). Here the D4 guard then also reverts `a\_b`/`6\.`, because
      // the relaxed text would reload as html + LIST while the conservative
      // text reloads as html + paragraph.
      const src = `**Policy** ${MK}\n5. Under, see [a_b](u).\n6. The policy.\n`;
      const out = emptyLabel(src);
      expect(out.endsWith(src.slice(src.indexOf("\n5. Under"))), JSON.stringify(out)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Narrow re-verify of 7e9d34c6 (widened `paragraphStart`): probes.
// ---------------------------------------------------------------------------
describe("#760 narrow re-verify — 7e9d34c6 paragraphStart widening", () => {
  const MK2 = `<!--@draftmesh{"type":"comment","id":"rv-m2","author":"maya","payload":{"text":"note"}}-->`;
  const deleteText = (src: string, needle: string): string => {
    const parse = parseMarkdownToPm(src, schema);
    expect(parse.blocks.every((b) => b.editable)).toBe(true);
    let at = -1;
    parse.doc.descendants((n, pos) => {
      if (at < 0 && n.isText && (n.text ?? "").includes(needle)) at = pos + (n.text ?? "").indexOf(needle);
      return at < 0;
    });
    expect(at).toBeGreaterThan(0);
    const state = EditorState.create({ schema, doc: parse.doc });
    return serializeDocument(parse, state.apply(state.tr.delete(at, at + needle.length)).doc);
  };
  const blockTypes = (md: string): string[] => {
    const out: string[] = [];
    parseMarkdownToPm(md, schema).doc.forEach((n) => out.push(n.type.name));
    return out;
  };

  it("(b) hash relaxation after a leading BACKSLASH break is unchanged: `\\\\\\n#707 x` stays editable and byte-identical", () => {
    const parse = parseMarkdownToPm("\\\n#707 x", schema);
    expect(parse.blocks.map((b) => b.editable)).toEqual([true]);
    expect(serializeDocument(parse, parse.doc)).toBe("\\\n#707 x");
    expect(deleteText("**Policy**  \n#707 x and [a_b](u)\n6. y", "Policy")).toBe("  \n#707 x and [a_b](u)\n6. y");
  });

  it("(c) marker-only first line after an edit: `5.` never reloads as a list (guard keeps the escape)", () => {
    const out = deleteText(`a ${MK2}\n5. x`, "a ");
    expect(blockTypes(out)).not.toContain("orderedList");
  });

  it("(c) an image or inline code first line is non-blank: `5.` stays relaxed after an edit elsewhere on that line", () => {
    expect(deleteText("q ![i](u)\n5. x", "q ")).toBe("![i](u)\n5. x");
    expect(deleteText("q `c`\n5. x", "q ")).toBe("`c`\n5. x");
  });

  it("(d) list item / blockquote: emptying the first line keeps `5\\.` only on its own line (reload as a list island is pre-existing, same at 51f809eb)", () => {
    expect(deleteText("- **Policy**\n  5. x", "Policy")).toBe("-\n  5\\. x");
    // Blockquote, backslash break: line 1 keeps a non-blank `\`, so `5.` is a continuation and every relaxation survives.
    expect(deleteText("> **Policy**\\\n> 5. x and [a_b](u)\n> 6. y", "Policy")).toBe("> \\\n> 5. x and [a_b](u)\n> 6. y");
  });

  // FINDING (minor): a BACKSLASH hard break leaves line 1 non-blank (`\`), so
  // the next line is a continuation and `5.` cannot start a list there — the
  // pre-7e9d34c6 relaxation was right (the previous checkpoint's own comment
  // says so). Counting every `break` as blank adds a backslash to the
  // untouched `5.` line, and the source `\\\n5. x` (editable at 51f809eb, the
  // relaxed output parses to the same tree) becomes a source-only island.
  it("FIXED: backslash hard break before `5.` is not a blank first line — edit keeps `5.` unescaped", () => {
    expect(deleteText("**Policy**\\\n5. Under x", "Policy")).toBe("\\\n5. Under x");
  });
  it("FIXED: `\\\\\\n5. x` is editable (it was at 51f809eb)", () => {
    const parse = parseMarkdownToPm("\\\n5. x", schema);
    expect(parse.blocks.map((b) => b.editable)).toEqual([true]);
  });
  it("the relaxed form `\\\\\\n5. x` parses to the same tree as `\\\\\\n5\\\\. x` (so 51f809eb's output was structure-correct)", async () => {
    const { chooseRelaxed } = await import("../../src/editor/pm/pm-block-serialize");
    expect(chooseRelaxed("\\\n5. x", "\\\n5\\. x")).toBe("\\\n5. x");
    expect(chooseRelaxed("> \\\n> 5. x", "> \\\n> 5\\. x")).toBe("> \\\n> 5. x");
  });
});
