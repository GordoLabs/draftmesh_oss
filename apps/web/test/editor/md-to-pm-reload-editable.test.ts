// #1532 items 2 and 3: bytes the editor saves must reload as editable blocks,
// not read-only islands. An empty list item (`-`, `1.`) and a line that opens
// with a comment chip and goes on with typed text were both written
// correctly but reprojected as islands on reload.
import { describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { buildPmWithSpans } from "../../src/editor/pm/mdast-to-pm";
import { pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";

const schema = buildPmSchema();

const MARKER = '<!-- @draftmesh{"type":"comment","id":"01HZXK7M2QW9RT5Y8N3P6B4VCD","author":"Ada","payload":{"text":"note"}} -->';

/** Every block editable and no island in the doc; untouched, the bytes come back identical. */
function expectEditable(source: string): PMNode {
  const parse = parseMarkdownToPm(source, schema);
  expect({ source, islands: parse.blocks.filter((b) => !b.editable).map((b) => b.kind) }).toEqual({ source, islands: [] });
  let opaque = 0;
  parse.doc.descendants((node) => {
    if (node.type.name === "opaqueBlock") opaque++;
    return true;
  });
  expect(opaque).toBe(0);
  expect(serializeDocument(parse, parse.doc)).toBe(source);
  return parse.doc;
}

function edit(source: string, change: (doc: PMNode, state: EditorState) => PMNode): string {
  const parse = parseMarkdownToPm(source, schema);
  const state = EditorState.create({ schema, doc: parse.doc });
  return serializeDocument(parse, change(parse.doc, state));
}

/** Position just inside the first paragraph whose text is `text`. */
function paragraphStart(doc: PMNode, text: string): number {
  let at = -1;
  doc.descendants((node, pos) => {
    if (at >= 0) return false;
    if (node.type.name === "paragraph" && node.textContent === text) at = pos + 1;
    return at < 0;
  });
  if (at < 0) throw new Error(`no paragraph ${JSON.stringify(text)}`);
  return at;
}

describe("md-to-pm: a list with an empty item reloads editable (#1532 item 2)", () => {
  for (const source of ["-\n", "1.\n", "Intro\n\n-\n", "- a\n-\n", "-\n- a\n", "*\n", "3)\n", "- a\n-\n- c\n", "-\n\nb\n", "1. a\n2.\n\nNext\n"]) {
    it(`${JSON.stringify(source)} projects as an editable list`, () => {
      const doc = expectEditable(source);
      let emptyItem = false;
      doc.descendants((node) => {
        if (node.type.name === "listItem" && node.firstChild?.type.name === "paragraph" && node.firstChild.childCount === 0) emptyItem = true;
        return true;
      });
      expect(emptyItem).toBe(true);
    });
  }

  it("emptying the list's only item saves bytes that reload editable, and typing into it after the reload saves the item", () => {
    const saved = edit("Intro\n- a\n", (doc, state) => {
      const from = paragraphStart(doc, "a");
      return state.apply(state.tr.delete(from, from + 1)).doc;
    });
    expect(saved).toBe("Intro\n\n-\n");
    const reloaded = expectEditable(saved);
    expect(reloaded.child(1).type.name).toBe("bulletList");
    const typed = edit(saved, (doc, state) => state.apply(state.tr.insertText("b", paragraphStart(doc, ""))).doc);
    expect(typed).toBe("Intro\n\n- b\n");
    expectEditable(typed);
  });

  it("an empty item whose marker line holds trailing spaces is never written back without them", () => {
    const parse = parseMarkdownToPm("-  \n", schema);
    expect(serializeDocument(parse, parse.doc)).toBe("-  \n");
  });

  describe("an empty last item followed, after a blank line, by an indented line stays an island", () => {
    // CommonMark: an empty item takes no content after a blank line, so
    // `-\n\n  b` is a list and then a paragraph. `- Z\n\n  b` would be one
    // item holding both, and the serializer reuses the recorded gap for `b`:
    // typing into the empty item, or deleting it from under `- a`, would move
    // `b` into the list on reload. The list stays read-only instead.
    // Typing into the empty item is impossible here (the list is an island);
    // deleting the island writes the next block after the default separator,
    // so its indent (a gap byte, not the block's own) is not kept: the
    // behaviour of deleting any block before an indented paragraph.
    const cases: Array<{ source: string; list: string; deleted: string }> = [
      { source: "-\n\n  b\n", list: "-", deleted: "b\n" },
      { source: "Intro\n\n- a\n-\n\n  b\n", list: "- a\n-", deleted: "Intro\n\nb\n" },
      { source: "1.\n\n  b\n", list: "1.", deleted: "b\n" },
      { source: "-\n\n    b\n", list: "-", deleted: "    b\n" },
    ];
    const topLevelB = (source: string): void => {
      const parse = parseMarkdownToPm(source, schema);
      const last = parse.doc.child(parse.doc.childCount - 1);
      expect({ source, last: last.type.name, text: last.textContent }).toEqual({
        source,
        last: source.includes("    b") ? "codeBlock" : "paragraph",
        text: "b",
      });
    };
    for (const { source, list, deleted: wantDeleted } of cases) {
      it(`${JSON.stringify(source)}: the list is an exact island, the next block stays top-level`, () => {
        const parse = parseMarkdownToPm(source, schema);
        const index = parse.blocks.findIndex((b) => source.slice(b.from, b.to) === list);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(parse.blocks[index]!.editable).toBe(false);
        expect(parse.doc.child(index).attrs["rawText"]).toBe(list);
        expect(serializeDocument(parse, parse.doc)).toBe(source);
        topLevelB(source);
      });

      it(`${JSON.stringify(source)}: editing the next block keeps the list's bytes, and deleting the list keeps b top-level`, () => {
        const typed = edit(source, (doc, state) => {
          let at = -1;
          doc.descendants((node, pos) => {
            if (at < 0 && node.isText && node.text === "b") at = pos + 1;
            return at < 0;
          });
          return state.apply(state.tr.insertText("c", at)).doc;
        });
        expect(typed).toBe(source.replace(/b(\r?\n)$/, "bc$1"));
        const parse = parseMarkdownToPm(source, schema);
        const index = parse.blocks.findIndex((b) => source.slice(b.from, b.to) === list);
        const deleted = edit(source, (doc, state) => {
          let from = 0;
          for (let i = 0; i < index; i++) from += doc.child(i).nodeSize;
          return state.apply(state.tr.delete(from, from + doc.child(index).nodeSize)).doc;
        });
        expect(deleted).toBe(wantDeleted);
        topLevelB(deleted);
      });
    }

    it("a blank line and an unindented line after the empty item keep the list editable", () => {
      const doc = expectEditable("-\n\nb\n");
      expect(doc.child(0).type.name).toBe("bulletList");
      expect(edit("-\n\nb\n", (d, state) => state.apply(state.tr.insertText("Z", paragraphStart(d, ""))).doc)).toBe("- Z\n\nb\n");
    });

    it("an empty item that is not the list's last stays editable before an indented line the last item owns", () => {
      expectEditable("-\n- c\n\n  b\n");
    });
  });

  describe("the allow-list: any other shape holding an empty item stays an exact island (#1532 verify)", () => {
    // Editing or deleting the empty item rewrites the whole list block (its
    // empty paragraph has no source span to splice into), so each of these
    // would change OTHER content on reload: `b` becoming lazy text of a
    // filled item, a setext heading, a lost CR, a quote's or a nested list's
    // indentation normalized, a sibling's marker moved.
    const cases: Array<{ source: string; list: string }> = [
      { source: "-\nb\n", list: "-" },
      { source: "- a\n-\nb\n", list: "- a\n-" },
      { source: "1. a\n2.\nb\n", list: "1. a\n2." },
      { source: "-\n===\n", list: "-" },
      // No blank line before the list: CommonMark reads "-" as paragraph text
      // after indented code or a link reference definition.
      { source: "    code\n-\n", list: "-" },
      { source: "[x]: /u\n-\n", list: "-" },
      { source: "Intro\n\n-\r\n- c\n", list: "-\r\n- c" },
      { source: "> -\n>\n>   b\n", list: "> -\n>\n>   b" },
      { source: "- a\n\n  -\n\n    b\n", list: "- a\n\n  -\n\n    b" },
      { source: "- a\n\n  -\n", list: "- a\n\n  -" },
      // A sibling's two-space gap: deleting `c` would leave ` -` (the
      // serializer keeps the source's last content column).
      { source: "-\n-  c\n", list: "-\n-  c" },
      { source: " -\n - c\n", list: " -\n - c" },
      { source: " - a\n-\n", list: " - a\n-" },
      { source: "9. a\n10.\n", list: "9. a\n10." },
      { source: "- [ ] a\n-\n", list: "- [ ] a\n-" },
      { source: "-\n\n  b\n", list: "-" },
      { source: "-\n\n    b\n", list: "-" },
      // A list only arm 3 accepts (its bytes are not the serializer's) would
      // be rewritten in the serializer's form: `b` indented, `&amp;` as `&`.
      { source: "- a\nb\n-\n", list: "- a\nb\n-" },
      { source: "- a&amp;b\n-\n", list: "- a&amp;b\n-" },
      { source: "- a\n-\n\n- c\n", list: "- a\n-\n\n- c" },
      { source: "- a\n\n-\n- c\n", list: "- a\n\n-\n- c" },
    ];
    for (const { source, list } of cases) {
      it(`${JSON.stringify(source)}: the block is an island holding its bytes, and an untouched save is identical`, () => {
        const parse = parseMarkdownToPm(source, schema);
        const index = parse.blocks.findIndex((b) => source.slice(b.from, b.to) === list);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(parse.blocks[index]!.editable).toBe(false);
        expect(parse.doc.child(index).type.name).toBe("opaqueBlock");
        expect(parse.doc.child(index).attrs["rawText"]).toBe(list);
        expect(serializeDocument(parse, parse.doc)).toBe(source);
        const built = buildPmWithSpans(source, schema);
        expect(built.doc.eq(parse.doc)).toBe(true);
      });
    }

    it("the same lists without an empty item are unaffected (still editable)", () => {
      for (const source of ["- a\nb\n- c\n", "- a&amp;b\n- c\n", "-  c\n", " - c\n", "- [ ] a\n- b\n", "> - a\n"]) {
        expect(parseMarkdownToPm(source, schema).blocks.map((b) => b.editable)).toEqual([true]);
      }
    });
  });

  describe("the allowed shapes: filling, deleting or editing next to the empty item changes only the edit (#1532 verify)", () => {
    /** Delete the `n`th empty item, or its whole list when it is the list's only item. */
    const deleteEmptyItem = (doc: PMNode, state: EditorState): PMNode => {
      let range: [number, number] | null = null;
      doc.descendants((node, pos, parent) => {
        if (range !== null) return false;
        if (node.type.name === "listItem" && node.childCount === 1 && node.firstChild!.type.name === "paragraph" && node.firstChild!.childCount === 0) {
          if (parent !== null && parent.childCount === 1) {
            const listPos = doc.resolve(pos).before();
            range = [listPos, listPos + parent.nodeSize];
          } else {
            range = [pos, pos + node.nodeSize];
          }
        }
        return range === null;
      });
      if (range === null) throw new Error("no empty item");
      return state.apply(state.tr.delete(range[0], range[1])).doc;
    };
    /** Append `X` to the paragraph whose text is `text`. */
    const appendTo = (text: string) => (doc: PMNode, state: EditorState): PMNode => {
      const at = paragraphStart(doc, text) + text.length;
      return state.apply(state.tr.insertText("X", at)).doc;
    };
    const topTypes = (source: string): string[] => {
      const doc = parseMarkdownToPm(source, schema).doc;
      const out: string[] = [];
      doc.forEach((child) => out.push(`${child.type.name}:${child.textContent}`));
      return out;
    };

    const cases: Array<{
      source: string;
      typed: string;
      typedTop: string[];
      deleted: string;
      deletedTop: string[];
      sibling: string | null;
      siblingEdited: string | null;
    }> = [
      // The list's only item: deleting it deletes the list, and the document
      // keeps its final line break. Nothing sits next to it to edit.
      { source: "-\n", typed: "- Z\n", typedTop: ["bulletList:Z"], deleted: "\n", deletedTop: ["paragraph:"], sibling: null, siblingEdited: null },
      {
        source: "- a\n-\n",
        typed: "- a\n- Z\n",
        typedTop: ["bulletList:aZ"],
        deleted: "- a\n",
        deletedTop: ["bulletList:a"],
        sibling: "a",
        siblingEdited: "- aX\n-\n",
      },
      {
        source: "- a\n-\n- c\n",
        typed: "- a\n- Z\n- c\n",
        typedTop: ["bulletList:aZc"],
        deleted: "- a\n- c\n",
        deletedTop: ["bulletList:ac"],
        sibling: "c",
        siblingEdited: "- a\n-\n- cX\n",
      },
      {
        // A loose list keeps its blank lines (a mixed one is an island: arm 3).
        source: "- a\n\n-\n\n- c\n",
        typed: "- a\n\n- Z\n\n- c\n",
        typedTop: ["bulletList:aZc"],
        deleted: "- a\n\n- c\n",
        deletedTop: ["bulletList:ac"],
        sibling: "c",
        siblingEdited: "- a\n\n-\n\n- cX\n",
      },
      {
        source: "-\n\nb\n",
        typed: "- Z\n\nb\n",
        typedTop: ["bulletList:Z", "paragraph:b"],
        deleted: "b\n",
        deletedTop: ["paragraph:b"],
        sibling: "b",
        siblingEdited: "-\n\nbX\n",
      },
      {
        source: "1. a\n2.\n\nNext\n",
        typed: "1. a\n2. Z\n\nNext\n",
        typedTop: ["orderedList:aZ", "paragraph:Next"],
        deleted: "1. a\n\nNext\n",
        deletedTop: ["orderedList:a", "paragraph:Next"],
        sibling: "a",
        siblingEdited: "1. aX\n2.\n\nNext\n",
      },
    ];
    for (const c of cases) {
      it(`${JSON.stringify(c.source)}: typing into the empty item`, () => {
        const saved = edit(c.source, (doc, state) => state.apply(state.tr.insertText("Z", paragraphStart(doc, ""))).doc);
        expect(saved).toBe(c.typed);
        expectEditable(saved);
        expect(topTypes(saved)).toEqual(c.typedTop);
      });

      it(`${JSON.stringify(c.source)}: deleting the empty item`, () => {
        const saved = edit(c.source, deleteEmptyItem);
        expect(saved).toBe(c.deleted);
        if (saved.trim() !== "") expectEditable(saved);
        expect(topTypes(saved)).toEqual(c.deletedTop);
      });

      if (c.sibling !== null) {
        it(`${JSON.stringify(c.source)}: editing ${JSON.stringify(c.sibling)} next to the empty item`, () => {
          const saved = edit(c.source, appendTo(c.sibling!));
          expect(saved).toBe(c.siblingEdited);
          expectEditable(saved);
          expect(topTypes(saved)).toEqual(topTypes(c.source).map((t) => t.replace(new RegExp(`${c.sibling}(?=[^:]*$)`), `${c.sibling}X`)));
        });
      }
    }
  });
});

describe("md-to-pm: text typed after a chip on its own line saves exactly and reloads as an exact island (#1532 item 3)", () => {
  // Item 3 is NOT delivered as an editable reload: CommonMark reads a line that
  // opens with `<!--` as one html block, text after `-->` included, so the
  // saved bytes are never a paragraph of a chip and text to any other reader
  // (`*Y*` after the chip would show its asterisks), and the #760 property
  // suites (an editable block's bytes reparse to its own structure) refuse
  // such a block. The line stays a read-only island holding its exact bytes.
  const typeAfterChip = (source: string, index: number, text: string): string =>
    edit(source, (doc, state) => {
      let pos = 0;
      for (let i = 0; i <= index; i++) pos += doc.child(i).nodeSize;
      return state.apply(state.tr.insertText(text, pos - 1)).doc;
    });

  function expectChipLineIsland(source: string, line: string): void {
    const parse = parseMarkdownToPm(source, schema);
    const index = parse.blocks.findIndex((b) => source.slice(b.from, b.to) === line);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(parse.blocks[index]!.editable).toBe(false);
    expect(parse.doc.child(index).type.name).toBe("opaqueBlock");
    expect(parse.doc.child(index).attrs["rawText"]).toBe(line);
    expect(serializeDocument(parse, parse.doc)).toBe(source);
  }

  it("between two paragraph lines: the save is exact and the line reloads as an island", () => {
    const saved = typeAfterChip(`Para\n${MARKER}\nMore\n`, 1, " Y");
    expect(saved).toBe(`Para\n${MARKER} Y\nMore\n`);
    expectChipLineIsland(saved, `${MARKER} Y`);
  });

  it("alone in the document", () => {
    const saved = typeAfterChip(`${MARKER}\n`, 0, " Y");
    expect(saved).toBe(`${MARKER} Y\n`);
    expectChipLineIsland(saved, `${MARKER} Y`);
  });

  it("with formatting and a second chip after the text", () => {
    const second = MARKER.replace("01HZXK7M2QW9RT5Y8N3P6B4VCD", "01HZXK7M2QW9RT5Y8N3P6B4VCE");
    expectChipLineIsland(`Para\n\n${MARKER} *Y* and ${second}\n`, `${MARKER} *Y* and ${second}`);
  });

  it("glued to the chip (no space)", () => {
    expectChipLineIsland(`Para\n\n${MARKER}Y\n`, `${MARKER}Y`);
  });

  it("a plain comment followed by text stays an island", () => {
    const parse = parseMarkdownToPm("<!-- note --> Y\n", schema);
    expect(parse.blocks.map((b) => b.editable)).toEqual([false]);
  });
});

describe("the span builder agrees with the projection on both shapes (#1532)", () => {
  const second = MARKER.replace("01HZXK7M2QW9RT5Y8N3P6B4VCD", "01HZXK7M2QW9RT5Y8N3P6B4VCE");
  const sources = [
    "-\n",
    "Intro\n\n-\n",
    "- a\n-\n- b\n",
    "- a\n\n  -\n",
    "-\n-  c\n",
    "> -\n>\n>   b\n",
    "-\n\n  b\n",
    "- a\n-\n\n  b\n",
    "-\n\nb\n",
    `Para\n${MARKER} Y\nMore\n`,
    `${MARKER} *Y* and ${second}\n`,
  ];
  for (const source of sources) {
    it(JSON.stringify(source), () => {
      const parse = parseMarkdownToPm(source, schema);
      const built = buildPmWithSpans(source, schema);
      expect(built.doc.eq(parse.doc)).toBe(true);
      // Every text leaf's span holds its text.
      built.doc.descendants((node) => {
        if (node.isText) {
          const span = built.spans.get(node);
          expect(span).toBeDefined();
          expect(source.slice(span!.from, span!.to).replace(/[*_]/g, "")).toBe(node.text);
        }
        if (node.type.name === "markerChip") {
          const span = built.spans.get(node);
          expect(source.slice(span!.from, span!.to)).toBe(node.attrs["rawText"]);
        }
        return true;
      });
    });
  }
});

describe("comment anchors in the newly editable shapes quote the selected words, or fail closed (#1532)", () => {
  /** Anchor the first occurrence of `word` in the projected doc. */
  function anchor(source: string, word: string) {
    const parse = parseMarkdownToPm(source, schema);
    let at = -1;
    parse.doc.descendants((node, pos) => {
      if (at >= 0) return false;
      if (node.isText && node.text!.includes(word)) at = pos + node.text!.indexOf(word);
      return at < 0;
    });
    if (at < 0) throw new Error(`no ${word}`);
    return pmSelectionToAnchor(parse.doc, at, at + word.length, parse);
  }

  for (const source of ["- ab\n-\n", "-\n- ab\n", "- x\n-\n- ab\n", "1. x\n2.\n3. ab\n"]) {
    it(`a word in a list with an empty item: ${JSON.stringify(source)}`, () => {
      expect(anchor(source, "ab")).toEqual({ ok: true, hint: { quote: "ab", spliceByteOffset: source.indexOf("ab") } });
    });
  }

  it("a word typed after a chip on its own line is inside an island, which projects no text to select", () => {
    const source = `Para\n${MARKER} Yes\nMore\n`;
    expect(() => anchor(source, "Yes")).toThrow("no Yes");
  });
});
