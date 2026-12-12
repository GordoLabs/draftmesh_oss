// @vitest-environment jsdom

// #1456 (one-model editor U3.1): edits beside and inside the four constructs
// (autolink literal/angle, strike, htmlInline, code spans with ticks/padding),
// directed and fuzzed. From the adversarial verify's "bytes" lens; its red
// repros were fixed in fix round 1 and are pinned in inline-autolink-strike
// and inline-html-code-span. Every save is checked against four oracles:
// every block reloads editable, the edited block reloads meaning-equal to the
// edit (how-it-is-written attributes aside), the source bytes outside the
// edited block are unchanged, and the whole-document mdast keeps every other
// node.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { toggleMark } from "@tiptap/pm/commands";

import { pmExtensions } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import type { SpliceOutcome } from "../../src/editor/pm/pm-splice";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";

let editor: Editor;
beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  editor = new Editor({ element: document.createElement("div"), extensions: pmExtensions() });
});
afterAll(() => {
  editor.destroy();
  vi.restoreAllMocks();
});

const schema = () => editor.schema;
const parseMd = (source: string): ParseResult => parseMarkdownToPm(source, schema());
const stateOf = (doc: PMNode): EditorState => EditorState.create({ schema: schema(), doc, plugins: editor.state.plugins });

// -- Positions ---------------------------------------------------------------

/** The doc's textblocks flattened to one string (atoms as U+FFFC, blocks joined by \n) with each char's PM position. */
function flat(doc: PMNode): { text: string; pos: number[] } {
  const chars: string[] = [];
  const pos: number[] = [];
  doc.descendants((node, at) => {
    if (!node.isTextblock) return true;
    if (chars.length > 0) {
      chars.push("\n");
      pos.push(-1);
    }
    node.forEach((child, offset) => {
      const start = at + 1 + offset;
      if (child.isText) {
        for (let i = 0; i < child.text!.length; i++) {
          chars.push(child.text![i]!);
          pos.push(start + i);
        }
      } else {
        chars.push("￼");
        pos.push(start);
      }
    });
    return false;
  });
  return { text: chars.join(""), pos };
}

function rangeOf(doc: PMNode, needle: string, occurrence = 0): { from: number; to: number } {
  const f = flat(doc);
  let idx = -1;
  for (let k = 0; k <= occurrence; k++) {
    idx = f.text.indexOf(needle, idx + 1);
    if (idx < 0) throw new Error(`needle ${JSON.stringify(needle)} #${occurrence} not in ${JSON.stringify(f.text)}`);
  }
  return { from: f.pos[idx]!, to: f.pos[idx + needle.length - 1]! + 1 };
}

// -- Edits (through an EditorState carrying the editor's plugins) ------------

/** Put a caret at `pos` (plugins run, so LiteralAutolinkEdge sets stored marks), then type `text` as typing does. */
function typeAt(doc: PMNode, pos: number, text: string): PMNode {
  let state = stateOf(doc);
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
  return state.apply(state.tr.insertText(text)).doc;
}
const typeAfter = (doc: PMNode, needle: string, text: string, occ = 0) => typeAt(doc, rangeOf(doc, needle, occ).to, text);
const typeBefore = (doc: PMNode, needle: string, text: string, occ = 0) => typeAt(doc, rangeOf(doc, needle, occ).from, text);
function typeUnmarkedAfter(doc: PMNode, needle: string, text: string): PMNode {
  const state = stateOf(doc);
  return state.apply(state.tr.insert(rangeOf(doc, needle).to, schema().text(text))).doc;
}
function del(doc: PMNode, needle: string, occ = 0): PMNode {
  const { from, to } = rangeOf(doc, needle, occ);
  const state = stateOf(doc);
  return state.apply(state.tr.delete(from, to)).doc;
}
function toggle(doc: PMNode, needle: string, mark: string, occ = 0): PMNode {
  const { from, to } = rangeOf(doc, needle, occ);
  let state = stateOf(doc);
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
  let next: EditorState | null = null;
  toggleMark(schema().marks[mark]!)(state, (tr) => (next = state.apply(tr)));
  if (next === null) throw new Error(`toggle ${mark} refused`);
  return (next as EditorState).doc;
}

// -- Oracles -----------------------------------------------------------------

/** A node's meaning: its JSON with every `md*` attribute dropped and adjacent same-mark text merged. */
function meaning(node: PMNode): string {
  const clean = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      const items = value.map(clean) as Array<Record<string, unknown>>;
      const merged: Array<Record<string, unknown>> = [];
      for (const item of items) {
        const prev = merged[merged.length - 1];
        if (prev !== undefined && prev["type"] === "text" && item["type"] === "text" && JSON.stringify(prev["marks"]) === JSON.stringify(item["marks"])) {
          prev["text"] = String(prev["text"]) + String(item["text"]);
        } else merged.push({ ...item });
      }
      return merged;
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(value)) {
        if (key.startsWith("md")) continue;
        out[key] = clean(v);
      }
      // A strike over nothing but whitespace is dropped by design (pm-block-serialize.ts `groupInlines`).
      if (out["type"] === "text" && /^\s*$/.test(String(out["text"])) && Array.isArray(out["marks"])) {
        out["marks"] = (out["marks"] as Array<{ type: string }>).filter((m) => m.type !== "strike");
        if ((out["marks"] as unknown[]).length === 0) delete out["marks"];
      }
      return out;
    }
    return value;
  };
  const edges = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(edges);
    if (value === null || typeof value !== "object") return value;
    const obj = value as Record<string, unknown>;
    // A code span holds text only: the serializer writes an atom a code mark landed on outside it (by design).
    if (obj["type"] !== "text" && Array.isArray(obj["marks"])) {
      obj["marks"] = (obj["marks"] as Array<{ type: string }>).filter((m) => m.type !== "code");
      if ((obj["marks"] as unknown[]).length === 0) delete obj["marks"];
    }
    if (Array.isArray(obj["content"])) {
      const content = (obj["content"] as unknown[]).map(edges) as Array<Record<string, unknown>>;
      // Whitespace at a textblock's (or cell's) edges is not kept by markdown: main-identical, not under test.
      const first = content[0];
      if (first?.["type"] === "text") first["text"] = String(first["text"]).replace(/^[ \t]+/, "");
      const last = content[content.length - 1];
      if (last?.["type"] === "text") last["text"] = String(last["text"]).replace(/[ \t]+$/, "");
      obj["content"] = content.filter((c) => !(c["type"] === "text" && c["text"] === ""));
    }
    return obj;
  };
  return JSON.stringify(edges(JSON.parse(JSON.stringify(clean(node.toJSON())))));
}

const positionless = (value: unknown): string => JSON.stringify(value, (key, v: unknown) => (key === "position" ? undefined : v));

/** Top-level mdast nodes of `md` lying wholly outside [from, to). */
function outsideNodes(md: string, from: number, to: number): string[] {
  return parseBlockMdast(md)
    .children.filter((child) => child.position!.end.offset! <= from || child.position!.start.offset! >= to)
    .map(positionless);
}

/**
 * Save `edited` against `parse`, dirty block `index`, and check every oracle.
 * Returns the saved bytes.
 */
function saveChecked(parse: ParseResult, edited: PMNode, index = 0): string {
  const source = parse.source;
  const block = parse.blocks[index]!;
  const out = serializeDocument(parse, edited);
  const shift = out.length - source.length;
  const label = JSON.stringify({ source, out });
  // Bytes outside the edited block.
  expect(out.slice(0, block.from), `prefix ${label}`).toBe(source.slice(0, block.from));
  expect(out.slice(block.to + shift), `suffix ${label}`).toBe(source.slice(block.to));
  // Reload: editable, same block count, the edited block means the edit.
  const reloaded = parseMd(out);
  for (const b of reloaded.blocks) expect(b.editable, `editable ${b.kind} ${label}`).toBe(true);
  // The editor's TrailingNode plugin appends an empty paragraph after a
  // container; serializeDocument skips an empty new block, so drop it here.
  const kids: PMNode[] = [];
  edited.forEach((child) => kids.push(child));
  while (kids.length > 1 && kids[kids.length - 1]!.type.name === "paragraph" && kids[kids.length - 1]!.content.size === 0) kids.pop();
  expect(reloaded.doc.childCount, `block count ${label}`).toBe(kids.length);
  for (let i = 0; i < kids.length; i++) {
    expect(meaning(reloaded.doc.child(i)), `block ${i} meaning ${label}`).toBe(meaning(kids[i]!));
  }
  // Whole-document mdast: every node outside the edited block unchanged.
  expect(outsideNodes(out, block.from, block.to + shift), `other nodes ${label}`).toEqual(outsideNodes(source, block.from, block.to));
  return out;
}

function editableParse(source: string): ParseResult {
  const parse = parseMd(source);
  for (const b of parse.blocks) expect(b.editable, `${JSON.stringify(source)} ${b.kind} editable`).toBe(true);
  expect(serializeDocument(parse, parse.doc)).toBe(source);
  return parse;
}


const CHIP = '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"note"}} -->';

// == Explicit scenarios =======================================================

describe("htmlInline", () => {
  it("a backslash typed right before a tag keeps the tag a tag", () => {
    const parse = editableParse("x <kbd>k</kbd> y\n");
    saveChecked(parse, typeAfter(parse.doc, "x ", "\\"));
  });

  it("an edit between a tag pair, entities around it", () => {
    const parse = editableParse("a &amp; <span>x</span> &lt;b&gt; c\n\nnext\n");
    saveChecked(parse, typeAfter(parse.doc, "x", "yz"));
  });

  it("an unclosed tag, edited beside", () => {
    const parse = editableParse("a <span>x b\n");
    saveChecked(parse, typeAfter(parse.doc, "x", "Q"));
  });

  it("deleting a whole tag pair and its text", () => {
    const parse = editableParse("Press <kbd>Ctrl</kbd> now\n");
    saveChecked(parse, del(parse.doc, "￼Ctrl￼"));
  });

  it("a malformed @draftmesh envelope stays an island", () => {
    const parse = parseMd("a <!-- @draftmesh{bad --> b\n");
    expect(parse.blocks[0]!.editable).toBe(false);
  });
});

describe("strike", () => {
  it("(analog, main path) bold toggled over `.b` inside a word survives a save", () => {
    const parse = editableParse("foo.bar\n");
    saveChecked(parse, toggle(parse.doc, ".b", "bold"));
  });

  it("strike toggled over a word and the space after it keeps the space struck", () => {
    const parse = editableParse("a b c\n");
    saveChecked(parse, toggle(parse.doc, "b ", "strike"));
  });

  it("(analog, main path) bold toggled over a word and the space after it keeps the space bold", () => {
    const parse = editableParse("a b c\n");
    saveChecked(parse, toggle(parse.doc, "b ", "bold"));
  });

  it("(analog, main path) bold toggled across a link's edge", () => {
    const parse = editableParse("a [link](u) b\n");
    saveChecked(parse, toggle(parse.doc, "nk b", "bold"));
  });

  it("(analog, main path) a space typed at a bold's end stays bold", () => {
    const parse = editableParse("> **x** (r)\n");
    saveChecked(parse, typeAfter(parse.doc, "x", " "));
  });

  it("(analog, main path) deleting the space before `**(r)**` keeps the bold", () => {
    const parse = editableParse("x **(r)** y\n");
    saveChecked(parse, del(parse.doc, " ", 0));
  });

  it("a `~` typed right before a strike", () => {
    const parse = editableParse("x ~~s~~ y\n");
    saveChecked(parse, typeAfter(parse.doc, "x ", "~"));
  });

  it("a `~` typed unmarked right after a strike", () => {
    const parse = editableParse("x ~~s~~ y\n");
    saveChecked(parse, typeUnmarkedAfter(parse.doc, "s", "~"));
  });

  it("a `~` typed inside a single-tilde strike", () => {
    const parse = editableParse("a ~b~ c\n");
    saveChecked(parse, typeAfter(parse.doc, "b", "~"));
  });

  it("a backslash typed right before a strike", () => {
    const parse = editableParse("x ~~s~~ y\n");
    saveChecked(parse, typeAfter(parse.doc, "x ", "\\"));
  });

  it("bold toggled across a strike's right edge", () => {
    const parse = editableParse("~~ab~~cd\n");
    saveChecked(parse, toggle(parse.doc, "bc", "bold"));
  });

  it("strike toggled over text holding a `~`", () => {
    const parse = editableParse("a~b c\n");
    saveChecked(parse, toggle(parse.doc, "a~b", "strike"));
  });

  it("an escaped pipe in a strike in a table cell, edited", () => {
    const parse = editableParse("| ~~a\\|b~~ | c |\n| - | - |\n");
    saveChecked(parse, typeAfter(parse.doc, "c", "d"));
  });

  it("strike toggled over a whole link and the text after it", () => {
    const parse = editableParse("a [x](u) b\n");
    saveChecked(parse, toggle(parse.doc, "x b", "strike"));
  });

  it("strike toggled over exactly a link's text", () => {
    const parse = editableParse("a [x](u) b\n");
    saveChecked(parse, toggle(parse.doc, "x", "strike"));
  });

  it("(analog, main path) bold toggled over a whole link and the text after it", () => {
    const parse = editableParse("a [x](u) b\n");
    saveChecked(parse, toggle(parse.doc, "x b", "bold"));
  });

  it("strike toggled over a literal URL and the text after it", () => {
    const parse = editableParse("a https://x.test b\n");
    saveChecked(parse, toggle(parse.doc, "https://x.test b", "strike"));
  });
});

describe("autolink", () => {
  it("a letter typed after a trailing period", () => {
    const parse = editableParse("go https://x.test. now\n");
    saveChecked(parse, typeAfter(parse.doc, ".", "a"));
  });

  it("a letter typed at a literal's right edge (edge plugin)", () => {
    const parse = editableParse("go https://x.test now\n");
    saveChecked(parse, typeAfter(parse.doc, "https://x.test", "a"));
  });

  it("a letter typed at an email literal's right edge", () => {
    const parse = editableParse("mail a@b.test now\n");
    saveChecked(parse, typeAfter(parse.doc, "a@b.test", "x"));
  });

  it("a letter typed at a www literal's right edge", () => {
    const parse = editableParse("go www.x.test now\n");
    saveChecked(parse, typeAfter(parse.doc, "www.x.test", "a"));
  });

  it("a `)` typed after a literal inside parentheses", () => {
    const parse = editableParse("(see https://x.test)\n");
    saveChecked(parse, typeAfter(parse.doc, "https://x.test", ")"));
  });

  it("the literal's text edited inside", () => {
    const parse = editableParse("go https://x.test/a now\n");
    saveChecked(parse, typeAfter(parse.doc, "https://x.test/", "b"));
  });

  it("a literal inside bold, edited after", () => {
    const parse = editableParse("**https://x.test** z\n");
    saveChecked(parse, typeAfter(parse.doc, " z", "y"));
  });

  it("a literal in a table cell, the other cell edited", () => {
    const parse = editableParse("| https://x.test | ~c~ |\n| - | - |\n");
    saveChecked(parse, typeAfter(parse.doc, "c", "d"));
  });

  it("an angle autolink, edited beside", () => {
    const parse = editableParse("a <https://x.test/~a> b\n");
    saveChecked(parse, typeAfter(parse.doc, " b", "c"));
  });

  it("deleting characters inside a literal URL's text", () => {
    const parse = editableParse("go https://x.test/p now\n");
    saveChecked(parse, del(parse.doc, "st/"));
  });

});

describe("code spans", () => {
  it("a backtick typed inside a double-tick span", () => {
    const parse = editableParse("x `` a`b `` y\n");
    saveChecked(parse, typeAfter(parse.doc, "a`", "`"));
  });

  it("a backtick typed right before a double-tick span", () => {
    const parse = editableParse("x `` a`b `` y\n");
    saveChecked(parse, typeAfter(parse.doc, "x ", "`"));
  });

  it("a backslash typed right before a padded span", () => {
    const parse = editableParse("x ` y ` z\n");
    saveChecked(parse, typeAfter(parse.doc, "x ", "\\"));
  });

  it("an edge space typed inside a padded span", () => {
    const parse = editableParse("x ` y ` z\n");
    saveChecked(parse, typeBefore(parse.doc, "y", " "));
  });

  it("a span wrapped across lines in a quote, edited before it", () => {
    const parse = editableParse("> a `x\n> y` b\n");
    saveChecked(parse, typeAfter(parse.doc, "a", "Z"));
  });

  it("a span wrapped across lines in a list item, edited", () => {
    const parse = editableParse("- a `x\n  y` b\n");
    saveChecked(parse, typeAfter(parse.doc, "a", "Z"));
  });

  it("a double-tick span in a table cell, the other cell edited", () => {
    const parse = editableParse("| `` a`b `` | x |\n| - | - |\n");
    saveChecked(parse, typeAfter(parse.doc, "x", "y"));
  });
});

describe("bytes inside the dirty block", () => {
  const cases: Array<[string, string, string]> = [
    ["literal", "a &amp; b https://x.test c\n", "a &amp; b https://x.test cZ\n"],
    ["strike", "a &amp; ~~s~~ c\n", "a &amp; ~~s~~ cZ\n"],
    ["single-tilde strike", "a &amp; ~s~ c\n", "a &amp; ~s~ cZ\n"],
    ["padded span", "a &amp; ` x ` c\n", "a &amp; ` x ` cZ\n"],
    ["double-tick span", "a &amp; `` x`y `` c\n", "a &amp; `` x`y `` cZ\n"],
    ["html pair", "a &amp; <kbd>k</kbd> c\n", "a &amp; <kbd>k</kbd> cZ\n"],
    ["angle", "a &amp; <https://x.test> c\n", "a &amp; <https://x.test> cZ\n"],
    ["literal in a list", "- a \\* https://x.test c\n", "- a \\* https://x.test cZ\n"],
    ["strike in a quote", "> a \\_ ~~s~~ c\n", "> a \\_ ~~s~~ cZ\n"],
  ];
  for (const [name, source, expected] of cases) {
    it(`typing beside a ${name} rewrites no other byte`, () => {
      const parse = editableParse(source);
      const outcomes: SpliceOutcome[] = [];
      const out = serializeDocument(parse, typeAfter(parse.doc, " c", "Z"), { spliceObserver: (o) => outcomes.push(o) });
      expect(out, JSON.stringify(outcomes)).toBe(expected);
    });
  }
});

// == Fuzz =====================================================================

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ATOMS = ["https://x.test/p", "www.y.test", "a@b.test", "<https://z.test>", "~~st~~", "~s~", "<kbd>", "</kbd>", "<!-- n -->", "`` c`d ``", "` e `", "`f`"];
const WORDS = ["word", "x", "&amp;", "\\*", "q.", "(r)"];
const WRAPS: Array<(s: string) => string> = [(s) => s, (s) => `**${s}**`, (s) => `*${s}*`, (s) => `~~${s}~~`, (s) => `[${s}](u)`];
const CONTAINERS: Array<(s: string) => string> = [(s) => s, (s) => `# ${s}`, (s) => `- ${s}`, (s) => `> ${s}`, (s) => `| ${s} | k |\n| - | - |`];

function genDoc(rand: () => number): string {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const parts: string[] = [];
  const n = 2 + Math.floor(rand() * 4);
  for (let i = 0; i < n; i++) {
    const piece = rand() < 0.6 ? pick(ATOMS) : pick(WORDS);
    parts.push(rand() < 0.25 ? pick(WRAPS)(piece) : piece);
  }
  const line = pick(CONTAINERS)(parts.join(" "));
  const eol = rand() < 0.2 ? "\r\n" : "\n";
  return `before para${eol}${eol}${line.replace(/\n/g, eol)}${eol}${eol}after para${eol}`;
}

type Op = (doc: PMNode, rand: () => number) => PMNode | null;

function blockRange(doc: PMNode, index: number): { from: number; to: number } {
  let from = 0;
  for (let i = 0; i < index; i++) from += doc.child(i).nodeSize;
  return { from, to: from + doc.child(index).nodeSize };
}

/** A random inline position inside top-level block `index`. */
function randomPos(doc: PMNode, index: number, rand: () => number): number | null {
  const { from, to } = blockRange(doc, index);
  const candidates: number[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (node.isTextblock) for (let p = pos + 1; p <= pos + 1 + node.content.size; p++) candidates.push(p);
    return true;
  });
  return candidates.length === 0 ? null : candidates[Math.floor(rand() * candidates.length)]!;
}

const OPS: Op[] = [
  (doc, rand) => {
    const pos = randomPos(doc, 1, rand);
    if (pos === null) return null;
    return typeAt(doc, pos, ["~", "`", "\\", "|", "<", ".", ")", "a", " "][Math.floor(rand() * 9)]!);
  },
  (doc, rand) => {
    const a = randomPos(doc, 1, rand);
    const b = randomPos(doc, 1, rand);
    if (a === null || b === null || a === b) return null;
    // Within one textblock: a delete across table cells is a pre-existing refusal, not under test.
    if (doc.resolve(a).parent !== doc.resolve(b).parent) return null;
    const state = stateOf(doc);
    try {
      return state.apply(state.tr.delete(Math.min(a, b), Math.max(a, b))).doc;
    } catch {
      return null;
    }
  },
  (doc, rand) => {
    const a = randomPos(doc, 1, rand);
    const b = randomPos(doc, 1, rand);
    if (a === null || b === null || a === b) return null;
    let state = stateOf(doc);
    try {
      state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, Math.min(a, b), Math.max(a, b))));
    } catch {
      return null;
    }
    const mark = schema().marks[["strike", "code", "bold", "italic"][Math.floor(rand() * 4)]!]!;
    let next: PMNode | null = null;
    toggleMark(mark)(state, (tr) => (next = state.apply(tr).doc));
    return next;
  },
];

describe("fuzz", () => {
  it("random edits near the four constructs keep every oracle", () => {
    const failures: string[] = [];
    for (let seed = 1; seed <= 600; seed++) {
      const rand = prng(seed);
      const source = genDoc(rand);
      const parse = parseMd(source);
      if (!parse.blocks.every((b) => b.editable) || parse.doc.childCount !== 3) continue;
      const edited = OPS[Math.floor(rand() * OPS.length)]!(parse.doc, rand);
      if (edited === null || edited.eq(parse.doc)) continue;
      try {
        saveChecked(parse, edited, 1);
      } catch (error) {
        const message = String((error as Error).message);
        // A reload as an island keeps the bytes; its shapes (a mark wrapping
        // exactly a link, adjacent split links) are islands on main too.
        if (message.startsWith("editable ")) continue;
        failures.push(`seed ${seed}: ${message.split("\n")[0]}`);
      }
    }
    expect(failures).toEqual([]);
  });
});

