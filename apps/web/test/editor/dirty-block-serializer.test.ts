import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { serializeDocument, replaceBlock } from "../../src/editor/pm/pm-serialize";

const schema = buildPmSchema();

/** Absolute PM position of the start of a top-level block's own content, given its index. */
function blockContentStart(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos + 1;
}

/** A plain single-text paragraph node, built directly (no parsing involved). */
function para(text: string): PMNode {
  return text.length > 0
    ? schema.nodes.paragraph!.createChecked(null, [schema.text(text)])
    : schema.nodes.paragraph!.createChecked(null, []);
}

/** Build a doc from an explicit list of top-level block nodes. */
function docOf(children: PMNode[]): PMNode {
  return schema.nodes.doc!.createChecked(null, children.length > 0 ? children : [para("")]);
}

describe("serializeDocument", () => {
  describe("no-op round trip", () => {
    const fixtures = [
      "plain prose",
      "intro para\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n```js\nconst x = 1;\n```\n\noutro para",
      "---\ntitle: Test\n---\n\nBody paragraph.\n",
      "alpha\n\n\nbeta\n\ngamma",
      "abc\n\ndef",
      "",
    ];

    for (const source of fixtures) {
      it(`serializeDocument(parse, parse.doc) === source for ${JSON.stringify(source)}`, () => {
        const parse = parseMarkdownToPm(source, schema);
        expect(serializeDocument(parse, parse.doc)).toBe(source);
      });
    }
  });

  it("single-block edit via EditorState transaction: only the edited block's slice changes", () => {
    const source = "alpha\n\n\nbeta\n\ngamma";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks).toHaveLength(3);
    const b = parse.blocks[1]!;

    const state0 = EditorState.create({ schema, doc: parse.doc });
    const tr = state0.tr.insertText("XX", blockContentStart(parse.doc, 1) + 2);
    const state1 = state0.apply(tr);

    const edited = state1.doc.child(1);
    expect(edited.textContent).toBe("beXXta");

    const output = serializeDocument(parse, state1.doc);
    const expected =
      source.slice(0, b.from) +
      "beXXta" +
      source.slice(b.to);
    expect(output).toBe(expected);

    // Untouched blocks are byte-identical substrings of the output.
    const b0 = parse.blocks[0]!;
    const b2 = parse.blocks[2]!;
    expect(output).toContain(source.slice(b0.from, b0.to));
    expect(output).toContain(source.slice(b2.from, b2.to));
  });

  it("two non-adjacent edits in a 3-block doc: middle block and gaps stay verbatim, both edits reflected", () => {
    const source = "alpha\n\n\nbeta\n\ngamma";
    const parse = parseMarkdownToPm(source, schema);
    const b = parse.blocks;

    let currentDoc = replaceBlock(parse.doc, 0, para("ALPHA-EDITED"));
    currentDoc = replaceBlock(currentDoc, 2, para("GAMMA-EDITED"));

    const output = serializeDocument(parse, currentDoc);
    const expected =
      "ALPHA-EDITED" +
      source.slice(b[0]!.to, b[1]!.from) + // gap 0->1, verbatim
      source.slice(b[1]!.from, b[1]!.to) + // "beta", verbatim
      source.slice(b[1]!.to, b[2]!.from) + // gap 1->2, verbatim
      "GAMMA-EDITED";
    expect(output).toBe(expected);
  });

  it("insert a new paragraph between two blocks: neighbors and their original gap stay verbatim", () => {
    const source = "first\n\nsecond";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks).toHaveLength(2);

    const c0 = parse.doc.child(0);
    const c1 = parse.doc.child(1);
    const currentDoc = docOf([c0, para("inserted"), c1]);

    const output = serializeDocument(parse, currentDoc);
    // Neighbors verbatim, original gap verbatim, new content joined with "\n\n".
    expect(output).toBe("first" + "\n\n" + "inserted" + "\n\n" + "second");
  });

  describe("block-boundary separator when the emitted predecessor is not the true original predecessor", () => {
    it("prepend a new block before block 0 when the source begins immediately with a block: the inserted block and the original are separated by \\n\\n, never glued", () => {
      // Reproduced bug: block 0's recorded leading gap, gapBefore(0), is used
      // by the FIRST-emitted-aligned branch (unaffected by this fix) — but
      // once a NEW block is inserted in front of it, block 0 is no longer the
      // first-emitted child, and its recorded gap (still "") must NOT be
      // reused as the separator, or the new block's bytes concatenate
      // directly onto block 0's bytes with nothing between them.
      const source = "# Heading\n\nBody\n";
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks).toHaveLength(2);

      const currentDoc = docOf([para("Intro"), parse.doc.child(0), parse.doc.child(1)]);

      const output = serializeDocument(parse, currentDoc);
      expect(output).toBe("Intro\n\n# Heading\n\nBody\n");
    });

    it("one original block replaced by two new blocks: the predecessor identity shifts for the block after them, so its true-original-neighbor gap is not reused", () => {
      // Two unmatched currents against one unmatched original in the same
      // LCS gap: alignBlocks pairs the first as DIRTY (an edit of "alpha")
      // and leaves the second genuinely NEW — so "beta" (still LCS-matched at
      // its own originalIndex) is now actually preceded by the NEW block, not
      // by originalIndex 0 as its recorded gap would assume.
      const source = "alpha\n\n\nbeta\n\ngamma";
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks).toHaveLength(3);

      const currentDoc = docOf([
        para("NewA"),
        para("NewB"),
        parse.doc.child(1),
        parse.doc.child(2),
      ]);

      const output = serializeDocument(parse, currentDoc);
      // Naively reusing gapBefore(1) (the ORIGINAL "alpha"->"beta" gap,
      // "\n\n\n") for the "NewB"/"beta" boundary would wrongly resurrect a
      // stale 3-newline gap that never existed between these two blocks;
      // "gamma" is unaffected since its true predecessor ("beta") is still
      // exactly what precedes it, so its recorded gap stays verbatim.
      expect(output).toBe("NewA" + "\n\n" + "NewB" + "\n\n" + "beta" + "\n\n" + "gamma");
    });

    it("insert a new paragraph between a heading and a paragraph separated by a single-\\n gap: the block after the insertion gets \\n\\n, not the stale \\n", () => {
      // Some original gaps are a single "\n" (a heading needs no blank line
      // to end a block). Reusing that single-newline gap for a block whose
      // true predecessor is now an inserted block (not the heading) would
      // produce a subtly malformed, but non-obviously-broken, document.
      const source = "# Heading\nBody\n";
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks).toHaveLength(2);
      expect(source.slice(parse.blocks[0]!.to, parse.blocks[1]!.from)).toBe("\n");

      const currentDoc = docOf([parse.doc.child(0), para("Inserted"), parse.doc.child(1)]);

      const output = serializeDocument(parse, currentDoc);
      expect(output).toBe("# Heading" + "\n\n" + "Inserted" + "\n\n" + "Body\n");
    });
  });

  describe("real corpus bytes: prepend a new block, LCS-align the rest", () => {
    const CORPUS_DIR = path.resolve(
      fileURLToPath(new URL(".", import.meta.url)),
      "golden-corpus"
    );
    const fixtureNames = ["frontmatter.md", "table.md", "mixed-line-endings.md"];

    for (const fixtureName of fixtureNames) {
      it(`prepending a new paragraph before ${fixtureName} leaves every original block byte-verbatim and boundary-separates the insertion`, () => {
        expect(readdirSync(CORPUS_DIR)).toContain(fixtureName);
        const source = readFileSync(path.join(CORPUS_DIR, fixtureName), "utf8");
        const parse = parseMarkdownToPm(source, schema);
        expect(parse.blocks.length).toBeGreaterThan(0);
        // These fixtures all begin immediately with a block (no leading
        // whitespace) — gapBefore(0) is "", the exact shape that reproduces
        // the bug when something is inserted in front of block 0.
        expect(parse.blocks[0]!.from).toBe(0);

        const originalChildren: PMNode[] = [];
        parse.doc.forEach((child) => originalChildren.push(child));
        const currentDoc = docOf([para("PREPENDED"), ...originalChildren]);

        const output = serializeDocument(parse, currentDoc);

        // The inserted block is present and boundary-separated from the
        // original content by a normalizing blank line...
        expect(output).toBe("PREPENDED" + "\n\n" + source);

        // ...and every original top-level block's bytes survive verbatim —
        // including verbatim atoms and islands (the #1459 frontmatter atom, a
        // table island) which must never be
        // mis-paired by the alignment now that a new block sits in front.
        for (const block of parse.blocks) {
          expect(output).toContain(source.slice(block.from, block.to));
        }
      });
    }
  });

  describe("delete an entire block", () => {
    const source = "alpha\n\n\nbeta\n\ngamma";

    it("delete the middle block: block 1's slice and its LEADING gap disappear; its TRAILING gap survives (attaches to the next surviving block, per gapBefore[i] semantics), others verbatim", () => {
      const parse = parseMarkdownToPm(source, schema);
      const c0 = parse.doc.child(0);
      const c2 = parse.doc.child(2);
      const currentDoc = docOf([c0, c2]);

      const output = serializeDocument(parse, currentDoc);
      // gap(alpha,beta) = "\n\n\n" is dropped (beta never emitted); gap(beta,gamma) = "\n\n"
      // survives because it's gapBefore[2], gamma's own recorded separator.
      expect(output).toBe("alpha" + "\n\n" + "gamma");
    });

    it("delete the first block: leading text and block 0's slice+gap disappear", () => {
      const parse = parseMarkdownToPm(source, schema);
      const c1 = parse.doc.child(1);
      const c2 = parse.doc.child(2);
      const currentDoc = docOf([c1, c2]);

      const output = serializeDocument(parse, currentDoc);
      expect(output).toBe("beta" + "\n\n" + "gamma");
    });

    it("delete the last block: trailing bytes (fixed from the original parse) still get appended", () => {
      const parse = parseMarkdownToPm(source, schema);
      const c0 = parse.doc.child(0);
      const c1 = parse.doc.child(1);
      const currentDoc = docOf([c0, c1]);

      const output = serializeDocument(parse, currentDoc);
      // trailing === source.slice(blocks[2].to) === "" here (no trailing newline)
      expect(output).toBe("alpha" + "\n\n\n" + "beta");
    });
  });

  it("edit-then-undo, then edit a different block: undone block emits original verbatim bytes", () => {
    const source = "alpha\n\n\nbeta\n\ngamma";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks).toHaveLength(3);

    const originalBlock0 = parse.doc.child(0);

    const state0 = EditorState.create({ schema, doc: parse.doc });
    // Insert "Z" into block 0 ("alpha" -> "alZpha"), then delete it back out.
    const insertPos = blockContentStart(parse.doc, 0) + 2;
    const state1 = state0.apply(state0.tr.insertText("Z", insertPos));
    const state2 = state1.apply(state1.tr.delete(insertPos, insertPos + 1));

    const undoneBlock0 = state2.doc.child(0);
    expect(undoneBlock0.textContent).toBe("alpha");
    expect(undoneBlock0.eq(originalBlock0)).toBe(true);
    expect(undoneBlock0 === originalBlock0).toBe(false);

    // Now edit a DIFFERENT block (index 2, "gamma") on top of state2.
    const gammaStart = blockContentStart(state2.doc, 2);
    const state3 = state2.apply(state2.tr.insertText("Q", gammaStart + 2));
    expect(state3.doc.child(2).textContent).toBe("gaQmma");

    const output = serializeDocument(parse, state3.doc);
    const b = parse.blocks;
    const expected =
      source.slice(0, b[0]!.to) + // "alpha" verbatim (undone)
      source.slice(b[0]!.to, b[1]!.from) + // gap, verbatim
      source.slice(b[1]!.from, b[1]!.to) + // "beta" verbatim
      source.slice(b[1]!.to, b[2]!.from) + // gap, verbatim
      "gaQmma"; // edited block 2
    expect(output).toBe(expected);
  });

  it("island safety: editing a paragraph elsewhere leaves an opaque table block byte-identical", () => {
    // An entity the serializer does not write keeps the table an island
    // (#1172 Unit 4; raw HTML in a cell is editable since #1456).
    const source = "para one\n\n| a | b |\n| - | - |\n| 1 | 2&copy;3 |\n\npara two";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks).toHaveLength(3);
    expect(parse.blocks[1]!.editable).toBe(false);

    const currentDoc = replaceBlock(parse.doc, 2, para("para TWO edited"));

    const output = serializeDocument(parse, currentDoc);
    const tableSlice = source.slice(parse.blocks[1]!.from, parse.blocks[1]!.to);
    expect(output).toBe("para one" + "\n\n" + tableSlice + "\n\n" + "para TWO edited");
  });

  it("preserves a parsed paragraph's trailing spaces after its prose is edited", () => {
    const source = "First line ends with a space. \n\nSecond line.\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks[0]!.editable).toBe(true);

    const original = parse.doc.child(0);
    const edited = original.type.createChecked(
      original.attrs,
      schema.text("Edited line still keeps its source suffix."),
      original.marks
    );
    const currentDoc = replaceBlock(parse.doc, 0, edited);

    expect(serializeDocument(parse, currentDoc)).toBe(
      "Edited line still keeps its source suffix. \n\nSecond line.\n"
    );
  });

  it("emptied doc: deleting all content serializes to just the trailing bytes, without throwing", () => {
    const source = "hello world\n";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks).toHaveLength(1);

    const emptiedDoc = docOf([]); // single empty placeholder paragraph, PM's minimum doc

    expect(() => serializeDocument(parse, emptiedDoc)).not.toThrow();
    expect(serializeDocument(parse, emptiedDoc)).toBe("\n");
  });

  describe("duplicate content (identical blocks must not cross-match)", () => {
    it("3 paragraphs, blocks 1 and 3 identical text; edit block 3 only -> block 1 stays verbatim", () => {
      const source = "same\n\nmiddle\n\nsame";
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks).toHaveLength(3);

      const currentDoc = replaceBlock(parse.doc, 2, para("same-edited"));
      const output = serializeDocument(parse, currentDoc);

      const b = parse.blocks;
      expect(output).toBe(
        source.slice(0, b[1]!.to) + source.slice(b[1]!.to, b[2]!.from) + "same-edited"
      );
      // Block 1 (first "same") verbatim.
      expect(output.startsWith("same\n\nmiddle")).toBe(true);
    });

    it("2 identical paragraphs, edit block 1 -> block 2 stays verbatim", () => {
      const source = "dup\n\ndup";
      const parse = parseMarkdownToPm(source, schema);
      expect(parse.blocks).toHaveLength(2);

      const currentDoc = replaceBlock(parse.doc, 0, para("dup-edited"));
      const output = serializeDocument(parse, currentDoc);

      expect(output).toBe("dup-edited" + "\n\n" + "dup");
    });
  });

  it("all blocks dirty: replacing every block re-serializes the new content, preserving original gaps", () => {
    const source = "a\n\nb";
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks).toHaveLength(2);

    let currentDoc = replaceBlock(parse.doc, 0, para("X"));
    currentDoc = replaceBlock(currentDoc, 1, para("Y"));

    const output = serializeDocument(parse, currentDoc);
    expect(output).toBe("X\n\nY");
  });

  it("chip deleted from a dirty block: the marker's bytes are re-emitted, not destroyed (deletable-but-orphans-the-marker)", () => {
    const marker = `<!--@draftmesh{"type":"comment","id":"chip-x","author":"maya","payload":{"text":"note"}}-->`;
    const source = `Intro ${marker} outro.\n\nSecond paragraph.\n`;
    const parse = parseMarkdownToPm(source, schema);
    expect(parse.blocks).toHaveLength(2);

    // Simulate an edit that swept the chip away: the same block, replaced by
    // a chip-less paragraph carrying only the surrounding prose. This makes
    // block 0 DIRTY (not aligned to the original by node.eq), so it
    // re-serializes via serializeBlockNode rather than emitting verbatim
    // source bytes — and that re-serialization has no markerChip node at all.
    const currentDoc = replaceBlock(parse.doc, 0, para("Intro outro."));

    const output = serializeDocument(parse, currentDoc);

    // The marker's exact bytes still exist in the output even though the
    // chip node is gone from the current doc — the marker record itself is
    // never destroyed by an editing side effect, only by an explicit
    // resolve/accept/reject flow (not simulated here).
    expect(output).toContain("Intro outro.");
    expect(output).toContain("Second paragraph.");
    expect(output).toContain(marker);
    expect(output.indexOf(marker)).toBeGreaterThan(output.indexOf("Second paragraph."));
  });

  describe("narrowed escaping on the SAVE path (bug-2026-07-10): edited content has no round-trip probe backstop", () => {
    // These guard the over-escaping fix from the OTHER direction: unlike the
    // golden-corpus/pm-block-serialize probes (which protect UNEDITED
    // content), a dirty block goes straight to disk via serializeDocument
    // with no byte-exact gate. If the narrowing goes too far, these are the
    // tests that would catch newly-typed markup-looking text being silently
    // reinterpreted as real markdown constructs on next load.

    function reparseText(markdown: string): string {
      const reparsed = parseMarkdownToPm(markdown, schema);
      const child = reparsed.doc.child(0);
      return child.type.name === "opaqueBlock" ? String(child.attrs["rawText"]) : child.textContent;
    }

    it("a snake_case identifier typed into an edited block round-trips as plain text (not emphasis)", () => {
      const source = "a\n\nb";
      const parse = parseMarkdownToPm(source, schema);
      const currentDoc = replaceBlock(parse.doc, 0, para("server_error and focus_group both here"));

      const output = serializeDocument(parse, currentDoc);
      expect(output).toContain("server_error and focus_group both here");

      const reparsed = parseMarkdownToPm(output, schema);
      expect(reparsed.doc.child(0).textContent).toBe("server_error and focus_group both here");
    });

    it("a literal [label](url) typed into an edited block does NOT become a real link on reparse", () => {
      const source = "a\n\nb";
      const parse = parseMarkdownToPm(source, schema);
      const currentDoc = replaceBlock(parse.doc, 0, para("visit [label](http://example.com) now"));

      const output = serializeDocument(parse, currentDoc);
      const reparsed = parseMarkdownToPm(output, schema);
      let hasLinkMark = false;
      reparsed.doc.descendants((n) => {
        // #1456: the URL itself is a GFM autolink literal (any URL in text
        // is); what must not appear is the `[label](url)` link.
        if (n.marks.some((m) => m.type.name === "link" && m.attrs["mdAutolink"] !== "literal")) hasLinkMark = true;
      });
      expect(hasLinkMark).toBe(false);
    });

    it("a literal _word_ typed into an edited block still escapes and reproduces the same plain text (does not become emphasis)", () => {
      const source = "a\n\nb";
      const parse = parseMarkdownToPm(source, schema);
      const currentDoc = replaceBlock(parse.doc, 0, para("say _word_ here"));

      const output = serializeDocument(parse, currentDoc);
      expect(reparseText(output).replace(/\\/g, "")).toBe("say _word_ here");

      const reparsed = parseMarkdownToPm(output, schema);
      let hasItalicMark = false;
      reparsed.doc.descendants((n) => {
        if (n.marks.some((m) => m.type.name === "italic")) hasItalicMark = true;
      });
      expect(hasItalicMark).toBe(false);
    });

    it("a leading '*' or '#' the user typed into an edited block still escapes (block-structural leads untouched by the narrowing)", () => {
      const source = "a\n\nb";
      const parse = parseMarkdownToPm(source, schema);
      const currentDoc = replaceBlock(parse.doc, 0, para("*not a bullet"));

      const output = serializeDocument(parse, currentDoc);
      const reparsed = parseMarkdownToPm(output, schema);
      // Must NOT have become a bulletList — the leading "*" must still be escaped.
      expect(reparsed.doc.child(0).type.name).not.toBe("bulletList");
      expect(reparseText(output).replace(/\\/g, "")).toBe("*not a bullet");
    });

    it("a curly-quote-flanked _word_ typed into an edited block still escapes and does not become emphasis", () => {
      const source = "a\n\nb";
      const parse = parseMarkdownToPm(source, schema);
      const text = "Set the “_debug_” flag";
      const currentDoc = replaceBlock(parse.doc, 0, para(text));

      const output = serializeDocument(parse, currentDoc);
      expect(reparseText(output).replace(/\\/g, "")).toBe(text);

      const reparsed = parseMarkdownToPm(output, schema);
      let hasItalicMark = false;
      reparsed.doc.descendants((n) => {
        if (n.marks.some((m) => m.type.name === "italic")) hasItalicMark = true;
      });
      expect(hasItalicMark).toBe(false);
    });

    it("an em-dash-flanked _word_ typed into an edited block still escapes and does not become emphasis", () => {
      const source = "a\n\nb";
      const parse = parseMarkdownToPm(source, schema);
      const text = "a—_hi_—b";
      const currentDoc = replaceBlock(parse.doc, 0, para(text));

      const output = serializeDocument(parse, currentDoc);
      expect(reparseText(output).replace(/\\/g, "")).toBe(text);

      const reparsed = parseMarkdownToPm(output, schema);
      let hasItalicMark = false;
      reparsed.doc.descendants((n) => {
        if (n.marks.some((m) => m.type.name === "italic")) hasItalicMark = true;
      });
      expect(hasItalicMark).toBe(false);
    });

    it("an ellipsis-flanked _word_ typed into an edited block still escapes and does not become emphasis", () => {
      const source = "a\n\nb";
      const parse = parseMarkdownToPm(source, schema);
      const text = "note: end…_hi_";
      const currentDoc = replaceBlock(parse.doc, 0, para(text));

      const output = serializeDocument(parse, currentDoc);
      expect(reparseText(output).replace(/\\/g, "")).toBe(text);

      const reparsed = parseMarkdownToPm(output, schema);
      let hasItalicMark = false;
      reparsed.doc.descendants((n) => {
        if (n.marks.some((m) => m.type.name === "italic")) hasItalicMark = true;
      });
      expect(hasItalicMark).toBe(false);
    });
  });

  it("does not mutate its inputs", () => {
    const source = "alpha\n\n\nbeta\n\ngamma";
    const parse: ParseResult = parseMarkdownToPm(source, schema);
    const snapshotSource = parse.source;
    const snapshotBlocks = JSON.parse(JSON.stringify(parse.blocks));
    const snapshotDoc = parse.doc;

    const currentDoc = replaceBlock(parse.doc, 1, para("beta-edited"));
    serializeDocument(parse, currentDoc);

    expect(parse.source).toBe(snapshotSource);
    expect(JSON.parse(JSON.stringify(parse.blocks))).toEqual(snapshotBlocks);
    expect(parse.doc).toBe(snapshotDoc);
  });
});
