// @vitest-environment jsdom
//
// #1172 Unit 4 (spec table-editing-and-row-anchors D11, D13; invariant 10): an
// editable table on the live Edit surface.
//
//  - Only cell text is editable. A delete that crosses a table's edge, and
//    Select-All + Delete, remove the prose on either side and leave every
//    table byte-identical, never twice; a delete inside one table clears only
//    the selected cells; a block dropped into a cell is undone.
//  - `fixTables` dispatches nothing on load: admission only lets in
//    rectangular tables.
//  - Tab / Shift-Tab, Enter and Shift-Enter behave as D13 says, and paste into
//    a cell inserts text only.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Editor } from "@tiptap/core";
import { Slice, type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import { CellSelection, fixTables } from "@tiptap/pm/tables";

import { serializeMarker, type Annotation } from "@draftmesh/contracts";

import { tableSafeCommentAnchor } from "../../src/editor/anchor-hints";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { pmSelectionToAnchor } from "../../src/editor/pm/pm-selection-anchor";
import {
  TABLE_ROW_EDIT,
  deleteRow,
  insertRowBelow,
  tableGuardKey,
  tableRowAtSelection,
} from "../../src/editor/pm/pm-table-view";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const TABLE = "| Owner | Status |\n| :---- | -----: |\n| Raj   | Yes    |\n| Ana   | No     |";
const SOURCE = `Before the table.\n\n${TABLE}\n\nAfter the table.\n`;

async function mount(
  source: string,
  capture?: "suggest"
): Promise<{ editor: Editor; ref: React.RefObject<PmEditorHandle | null>; container: HTMLElement }> {
  const ref = createRef<PmEditorHandle>();
  const { container } = await act(async () =>
    render(capture === "suggest" ? <PmEditor ref={ref} source={source} mode="suggest" /> : <PmEditor ref={ref} source={source} />)
  );
  return { editor: ref.current!.editor!, ref, container };
}

/** The PM position AT cell (row, column) of the `nth` table in `doc`. */
function cellAt(doc: PMNode, row: number, column: number, nth = 0): number {
  let seen = 0;
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.type.name !== "table") return true;
    if (seen++ !== nth) return false;
    let at = pos + 1;
    for (let r = 0; r < row; r++) at += node.child(r).nodeSize;
    at += 1;
    for (let c = 0; c < column; c++) at += node.child(row).child(c).nodeSize;
    found = at;
    return false;
  });
  if (found === -1) throw new Error(`no table #${nth}`);
  return found;
}

/** The PM position just inside `text` (its first character) in `doc`. */
function textPos(doc: PMNode, text: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && node.text!.includes(text)) found = pos + node.text!.indexOf(text);
    return true;
  });
  if (found === -1) throw new Error(`no text ${text}`);
  return found;
}

function press(editor: Editor, key: string, init: KeyboardEventInit = {}): boolean {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  let handled = false;
  act(() => {
    handled = editor.view.someProp("handleKeyDown", (f) => f(editor.view, event)) ?? false;
  });
  return handled;
}

function select(editor: Editor, from: number, to = from): void {
  act(() => {
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to)));
  });
}

function tables(editor: Editor): number {
  let count = 0;
  editor.state.doc.descendants((node) => {
    if (node.type.name === "table") count++;
    return node.type.name !== "table";
  });
  return count;
}

describe("an editable table on the Edit surface (#1172 Unit 4)", () => {
  it("renders real table markup: th scope=col for the header, td for the body, alignment as a style, in a scroll wrapper", async () => {
    const { container } = await mount(SOURCE);
    const wrap = container.querySelector(".ProseMirror > .pm-table-wrap");
    expect(wrap).not.toBeNull();
    const table = wrap!.querySelector("table[data-dm-table]") as HTMLTableElement;
    const headers = [...table.querySelectorAll("th")];
    expect(headers.map((th) => th.getAttribute("scope"))).toEqual(["col", "col"]);
    expect(headers.map((th) => th.textContent)).toEqual(["Owner", "Status"]);
    expect(table.querySelectorAll("td")).toHaveLength(4);
    expect((table.querySelectorAll("td")[1] as HTMLElement).style.textAlign).toBe("right");
    expect(container.querySelector(".pm-island")).toBeNull();
  });

  it("fixTables dispatches nothing on load, and an untouched document serializes back unchanged", async () => {
    const { editor, ref } = await mount(SOURCE);
    expect(fixTables(editor.state)).toBeUndefined();
    expect(ref.current!.serialize()).toBe(SOURCE);
  });

  it("typing in a cell changes that cell's content and nothing else", async () => {
    const { editor, ref } = await mount(SOURCE);
    act(() => {
      editor.commands.insertContentAt(textPos(editor.state.doc, "Yes") + 3, "!");
    });
    expect(ref.current!.serialize()).toBe(SOURCE.replace("| Raj   | Yes    |", "| Raj   | Yes!    |"));
  });

  // #1295 / spec D14: the engine re-anchors a row-line comment only when a
  // save changes EXACTLY ONE row line of the table and leaves the marker's own
  // bytes alone. Typing in one cell must produce exactly that shape.
  it("typing in another cell of a row a comment is anchored on changes that row line only, and the marker line stays byte-identical", async () => {
    const ROW1 = "| Boss wall at port | 2.60 mm | | **TBD** |";
    const ser = serializeMarker({
      type: "comment",
      id: "c-row-1295",
      author: "Dana",
      status: "open",
      replies: [],
      anchor: ROW1,
      payload: { text: "Which boss is this?" },
      spliceByteOffset: 0,
      timestamp: "2026-10-25T00:00:00.000Z",
    } as Annotation);
    if (!ser.ok) throw new Error("serializeMarker failed");
    const markerLine = ser.marker;
    const source =
      "Intro.\n\n| Feature | Value | Owner | Status |\n| --- | --- | --- | --- |\n" +
      `${ROW1}\n| Boss wall at lid | 2.60 mm | | **TBD** |\n${markerLine}\n\nAfter.\n`;
    const { editor, ref } = await mount(source);
    const at = textPos(editor.state.doc, "2.60 mm") + 3; // the "0" of the first row's 2.60
    act(() => {
      editor.commands.insertContentAt({ from: at, to: at + 1 }, "8");
    });
    const out = ref.current!.serialize();
    if (out === null) throw new Error("serialize returned null");
    const before = source.split("\n");
    const after = out.split("\n");
    expect(after).toHaveLength(before.length);
    const changed = before.flatMap((line, i) => (line === after[i] ? [] : [i]));
    expect(changed).toHaveLength(1);
    expect(before[changed[0]!]).toBe(ROW1);
    expect(after[changed[0]!]).toBe("| Boss wall at port | 2.68 mm | | **TBD** |");
    expect(out).toContain(`\n${markerLine}\n`);
    expect(after[before.indexOf(markerLine)]).toBe(markerLine);
  });

  describe("destructive edits keep the island rule (D11)", () => {
    it("a delete from the prose above to the prose below leaves the table byte-identical, once", async () => {
      const { editor, ref } = await mount(SOURCE);
      const from = textPos(editor.state.doc, "Before") + "Before".length;
      const doc = editor.state.doc;
      let to = -1;
      doc.descendants((node, pos) => {
        if (node.isText && node.text === "After the table.") to = pos + "After".length;
      });
      select(editor, from, to);
      act(() => {
        editor.commands.deleteSelection();
      });
      expect(ref.current!.serialize()).toBe(`Before\n\n${TABLE}\n\n the table.\n`);
      expect(tables(editor)).toBe(1);
      expect(editor.state.selection.from).toBe(from);
    });

    it("a delete from the prose above into a cell deletes only the prose, leaving the table whole", async () => {
      const { editor, ref } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "the table."), textPos(editor.state.doc, "Raj") + 2);
      act(() => {
        editor.commands.deleteSelection();
      });
      expect(ref.current!.serialize()).toBe(`Before \n\n${TABLE}\n\nAfter the table.\n`);
      expect(tables(editor)).toBe(1);
    });

    it("Backspace over that selection does the same, and undo restores everything", async () => {
      const { editor, ref } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "the table."), textPos(editor.state.doc, "Raj") + 2);
      expect(press(editor, "Backspace")).toBe(true);
      expect(ref.current!.serialize()).toBe(`Before \n\n${TABLE}\n\nAfter the table.\n`);
      act(() => {
        editor.commands.undo();
      });
      expect(ref.current!.serialize()).toBe(SOURCE);
    });

    it("typing over a selection that crosses the table replaces the prose only", async () => {
      const { editor, ref } = await mount(SOURCE);
      const from = textPos(editor.state.doc, "the table.");
      // One character into the cell: prosemirror-tables narrows a selection
      // that ends at a cell's very start to the block it began in.
      select(editor, from, textPos(editor.state.doc, "Ana") + 1);
      act(() => {
        const to = editor.state.selection.to;
        editor.view.someProp("handleTextInput", (f) => f(editor.view, from, to, "Z", () => editor.state.tr.insertText("Z", from, to)));
      });
      expect(ref.current!.serialize()).toBe(`Before Z\n\n${TABLE}\n\nAfter the table.\n`);
    });

    it("Select-All + Delete keeps every table (two identical ones stay two) and removes the prose", async () => {
      const source = `Intro.\n\n${TABLE}\n\nBetween.\n\n${TABLE}\n\nTrailing.\n`;
      const { editor, ref } = await mount(source);
      act(() => {
        editor.commands.selectAll();
        editor.commands.deleteSelection();
      });
      expect(tables(editor)).toBe(2);
      // The emptied last paragraph keeps its blank-line gap, as an emptied
      // paragraph does anywhere (pm-serialize.ts aligns it as a dirty block).
      expect(ref.current!.serialize()).toBe(`${TABLE}\n\n${TABLE}\n\n\n`);
      expect(editor.state.doc.lastChild!.type.name).toBe("paragraph");
    });

    it("a delete inside one table clears only the selected cells", async () => {
      const { editor, ref } = await mount(SOURCE);
      act(() => {
        const doc = editor.state.doc;
        editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(doc, cellAt(doc, 1, 0), cellAt(doc, 1, 1))));
      });
      expect(press(editor, "Backspace")).toBe(true);
      expect(ref.current!.serialize()).toBe(SOURCE.replace("| Raj   | Yes    |", "|    |     |"));
    });

    it("a block inserted into a cell is undone, as is deleting the whole table", async () => {
      const { editor, ref } = await mount(SOURCE);
      const { schema } = editor;
      act(() => {
        editor.view.dispatch(
          editor.state.tr.insert(textPos(editor.state.doc, "Raj"), schema.nodes.paragraph!.create(null, schema.text("x")))
        );
      });
      expect(ref.current!.serialize()).toBe(SOURCE);
      act(() => {
        const start = cellAt(editor.state.doc, 0, 0) - 2;
        const table = editor.state.doc.nodeAt(start)!;
        editor.view.dispatch(editor.state.tr.delete(start, start + table.nodeSize));
      });
      expect(ref.current!.serialize()).toBe(SOURCE);
    });

    it("Backspace at the start of the paragraph after the table, and Delete at the end of the one before, change nothing", async () => {
      const { editor, ref } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "After"));
      press(editor, "Backspace");
      select(editor, textPos(editor.state.doc, "table.") + "table.".length);
      press(editor, "Delete");
      expect(ref.current!.serialize()).toBe(SOURCE);
      expect(tables(editor)).toBe(1);
    });
  });

  describe("keys (D13)", () => {
    it("Tab moves to the next cell and Shift-Tab back", async () => {
      const { editor } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "Raj") + 1);
      expect(press(editor, "Tab")).toBe(true);
      const yes = cellAt(editor.state.doc, 1, 1);
      expect(editor.state.selection.from).toBeGreaterThan(yes);
      expect(editor.state.selection.to).toBeLessThan(yes + editor.state.doc.nodeAt(yes)!.nodeSize);
      expect(press(editor, "Tab", { shiftKey: true })).toBe(true);
      const raj = cellAt(editor.state.doc, 1, 0);
      expect(editor.state.selection.from).toBeGreaterThan(raj);
      expect(editor.state.selection.to).toBeLessThan(yes);
    });

    it("Tab in the last cell leaves the table and never adds a row", async () => {
      const { editor, ref } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "No") + 1);
      expect(press(editor, "Tab")).toBe(true);
      expect(editor.state.selection.$from.parent.textContent).toBe("After the table.");
      expect(ref.current!.serialize()).toBe(SOURCE);
    });

    it("leaving a table that ends the document adds an empty paragraph, which writes no bytes", async () => {
      const { editor, ref } = await mount(`${TABLE}\n`);
      select(editor, textPos(editor.state.doc, "No") + 1);
      expect(press(editor, "Tab")).toBe(true);
      expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");
      expect(ref.current!.serialize()).toBe(`${TABLE}\n`);
    });

    it("Shift-Tab in the first cell leaves the table backwards", async () => {
      const { editor } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "Owner"));
      expect(press(editor, "Tab", { shiftKey: true })).toBe(true);
      expect(editor.state.selection.$from.parent.textContent).toBe("Before the table.");
    });

    it("Enter moves to the cell below, then out past the last row; Shift-Enter does nothing", async () => {
      const { editor, ref } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "Raj") + 1);
      expect(press(editor, "Enter")).toBe(true);
      const ana = cellAt(editor.state.doc, 2, 0);
      expect(editor.state.selection.from).toBe(ana + 1 + "Ana".length);
      expect(press(editor, "Enter", { shiftKey: true })).toBe(true);
      expect(ref.current!.serialize()).toBe(SOURCE);
      expect(press(editor, "Enter")).toBe(true);
      expect(editor.state.selection.$from.parent.textContent).toBe("After the table.");
      expect(ref.current!.serialize()).toBe(SOURCE);
    });
  });

  it("paste into a cell inserts text only, line breaks folded to one space", async () => {
    const { editor, ref } = await mount(SOURCE);
    select(editor, textPos(editor.state.doc, "Yes"), textPos(editor.state.doc, "Yes") + 3);
    const event = { clipboardData: { getData: (type: string) => (type === "text/plain" ? "Partly\n\nyes" : "") } };
    act(() => {
      editor.view.someProp("handlePaste", (f) => f(editor.view, event as unknown as ClipboardEvent, Slice.empty));
    });
    expect(ref.current!.serialize()).toBe(SOURCE.replace("| Raj   | Yes    |", "| Raj   | Partly yes    |"));
    expect(tables(editor)).toBe(1);
  });

  it("a Comment on a cell quotes that cell's bytes, and a value that repeats widens to its row (D3)", async () => {
    const source = "Yes, prose says Yes.\n\n| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R2 | Yes |\n";
    const { editor } = await mount(source);
    const parse = parseMarkdownToPm(source, editor.schema);
    // The second row's "Yes": the cell spans place it on its own bytes, not
    // the prose's or the first row's copy.
    const cell = cellAt(editor.state.doc, 2, 1);
    const result = pmSelectionToAnchor(editor.state.doc, cell + 1, cell + 4, parse);
    expect(result).toEqual({ ok: true, hint: { quote: "Yes", spliceByteOffset: source.lastIndexOf("Yes") } });
    if (!result.ok) return;
    expect(tableSafeCommentAnchor(source, result.hint)).toEqual({
      quote: "| R2 | Yes |",
      spliceByteOffset: source.indexOf("| R2 | Yes |"),
    });
  });

  describe("review regressions", () => {
    it("typing over Select-All puts the text before the table, never into its first cell", async () => {
      const { editor, ref } = await mount(SOURCE);
      act(() => {
        editor.commands.selectAll();
      });
      const { from, to } = editor.state.selection;
      act(() => {
        editor.view.someProp("handleTextInput", (f) => f(editor.view, from, to, "Z", () => editor.state.tr.insertText("Z", from, to)));
      });
      expect(ref.current!.serialize()).toBe(`Z\n\n${TABLE}\n\n\n`);
    });

    it("pasting a line over Select-All lands before the table too", async () => {
      const { editor, ref } = await mount(SOURCE);
      act(() => {
        editor.commands.selectAll();
      });
      const event = { clipboardData: { getData: () => "Hello", files: [] } };
      const slice = new Slice(editor.schema.nodes.paragraph!.create(null, editor.schema.text("Hello")).content, 0, 0);
      act(() => {
        editor.view.someProp("handlePaste", (f) => f(editor.view, event as unknown as ClipboardEvent, slice));
      });
      expect(ref.current!.serialize()).toBe(`Hello\n\n${TABLE}\n\n\n`);
    });

    it("an image-only paste into a cell is left to the image upload, and the cell's text stays", async () => {
      const { editor, ref } = await mount(SOURCE);
      select(editor, textPos(editor.state.doc, "Raj"), textPos(editor.state.doc, "Raj") + 3);
      const file = new File(["x"], "a.png", { type: "image/png" });
      const event = { clipboardData: { getData: () => "", files: [file] } };
      let handled: boolean | void | undefined;
      act(() => {
        handled = editor.view.someProp("handlePaste", (f) => f(editor.view, event as unknown as ClipboardEvent, Slice.empty));
      });
      expect(handled).toBeFalsy();
      expect(ref.current!.serialize()).toBe(SOURCE);
    });

    it("a cell edit GFM cannot write (a code span holding \\|) is refused, never saved as a ragged row", async () => {
      const errors: unknown[] = [];
      const ref = createRef<PmEditorHandle>();
      await act(async () => render(<PmEditor ref={ref} source={SOURCE} onSerializeError={(e) => errors.push(e)} />));
      const editor = ref.current!.editor!;
      const at = textPos(editor.state.doc, "Raj");
      act(() => {
        editor.view.dispatch(editor.state.tr.replaceWith(at, at + 3, editor.schema.text("a\\|", [editor.schema.marks.code!.create()])));
      });
      // #1461 U5.4: the edit serializes nothing; the caller's serialize()
      // refuses it, reported once.
      expect(ref.current!.serialize()).toBeNull();
      expect(ref.current!.serialize()).toBeNull();
      expect(errors).toHaveLength(1);
    });

    it("a whole-cell selection over an escaped pipe quotes every byte of the cell", async () => {
      const source = "| a | b |\n|---|---|\n| x\\|y | z |\n";
      const { editor } = await mount(source);
      const parse = parseMarkdownToPm(source, editor.schema);
      const cell = cellAt(editor.state.doc, 1, 0);
      const result = pmSelectionToAnchor(editor.state.doc, cell + 1, cell + 4, parse);
      expect(result).toEqual({ ok: true, hint: { quote: "x\\|y", spliceByteOffset: source.indexOf("x\\|y") } });
    });
  });
});

// #1172 Unit 5 (spec D10, D13): under suggest capture the same table is a
// node, with the D13 keys and without the Edit-only guard; a type-over in a
// cell is captured as pending marks and writes no bytes.
describe("an editable table on the Suggest surface (#1172 Unit 5)", () => {
  it("projects the table as a node, keeps the keys, and leaves the Edit-only guard out", async () => {
    const { editor, container } = await mount(SOURCE, "suggest");
    expect(container.querySelector("table[data-dm-table]")).not.toBeNull();
    expect(container.querySelector(".pm-island[data-kind='Table']")).toBeNull();
    expect(tableGuardKey.getState(editor.state)).toBeUndefined();

    select(editor, textPos(editor.state.doc, "Raj") + 1);
    expect(press(editor, "Tab")).toBe(true);
    const yes = cellAt(editor.state.doc, 1, 1);
    expect(editor.state.selection.from).toBeGreaterThan(yes);
    // Enter navigates to the cell below instead of being swallowed as a block split.
    expect(press(editor, "Enter")).toBe(true);
    const no = cellAt(editor.state.doc, 2, 1);
    expect(editor.state.selection.from).toBe(no + 1 + "No".length);
    expect(press(editor, "Enter", { shiftKey: true })).toBe(true);
    expect(tables(editor)).toBe(1);
  });

  it("Tab from the last cell and Enter past the last row of a document-final table still leave it, writing no bytes", async () => {
    const { editor, ref } = await mount(`${TABLE}\n`, "suggest");
    select(editor, textPos(editor.state.doc, "No") + 1);
    expect(press(editor, "Tab")).toBe(true);
    expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");
    expect(ref.current!.serialize()).toBe(`${TABLE}\n`);
    select(editor, textPos(editor.state.doc, "Ana") + 1);
    expect(press(editor, "Enter")).toBe(true);
    expect(editor.state.selection.$from.parent.type.name).toBe("paragraph");
    expect(ref.current!.serialize()).toBe(`${TABLE}\n`);
  });

  it("Backspace in a cell strikes the character as a pending deletion; the file is unchanged until the flush", async () => {
    const { editor, ref } = await mount(SOURCE, "suggest");
    const yes = textPos(editor.state.doc, "Yes");
    select(editor, yes + 3);
    expect(press(editor, "Backspace")).toBe(true);
    const cell = editor.state.doc.nodeAt(cellAt(editor.state.doc, 1, 1))!;
    expect(cell.textContent).toBe("Yes");
    const struck = cell.lastChild!;
    expect(struck.marks.some((m) => m.type.name === "suggestDel")).toBe(true);
    expect(ref.current!.serialize()).toBe(SOURCE);
  });
});

// #1172 Unit 6 (spec D9 Phase 3, D13; invariant 13 Edit half): insert row
// below and delete row write exactly one added or removed line, keeping every
// other line's bytes (indent, edge pipes, padding, CRLF) as they were.
describe("rows (#1172 Unit 6)", () => {
  /** Mod-Alt-<key>, Mod being Ctrl off a Mac (prosemirror-keymap's rule). */
  const MOD = /Mac|iP(hone|[oa]d)/.test(navigator.platform) ? { metaKey: true, altKey: true } : { ctrlKey: true, altKey: true };

  /** Run `command` on the editor, as its key would. */
  function run(editor: Editor, command: (state: Editor["state"], dispatch?: (tr: Transaction) => void) => boolean): boolean {
    let result = false;
    act(() => {
      result = command(editor.state, (tr) => editor.view.dispatch(tr));
    });
    return result;
  }

  function rowCount(editor: Editor): number {
    let rows = -1;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "table") rows = node.childCount;
      return node.type.name !== "table";
    });
    return rows;
  }

  // Raj's pads (" " before, "   " / "    " after) around two empty cells.
  const NEW_ROW = "|    |     |";

  it("names the selection's row: index, body rows, first cell, deletable", async () => {
    const { editor } = await mount(SOURCE);
    select(editor, textPos(editor.state.doc, "Yes") + 1);
    const info = tableRowAtSelection(editor.state)!;
    expect(info).toMatchObject({ rowIndex: 1, bodyRows: 2, firstCellText: "Raj", deletable: true });
    expect(editor.state.doc.nodeAt(info.rowPos)!.type.name).toBe("tableRow");
    expect(editor.state.doc.nodeAt(info.tablePos)!.type.name).toBe("table");
    select(editor, textPos(editor.state.doc, "Status"));
    expect(tableRowAtSelection(editor.state)).toMatchObject({ rowIndex: 0, firstCellText: "Owner", deletable: false });
    act(() => {
      const doc = editor.state.doc;
      editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(doc, cellAt(doc, 2, 1), cellAt(doc, 1, 0))));
    });
    expect(tableRowAtSelection(editor.state)).toMatchObject({ rowIndex: 2, firstCellText: "Ana" });
    select(editor, textPos(editor.state.doc, "Before"));
    expect(tableRowAtSelection(editor.state)).toBeNull();
    expect(insertRowBelow(editor.state)).toBe(false);
    expect(deleteRow(editor.state)).toBe(false);
  });

  it("insert row below a body row writes exactly one added line, and typing in it changes only that line", async () => {
    const { editor, ref } = await mount(SOURCE);
    select(editor, textPos(editor.state.doc, "Raj") + 1);
    expect(run(editor, insertRowBelow)).toBe(true);
    const expected = SOURCE.replace("| Raj   | Yes    |\n", `| Raj   | Yes    |\n${NEW_ROW}\n`);
    expect(ref.current!.serialize()).toBe(expected);
    const cell = cellAt(editor.state.doc, 2, 0);
    expect(editor.state.selection.from).toBe(cell + 1);
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("Bob"));
    });
    expect(ref.current!.serialize()).toBe(expected.replace(`${NEW_ROW}\n`, "| Bob   |     |\n"));
    expect(fixTables(editor.state)).toBeUndefined();
  });

  it("insert row below the header gives a first body row of tableCell; delete row refuses the header", async () => {
    const { editor, ref } = await mount(SOURCE);
    select(editor, textPos(editor.state.doc, "Owner") + 1);
    let dispatched = 0;
    expect(deleteRow(editor.state, () => dispatched++)).toBe(false);
    expect(dispatched).toBe(0);
    expect(ref.current!.serialize()).toBe(SOURCE);

    expect(run(editor, insertRowBelow)).toBe(true);
    // The header's pads: one space either side of each cell.
    expect(ref.current!.serialize()).toBe(SOURCE.replace("| :---- | -----: |\n", "| :---- | -----: |\n|  |  |\n"));
    const table = editor.state.doc.nodeAt(cellAt(editor.state.doc, 0, 0) - 2)!;
    expect(table.child(1).firstChild!.type.name).toBe("tableCell");
    expect(table.child(1).lastChild!.attrs["align"]).toBe("right");
    expect(fixTables(editor.state)).toBeUndefined();
  });

  it("delete row removes exactly that line; deleting the last body row leaves a header-only table that reloads as a table", async () => {
    const { editor, ref } = await mount(SOURCE);
    select(editor, textPos(editor.state.doc, "Raj") + 1);
    expect(run(editor, deleteRow)).toBe(true);
    expect(ref.current!.serialize()).toBe(SOURCE.replace("| Raj   | Yes    |\n", ""));
    // The caret moves to the row that now has that index.
    expect(editor.state.selection.$from.parent.textContent).toBe("Ana");
    expect(run(editor, deleteRow)).toBe(true);
    const headerOnly = "Before the table.\n\n| Owner | Status |\n| :---- | -----: |\n\nAfter the table.\n";
    expect(ref.current!.serialize()).toBe(headerOnly);
    expect(editor.state.selection.$from.parent.textContent).toBe("Owner");
    expect(rowCount(editor)).toBe(1);

    cleanup();
    const reloaded = await mount(headerOnly);
    expect(reloaded.editor.state.doc.child(1).type.name).toBe("table");
    expect(reloaded.ref.current!.serialize()).toBe(headerOnly);
    const parsed = parseMarkdownToPm(headerOnly, reloaded.editor.schema);
    expect(parsed.doc.child(1).type.name).toBe("table");
  });

  it("a CRLF table keeps every line's CRLF, including a table that ends the file with no final EOL", async () => {
    const crlf = "| a | b |\r\n| --- | --- |\r\n| c | d |\r\n| e | f |\r\n";
    const { editor, ref } = await mount(crlf);
    select(editor, textPos(editor.state.doc, "c") + 1);
    expect(run(editor, insertRowBelow)).toBe(true);
    expect(ref.current!.serialize()).toBe("| a | b |\r\n| --- | --- |\r\n| c | d |\r\n|  |  |\r\n| e | f |\r\n");
    act(() => {
      editor.commands.undo();
    });
    expect(ref.current!.serialize()).toBe(crlf);
    select(editor, textPos(editor.state.doc, "e") + 1);
    expect(run(editor, deleteRow)).toBe(true);
    expect(ref.current!.serialize()).toBe("| a | b |\r\n| --- | --- |\r\n| c | d |\r\n");
    cleanup();

    const open = "| a | b |\r\n| --- | --- |\r\n| c | d |";
    const second = await mount(open);
    select(second.editor, textPos(second.editor.state.doc, "c") + 1);
    expect(run(second.editor, insertRowBelow)).toBe(true);
    expect(second.ref.current!.serialize()).toBe(`${open}\r\n|  |  |`);
    expect(run(second.editor, deleteRow)).toBe(true);
    expect(second.ref.current!.serialize()).toBe(open);
    select(second.editor, textPos(second.editor.state.doc, "c") + 1);
    expect(run(second.editor, deleteRow)).toBe(true);
    // The delimiter row is now the file's last line, and ends as `| c | d |` did.
    expect(second.ref.current!.serialize()).toBe("| a | b |\r\n| --- | --- |");
    select(second.editor, textPos(second.editor.state.doc, "a") + 1);
    expect(run(second.editor, insertRowBelow)).toBe(true);
    expect(second.ref.current!.serialize()).toBe("| a | b |\r\n| --- | --- |\r\n|  |  |");
  });

  it("an indented pipe-less compact table keeps its indent and pipe style; a new row's blank edges get GFM's edge pipes", async () => {
    const source = "Intro.\n\n  a|b\n  -|-\n  c|d\n\nEnd.\n";
    const { editor, ref } = await mount(source);
    select(editor, textPos(editor.state.doc, "c") + 1);
    expect(run(editor, insertRowBelow)).toBe(true);
    const inserted = "Intro.\n\n  a|b\n  -|-\n  c|d\n  |||\n\nEnd.\n";
    expect(ref.current!.serialize()).toBe(inserted);
    // Below the header, the indent comes from the delimiter row.
    select(editor, textPos(editor.state.doc, "a") + 1);
    expect(run(editor, insertRowBelow)).toBe(true);
    expect(ref.current!.serialize()).toBe("Intro.\n\n  a|b\n  -|-\n  |||\n  c|d\n  |||\n\nEnd.\n");
    expect(run(editor, deleteRow)).toBe(true);
    expect(ref.current!.serialize()).toBe(inserted);
    select(editor, textPos(editor.state.doc, "c") + 1);
    expect(run(editor, deleteRow)).toBe(true);
    expect(ref.current!.serialize()).toBe("Intro.\n\n  a|b\n  -|-\n  |||\n\nEnd.\n");

    cleanup();
    // GFM reads `|||` as two empty cells: the result reloads as the same table.
    const reloaded = await mount(inserted);
    expect(reloaded.editor.state.doc.child(1).type.name).toBe("table");
    expect(rowCount(reloaded.editor)).toBe(3);
    expect(reloaded.ref.current!.serialize()).toBe(inserted);
  });

  it("undo restores the exact source; the guard lets a TABLE_ROW_EDIT through but still reverts a plain row insert", async () => {
    const { editor, ref } = await mount(SOURCE);
    select(editor, textPos(editor.state.doc, "Ana") + 1);
    expect(run(editor, insertRowBelow)).toBe(true);
    expect(rowCount(editor)).toBe(4);
    act(() => {
      editor.commands.undo();
    });
    expect(ref.current!.serialize()).toBe(SOURCE);
    act(() => {
      editor.commands.redo();
    });
    expect(ref.current!.serialize()).toBe(SOURCE.replace("| Ana   | No     |\n", "| Ana   | No     |\n|    |      |\n"));
    act(() => {
      editor.commands.undo();
    });

    const doc = editor.state.doc;
    const table = doc.nodeAt(cellAt(doc, 0, 0) - 2)!;
    const at = cellAt(doc, 1, 0) - 1 + table.child(1).nodeSize;
    const copy = table.child(1).copy(table.child(1).content);
    act(() => {
      editor.view.dispatch(editor.state.tr.insert(at, copy));
    });
    expect(ref.current!.serialize()).toBe(SOURCE);
    expect(rowCount(editor)).toBe(3);
    act(() => {
      editor.view.dispatch(editor.state.tr.insert(at, copy).setMeta(TABLE_ROW_EDIT, true));
    });
    expect(rowCount(editor)).toBe(4);
    expect(fixTables(editor.state)).toBeUndefined();
  });

  it("Mod-Alt-Enter inserts and Mod-Alt-Backspace deletes in Edit; outside a table they fall through", async () => {
    const { editor, ref } = await mount(SOURCE);
    select(editor, textPos(editor.state.doc, "Raj") + 1);
    expect(press(editor, "Enter", MOD)).toBe(true);
    expect(ref.current!.serialize()).toBe(SOURCE.replace("| Raj   | Yes    |\n", `| Raj   | Yes    |\n${NEW_ROW}\n`));
    expect(fixTables(editor.state)).toBeUndefined();
    expect(press(editor, "Backspace", MOD)).toBe(true);
    expect(ref.current!.serialize()).toBe(SOURCE);
    // The header is never deleted, and in prose neither key does anything here.
    select(editor, textPos(editor.state.doc, "Owner") + 1);
    press(editor, "Backspace", MOD);
    expect(ref.current!.serialize()).toBe(SOURCE);
    select(editor, textPos(editor.state.doc, "Before") + 1);
    press(editor, "Enter", MOD);
    press(editor, "Backspace", MOD);
    expect(rowCount(editor)).toBe(3);
    expect(insertRowBelow(editor.state)).toBe(false);
  });

  it("under suggest capture neither row key is bound by this extension", async () => {
    const { editor, ref } = await mount(SOURCE, "suggest");
    select(editor, textPos(editor.state.doc, "Raj") + 1);
    // Not this extension's under capture: the keys fall through to the capture's own Enter / Backspace
    // handling, which never adds or removes a row.
    press(editor, "Enter", MOD);
    press(editor, "Backspace", MOD);
    expect(rowCount(editor)).toBe(3);
    expect(ref.current!.serialize()).toBe(SOURCE);
  });
});

describe("#1457: a table and a code block inside a task list item, on the Edit surface", () => {
  const NESTED = "- [ ] check the run\n\n  | Step | Time |\n  | ---- | ---- |\n  | one  | 2s   |\n\n  ```\n  make build\n  ```\n- [x] done";
  const NESTED_SOURCE = `Before.\n\n${NESTED}\n\nAfter.\n`;

  it("Tab and Enter in a nested cell move between cells, never sinking or splitting the item", async () => {
    const { editor, ref } = await mount(NESTED_SOURCE);
    const before = editor.state.doc;
    select(editor, textPos(editor.state.doc, "one") + 1);
    expect(press(editor, "Tab")).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe("2s");
    expect(press(editor, "Tab", { shiftKey: true })).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe("one");
    select(editor, textPos(editor.state.doc, "Time") + 1);
    expect(press(editor, "Enter")).toBe(true);
    expect(editor.state.selection.$from.parent.textContent).toBe("2s");
    expect(editor.state.doc.eq(before)).toBe(true);
    expect(ref.current!.serialize()).toBe(NESTED_SOURCE);
  });

  it("the code block renders read-only, and typing in a nested cell changes only that cell", async () => {
    const { editor, ref, container } = await mount(NESTED_SOURCE);
    const pre = container.querySelector("pre[data-list-code]") as HTMLElement;
    expect(pre).not.toBeNull();
    expect(pre.getAttribute("contenteditable")).toBe("false");
    // #1460 U4: drawn as its code; the bytes ride on data-md-raw.
    expect(pre.textContent).toBe("make build");
    expect(pre.getAttribute("data-md-raw")).toBe("```\nmake build\n```");
    select(editor, textPos(editor.state.doc, "2s") + 2);
    act(() => {
      editor.view.dispatch(editor.state.tr.insertText("!"));
    });
    expect(ref.current!.serialize()).toBe(NESTED_SOURCE.replace("| 2s   |", "| 2s!   |"));
  });
});
