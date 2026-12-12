// #1462 (one-model editor U6, spec D8): pm-node-spans.ts maps a PM position to
// its exact source offset from the original block's mdast leaves, never by
// searching the block's text.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { alignLeafOffset, blockPairing, leafSpansOf, sourceOffsetAt } from "../../src/editor/pm/pm-node-spans";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";

const CORPUS_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "golden-corpus");
const fixtureNames = readdirSync(CORPUS_DIR)
  .filter((name) => name.endsWith(".md"))
  .sort();
const schema = buildPmSchema();

const CHIP = '<!--@draftmesh{"type":"comment","id":"c-1","payload":{"text":"hi"}}-->';

/** The PM position just before the `nth` occurrence of `needle` (plus `delta` units into it) in a text node of `doc`. */
function posOf(doc: PMNode, needle: string, delta = 0, nth = 0): number {
  let seen = 0;
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (!node.isText) return true;
    const text = node.text ?? "";
    for (let i = text.indexOf(needle); i !== -1; i = text.indexOf(needle, i + 1)) {
      if (seen++ === nth) {
        found = pos + i + delta;
        return false;
      }
    }
    return true;
  });
  if (found === -1) throw new Error(`no ${JSON.stringify(needle)} in doc`);
  return found;
}

function at(source: string, needle: string, delta = 0, nth = 0): { parse: ParseResult; offset: number | null } {
  const parse = parseMarkdownToPm(source, schema);
  const r = sourceOffsetAt(parse.doc, posOf(parse.doc, needle, delta, nth), parse);
  return { parse, offset: r?.offset ?? null };
}

/** Index of U+E000 after inserting it at `pos` and serializing; null when any byte outside it moved. */
function sentinelIndex(parse: ParseResult, pos: number): number | null {
  const $p = parse.doc.resolve(pos);
  if (!$p.parent.inlineContent) return null;
  const tr = EditorState.create({ schema, doc: parse.doc }).tr.insert(pos, schema.text("", $p.marks()));
  const out = serializeDocument(parse, tr.doc);
  const idx = out.indexOf("");
  if (idx < 0) return null;
  if (out.slice(0, idx) !== parse.source.slice(0, idx) || out.slice(idx + 1) !== parse.source.slice(idx)) return null;
  return idx;
}

describe("sourceOffsetAt over the golden corpus", () => {
  it("equals the buildPmWithSpans offset inside every text node whose span is its text", () => {
    let checked = 0;
    for (const name of fixtureNames) {
      const source = readFileSync(path.join(CORPUS_DIR, name), "utf8");
      const parse = parseMarkdownToPm(source, schema);
      const built = buildPmWithSpans(source, schema);
      if (!built.doc.eq(parse.doc)) continue;
      const mismatches: string[] = [];
      built.doc.descendants((node, pos, parent) => {
        if (!node.isText || parent?.type.name === "codeBlock") return true;
        const span = built.spans.get(node);
        if (span === undefined || source.slice(span.from, span.to) !== node.text) return true;
        for (let local = 1; local < node.text!.length; local++) {
          const got = sourceOffsetAt(parse.doc, pos + local, parse)?.offset ?? null;
          checked++;
          if (got !== span.from + local) mismatches.push(`${name}@${pos + local}: ${got} != ${span.from + local}`);
        }
        return true;
      });
      expect(mismatches.slice(0, 5)).toEqual([]);
    }
    expect(checked).toBeGreaterThan(10_000);
  });

  it("lands where a character typed there is written, wherever that moves no other byte", () => {
    let agreed = 0;
    for (const name of fixtureNames) {
      const source = readFileSync(path.join(CORPUS_DIR, name), "utf8");
      const parse = parseMarkdownToPm(source, schema);
      const step = name === "large.md" ? 5 : 1;
      const mismatches: string[] = [];
      for (let pos = 0; pos <= parse.doc.content.size; pos += step) {
        const $p = parse.doc.resolve(pos);
        // A textblock's start maps to its content start, before a leading
        // delimiter (#630), while text typed there takes the first node's marks.
        if (!$p.parent.inlineContent || $p.parent.type.name === "codeBlock" || $p.parentOffset === 0) continue;
        const mapped = sourceOffsetAt(parse.doc, pos, parse);
        if (mapped === null) continue;
        const idx = sentinelIndex(parse, pos);
        if (idx === null) continue;
        agreed++;
        if (idx !== mapped.offset) mismatches.push(`${name}@${pos}: mapped ${mapped.offset}, written at ${idx}`);
      }
      expect(mismatches.slice(0, 5)).toEqual([]);
    }
    expect(agreed).toBeGreaterThan(10_000);
  }, 120_000);
});

describe("alignLeafOffset", () => {
  it("is the identity when the bytes are the value", () => {
    expect(alignLeafOffset("hello", "hello", 3, false)).toBe(3);
  });
  it("skips a backslash before ASCII punctuation, starting the unit at the backslash", () => {
    expect(alignLeafOffset("a*b", "a\\*b", 1, false)).toBe(1);
    expect(alignLeafOffset("a*b", "a\\*b", 2, false)).toBe(3);
    expect(alignLeafOffset("a*b", "a\\*b", 3, false)).toBe(4);
  });
  it("skips the trailing whitespace, line ending and container prefix of a wrapped line", () => {
    // "admin  \n  completes" would be a hard break; one trailing space is not.
    expect(alignLeafOffset("admin\ncompletes", "admin \n  completes", 5, false)).toBe(5);
    expect(alignLeafOffset("admin\ncompletes", "admin \n  completes", 6, false)).toBe(9);
    expect(alignLeafOffset("one\ntwo", "one\n> two", 6, false)).toBe(8);
  });
  it("reads a cell's `\\|` as `|`", () => {
    expect(alignLeafOffset("a|b", "a\\|b", 2, true)).toBe(3);
  });
  it("is null for anything it cannot verify (a character reference)", () => {
    expect(alignLeafOffset("a&b", "a&amp;b", 2, false)).toBeNull();
    expect(alignLeafOffset("abc", "abd", 1, false)).toBeNull();
  });
});

describe("sourceOffsetAt", () => {
  it("maps inside an escaped leaf exactly", () => {
    const source = "Use a\\*b here.\n";
    expect(at(source, "*b").offset).toBe(source.indexOf("\\*"));
    expect(at(source, "b here", 0).offset).toBe(source.indexOf("b here"));
  });

  it("maps across a wrap in a list item and in a quote", () => {
    const list = "- admin\n  completes the task\n";
    expect(at(list, "completes", 3).offset).toBe(list.indexOf("completes") + 3);
    const quote = "> first line\n> second line\n";
    expect(at(quote, "second", 2).offset).toBe(quote.indexOf("second") + 2);
  });

  it("maps a cell's text past a `\\|`", () => {
    const source = "| a | b |\n| - | - |\n| x\\|y | z |\n";
    expect(at(source, "|y", 1).offset).toBe(source.indexOf("\\|y") + 2);
  });

  it("is null inside a leaf holding a character reference", () => {
    const source = "Fish &amp; chips.\n";
    expect(at(source, "chips").offset).toBeNull();
  });

  it("at a boundary takes the preceding leaf's end (before a closing **), and the next leaf's start with side 'after'", () => {
    const source = "Some **bold** text.\n";
    const parse = parseMarkdownToPm(source, schema);
    const pos = posOf(parse.doc, " text");
    expect(sourceOffsetAt(parse.doc, pos, parse)?.offset).toBe(source.indexOf("** text"));
    expect(sourceOffsetAt(parse.doc, pos, parse, "after")?.offset).toBe(source.indexOf(" text"));
  });

  it("inside a pending insertion maps to where the insertion starts", () => {
    const source = "Some **bold** text.\n";
    const parse = parseMarkdownToPm(source, schema);
    const pos = posOf(parse.doc, " text");
    const ins = schema.marks.suggestIns!.create();
    const doc = EditorState.create({ schema, doc: parse.doc }).tr.insert(pos, schema.text("XYZ", [ins])).doc;
    expect(sourceOffsetAt(doc, pos + 2, parse)?.offset).toBe(source.indexOf("** text"));
    expect(sourceOffsetAt(doc, pos + 3, parse)?.offset).toBe(source.indexOf("** text"));
  });

  it("right after a hard break maps past the continuation prefix (#668)", () => {
    const source = "> first\\\n> second\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(sourceOffsetAt(parse.doc, posOf(parse.doc, "second"), parse)?.offset).toBe(source.indexOf("second"));
  });

  it("at a heading's start maps to its first inline, not its `#`", () => {
    const source = "## Title here\n";
    expect(at(source, "Title").offset).toBe(source.indexOf("Title"));
  });

  it("maps around the chip of a marker-only block from its comment region", () => {
    const source = `Intro.\n\n${CHIP}\n\nOutro.\n`;
    const parse = parseMarkdownToPm(source, schema);
    const block = parse.blocks[1]!;
    const top = parse.doc.child(1);
    expect(top.childCount).toBe(1);
    expect(top.child(0).type.name).toBe("markerChip");
    expect(blockPairing(top, source.slice(block.from, block.to))).not.toBeNull();
    const chipFrom = source.indexOf(CHIP);
    expect(leafSpansOf(parse, 1, 0)?.leaves.map((l) => [l.from, l.to])).toEqual([[chipFrom, chipFrom + CHIP.length]]);
    let topPos = 0;
    for (let i = 0; i < 1; i++) topPos += parse.doc.child(i).nodeSize;
    expect(sourceOffsetAt(parse.doc, topPos + 1, parse)?.offset).toBe(chipFrom);
    expect(sourceOffsetAt(parse.doc, topPos + 2, parse)?.offset).toBe(chipFrom + CHIP.length);
  });

  it("refuses a live textblock whose real text no longer matches its original (the guard)", () => {
    const source = "alpha beta\n";
    const parse = parseMarkdownToPm(source, schema);
    const pos = posOf(parse.doc, "beta");
    const edited = EditorState.create({ schema, doc: parse.doc }).tr.insertText("Q", 1).doc;
    expect(sourceOffsetAt(edited, pos + 1, parse)).toBeNull();
    // A pending insertion or a pending deletion keeps the real text the same.
    const del = schema.marks.suggestDel!.create();
    const marked = EditorState.create({ schema, doc: parse.doc }).tr.addMark(1, 3, del).doc;
    expect(sourceOffsetAt(marked, pos, parse)?.offset).toBe(source.indexOf("beta"));
  });
});
