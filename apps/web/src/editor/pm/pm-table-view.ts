// #1172 Unit 4 (spec table-editing-and-row-anchors D9, D11, D13): what an
// editable GFM table needs on the live (DOM-backed) Edit surface, on top of
// the headless table nodes in pm-schema.ts.
//
//  - Keys (D13). Tab / Shift-Tab move to the next / previous cell, and out of
//    the table past its last / first cell, never adding a row. Enter moves to
//    the cell below, and out past the last row. Shift-Enter does nothing: a
//    GFM cell holds one line.
//  - Paste into a cell (D11) inserts text only, line breaks folded to one
//    space, so a paste can never add a block, row or column to a table.
//  - The table guard (D11). Only cell text is editable. A transaction that
//    changes a table's structure otherwise (a delete that crosses its edge,
//    Select-All + Delete, a drop of blocks into a cell) is reverted in the
//    same dispatch. When it came from deleting a selection, the prose part of
//    that selection is then deleted, leaving every table it crossed (and every
//    island) byte-identical: the island guard's "preserved, not blocked" rule.
//    Restoring by reverting the transaction, rather than reinserting tables by
//    `node.eq` as the island guard does, is what keeps a table that a delete
//    only partly cleared from coming back twice. Whole-table deletes happen in
//    code view only.
//  - prosemirror-tables' `tableEditing()`: cell selections by mouse and
//    keyboard, and clearing them with Backspace/Delete. Its `fixTables` is a
//    no-op on every admitted table, since admission requires a rectangular one.
//
// #1172 Unit 5 (spec D10): under suggest capture the same tables are nodes,
// but only the keys above are installed (`capture: "suggest"`). The guard is
// the capture backstop's job there (a transaction that changes a table other
// than by text and marks is rejected before it applies), cell paste is the
// capture's own flattening, and prosemirror-tables' `tableEditing()` is left
// out: its cell-selection Backspace deletes text outright, which the backstop
// would refuse, where a plain text selection across cells is struck through
// cell by cell as the capture does everywhere else.
//
// #1460 U4: in Read (View, not editable) the guard and `tableEditing()` stand
// aside too: a reader's drag or triple-click across cells is a native text
// selection, as on the CM rendered surface it replaced, and a CellSelection
// made in Edit is dropped on the switch into View or Suggest.
//
// #1172 Unit 6 (spec D9 Phase 3, invariant 13): rows. `insertRowBelow` and
// `deleteRow` are the one way a table's shape changes on the Edit surface,
// and each writes exactly one added or removed line. A new row copies the
// edge text of the row it goes below (lead, trail, and each cell's alignment
// and padding) with empty cells, never re-padded to the column width (D8); a
// new row below the header takes its indent from the delimiter row, since the
// header's own indent sits before the table's slice. A line's CRLF `\r` rides
// on its trail (the delimiter row's for that line), and the table's last line
// has one only when the file's line does: so a row added below, or deleted
// from, the end of a CRLF table moves that `\r` too, keeping every line's EOL
// as it was. A header-only table is valid GFM and is what deleting the only
// body row leaves. Each command's transaction carries `TABLE_ROW_EDIT`, which
// the guard lets through; undo/redo needs nothing more. Edit-only keys:
// Mod-Alt-Enter inserts below, Mod-Alt-Backspace deletes (never the header).
import { Extension } from "@tiptap/core";
import { isHistoryTransaction } from "@tiptap/pm/history";
import type { Node as PMNode, ResolvedPos, Slice } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import {
  CellSelection,
  cellAround,
  goToNextCell,
  nextCell,
  tableEditing,
} from "@tiptap/pm/tables";
import {
  AttrStep,
  ReplaceAroundStep,
  ReplaceStep,
  type Step,
} from "@tiptap/pm/transform";

import { ISLAND_GUARD_BYPASS } from "./pm-islands";
import { gatePlugin, pmModeChange } from "./pm-mode";

type Dispatch = ((tr: Transaction) => void) | undefined;

const CELL_ROLES: ReadonlySet<string> = new Set(["cell", "header_cell"]);

function isTable(node: PMNode): boolean {
  return node.type.spec["tableRole"] === "table";
}

function isCell(node: PMNode): boolean {
  return CELL_ROLES.has(node.type.spec["tableRole"] as string);
}

/** The depth of `$pos`'s innermost cell, or null outside a table. */
function cellDepth($pos: ResolvedPos): number | null {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if (isCell($pos.node(depth))) return depth;
  }
  return null;
}

/** The depth of `$pos`'s innermost table, or null outside one. */
function tableDepth($pos: ResolvedPos): number | null {
  for (let depth = $pos.depth; depth > 0; depth--) {
    if (isTable($pos.node(depth))) return depth;
  }
  return null;
}

/** [from, to] lies in the content of one cell of `doc`. */
function inOneCell(doc: PMNode, from: number, to: number): boolean {
  const $from = doc.resolve(from);
  const depth = cellDepth($from);
  return depth !== null && from >= $from.start(depth) && to <= $from.end(depth);
}

interface Protected {
  from: number;
  to: number;
  node: PMNode;
}

/** Every table and island in `doc`: what a crossing delete leaves in place. Textblocks hold neither, so the walk stops at them. */
function protectedNodes(doc: PMNode): Protected[] {
  const found: Protected[] = [];
  doc.descendants((node, pos) => {
    if (isTable(node) || node.type.name === "opaqueBlock") {
      found.push({ from: pos, to: pos + node.nodeSize, node });
      return false;
    }
    return !node.isTextblock;
  });
  return found;
}

/** `a` and `b` have the same rows, cells and edge bytes; only cell content may differ. */
function sameTableShape(a: PMNode, b: PMNode | null | undefined): boolean {
  if (
    b === null ||
    b === undefined ||
    b.type !== a.type ||
    !b.hasMarkup(a.type, a.attrs) ||
    b.childCount !== a.childCount
  ) {
    return false;
  }
  for (let r = 0; r < a.childCount; r++) {
    const rowA = a.child(r);
    const rowB = b.child(r);
    if (
      !rowB.hasMarkup(rowA.type, rowA.attrs) ||
      rowB.childCount !== rowA.childCount
    )
      return false;
    for (let c = 0; c < rowA.childCount; c++) {
      if (!rowB.child(c).hasMarkup(rowA.child(c).type, rowA.child(c).attrs))
        return false;
    }
  }
  return true;
}

/**
 * True when `step` (applied to `before`, giving `after`) changes some table
 * other than by editing text inside one of its cells. A step inside a single
 * textblock that is not a cell cannot reach a table, so typing in prose costs
 * no walk of the document.
 */
function breaksTable(step: Step, before: PMNode, after: PMNode): boolean {
  if (step instanceof AttrStep) {
    // A table's, row's or cell's own attributes are its bytes.
    return before.nodeAt(step.pos)?.type.spec["tableRole"] !== undefined;
  }
  if (!(step instanceof ReplaceStep) && !(step instanceof ReplaceAroundStep))
    return false;
  const { from, to } = step;
  const $from = before.resolve(from);
  if ($from.parent.isTextblock && !isCell($from.parent) && to <= $from.end())
    return false;
  for (const table of protectedNodes(before)) {
    if (!isTable(table.node)) continue;
    const touches =
      from === to
        ? from > table.from && from < table.to
        : from < table.to && to > table.from;
    if (!touches) continue;
    // A wrap or lift that carries the whole table along keeps it intact.
    if (
      step instanceof ReplaceAroundStep &&
      step.gapFrom <= table.from &&
      step.gapTo >= table.to
    )
      continue;
    if (!inOneCell(before, from, to)) return true;
    // The step starts inside this table, so the table's own start is unmoved.
    if (!sameTableShape(table.node, after.nodeAt(table.from))) return true;
  }
  return false;
}

/**
 * The ranges a delete of [from, to) removes, leaving tables and islands in
 * place. Inside one table it clears the selected part of each cell; a range
 * that crosses a table's edge skips the whole table, and an endpoint inside a
 * table skips the rest of it. Ascending, non-empty.
 */
function deletionRanges(
  doc: PMNode,
  from: number,
  to: number,
): Array<[number, number]> {
  if (inOneCell(doc, from, to)) return from < to ? [[from, to]] : [];
  const nodes = protectedNodes(doc).filter((n) => n.from < to && n.to > from);
  const spanning = nodes.find(
    (n) => isTable(n.node) && n.from < from && n.to > to,
  );
  if (spanning !== undefined) {
    const ranges: Array<[number, number]> = [];
    spanning.node.descendants((node, pos) => {
      if (!isCell(node)) return true;
      const start = spanning.from + 1 + pos + 1;
      const end = start + node.content.size;
      const a = Math.max(from, start);
      const b = Math.min(to, end);
      if (a < b) ranges.push([a, b]);
      return false;
    });
    return ranges;
  }
  const ranges: Array<[number, number]> = [];
  let cursor = from;
  for (const n of nodes) {
    if (n.from > cursor) ranges.push([cursor, n.from]);
    cursor = Math.max(cursor, n.to);
  }
  if (cursor < to) ranges.push([cursor, to]);
  return ranges;
}

/**
 * Delete [from, to) around its tables and islands on `tr` (whose doc is the
 * one the range was measured in), then put a caret where the range started.
 * A document left ending in a table gets an empty paragraph after it, so there
 * is somewhere to type; an empty new block writes no bytes.
 *
 * `forInput` (typing or pasting over the selection): the caret then stays out
 * of every table the range did not start in, so that input never lands in a
 * table it crossed (D11); where the deleted prose leaves no textblock at the
 * range's start (a Select-All, say), an empty paragraph is made there for it.
 */
function deleteAroundTables(
  tr: Transaction,
  from: number,
  to: number,
  forInput = false,
): Transaction {
  const startedInTable = tableDepth(tr.doc.resolve(from)) !== null;
  const start = tr.mapping.maps.length;
  for (const [a, b] of deletionRanges(tr.doc, from, to).reverse())
    tr.delete(a, b);
  const last = tr.doc.lastChild;
  if (last !== null && isTable(last))
    tr.insert(
      tr.doc.content.size,
      tr.doc.type.schema.nodes.paragraph!.create(),
    );
  const caret = Math.min(
    tr.mapping.slice(start).map(from, -1),
    tr.doc.content.size,
  );
  const $caret = tr.doc.resolve(caret);
  if (
    !forInput ||
    startedInTable ||
    ($caret.parent.isTextblock && tableDepth($caret) === null)
  ) {
    tr.setSelection(Selection.near($caret, 1));
    return tr;
  }
  // Between blocks: the textblock right there, else a new empty paragraph.
  const at =
    tableDepth($caret) === null ? caret : $caret.before(tableDepth($caret)!);
  const $at = tr.doc.resolve(at);
  if ($at.nodeAfter?.isTextblock === true) {
    tr.setSelection(TextSelection.create(tr.doc, at + 1));
  } else if ($at.nodeBefore?.isTextblock === true) {
    tr.setSelection(TextSelection.create(tr.doc, at - 1));
  } else {
    tr.insert(at, tr.doc.type.schema.nodes.paragraph!.create());
    tr.setSelection(TextSelection.create(tr.doc, at + 1));
  }
  return tr;
}

/** A non-empty selection that a plain delete would carry across a table's structure. */
function crossesTable(state: EditorState): boolean {
  const { selection, doc } = state;
  if (selection.empty || selection instanceof CellSelection) return false;
  if (inOneCell(doc, selection.from, selection.to)) return false;
  return protectedNodes(doc).some(
    (n) => isTable(n.node) && n.from < selection.to && n.to > selection.from,
  );
}

export const tableGuardKey = new PluginKey("dmTableGuard");

function tableGuardPlugin(): Plugin {
  return new Plugin({
    key: tableGuardKey,
    props: {
      // Typing over a selection that crosses a table: the delete above, then
      // the typed text where the selection began.
      handleTextInput(view, _from, _to, text) {
        if (!crossesTable(view.state)) return false;
        const tr = deleteAroundTables(
          view.state.tr,
          view.state.selection.from,
          view.state.selection.to,
          true,
        );
        view.dispatch(tr.insertText(text, tr.selection.from).scrollIntoView());
        return true;
      },
      handlePaste(view, event, slice) {
        const { state } = view;
        const { selection } = state;
        const inCell =
          selection instanceof CellSelection ||
          inOneCell(state.doc, selection.from, selection.to);
        if (inCell) {
          // A paste with no text (an image file, an image cut from prose) goes
          // the default way — the image upload, or ProseMirror fitting an
          // inline slice into the cell — and this guard still undoes anything
          // that would change the table's shape.
          const text = pastedText(event, slice);
          if (
            text.trim() === "" ||
            (event.clipboardData?.files?.length ?? 0) > 0
          )
            return false;
          view.dispatch(pasteIntoCell(state, text).scrollIntoView());
          return true;
        }
        if (!crossesTable(state)) return false;
        const tr = deleteAroundTables(
          state.tr,
          selection.from,
          selection.to,
          true,
        );
        view.dispatch(tr.replaceSelection(slice).scrollIntoView());
        return true;
      },
    },
    appendTransaction(transactions, oldState, newState) {
      // A programmatic whole-doc replacement (a re-projection) and undo/redo
      // (which only ever restore states this guard already let through) are
      // never guarded.
      // #1172 Unit 6: nor is a row command, whose shape change is the point.
      if (
        transactions.some(
          (tr) =>
            tr.getMeta(ISLAND_GUARD_BYPASS) === true ||
            tr.getMeta(TABLE_ROW_EDIT) === true ||
            isHistoryTransaction(tr),
        )
      )
        return null;
      let breaking: Step | null = null;
      let fromDrop = false;
      for (const tr of transactions) {
        for (let i = 0; i < tr.steps.length && breaking === null; i++) {
          const step = tr.steps[i]!;
          if (breaksTable(step, tr.docs[i]!, tr.docs[i + 1] ?? tr.doc)) {
            breaking = step;
            fromDrop = tr.getMeta("uiEvent") === "drop";
          }
        }
      }
      if (breaking === null) return null;

      const tr = newState.tr;
      for (let t = transactions.length - 1; t >= 0; t--) {
        const done = transactions[t]!;
        for (let i = done.steps.length - 1; i >= 0; i--) {
          if (
            tr.maybeStep(done.steps[i]!.invert(done.docs[i]!)).failed !== null
          )
            return null;
        }
      }
      tr.setMeta(tableGuardKey, true);
      // A delete of the selection: do the prose half of it. Anything else
      // (a drop, a command aimed elsewhere) is just undone.
      const selection = oldState.selection;
      const { from, to } = breaking as ReplaceStep | ReplaceAroundStep;
      if (
        !selection.empty &&
        !fromDrop &&
        from < selection.to &&
        to > selection.from
      ) {
        return deleteAroundTables(tr, selection.from, selection.to);
      }
      try {
        tr.setSelection(Selection.fromJSON(tr.doc, selection.toJSON()));
      } catch {
        tr.setSelection(
          Selection.near(
            tr.doc.resolve(Math.min(selection.from, tr.doc.content.size)),
          ),
        );
      }
      return tr;
    },
  });
}

/** A paste's text, its line breaks (and the spaces around them) folded to one space. */
function pastedText(event: ClipboardEvent, slice: Slice): string {
  const plain = event.clipboardData?.getData("text/plain") ?? "";
  const text =
    plain !== ""
      ? plain
      : slice.content.textBetween(0, slice.content.size, "\n", " ");
  return text.replace(/[ \t]*(?:\r\n?|\n)+[ \t]*/g, " ");
}

/** Paste `text` into the selected cell, or over a cell selection (its cells cleared, the text in the first). */
function pasteIntoCell(state: EditorState, text: string): Transaction {
  const tr = state.tr;
  const { selection } = state;
  if (!(selection instanceof CellSelection))
    return tr.insertText(text, selection.from, selection.to);
  const cells: Array<{ pos: number; node: PMNode }> = [];
  selection.forEachCell((node, pos) => cells.push({ pos, node }));
  cells.sort((a, b) => a.pos - b.pos);
  for (const { pos, node } of [...cells].reverse()) {
    if (node.content.size > 0) tr.delete(pos + 1, pos + 1 + node.content.size);
  }
  const first = cells[0];
  if (first === undefined) return tr;
  const at = tr.mapping.map(first.pos + 1);
  if (text !== "") tr.insertText(text, at);
  return tr.setSelection(TextSelection.create(tr.doc, at + text.length));
}

/**
 * Leave the table around the selection: forward to the first place after it
 * that takes a caret, or back to the last place before it. With nowhere to go
 * (the table ends or starts the document), an empty paragraph is added there;
 * a new empty block writes no bytes.
 */
function leaveTable(
  state: EditorState,
  dispatch: Dispatch,
  dir: 1 | -1,
  capture?: "suggest",
): boolean {
  const $from = state.selection.$from;
  const depth = tableDepth($from);
  if (depth === null) return false;
  if (dispatch === undefined) return true;
  const edge = dir > 0 ? $from.after(depth) : $from.before(depth);
  const tr = state.tr;
  let target = Selection.findFrom(tr.doc.resolve(edge), dir);
  const outside =
    target !== null && (dir > 0 ? target.from >= edge : target.to <= edge);
  if (!outside) {
    tr.insert(edge, state.schema.nodes.paragraph!.create());
    target = TextSelection.create(tr.doc, edge + 1);
    // #1172 Unit 5: under suggest capture the backstop refuses any block
    // insert; this one is the capture's own navigation and writes no bytes
    // (an empty paragraph serializes to nothing), so it carries the bypass.
    if (capture === "suggest") tr.setMeta(ISLAND_GUARD_BYPASS, true);
  }
  dispatch(tr.setSelection(target!).scrollIntoView());
  return true;
}

/** Tab / Shift-Tab: the next / previous cell, or out of the table. */
function moveByTab(dir: 1 | -1, capture?: "suggest") {
  return (state: EditorState, dispatch: Dispatch): boolean => {
    if (cellDepth(state.selection.$from) === null) return false;
    return (
      goToNextCell(dir === 1 ? 1 : -1)(state, dispatch) ||
      leaveTable(state, dispatch, dir, capture)
    );
  };
}

/** Enter: the end of the cell below, or out of the table past its last row. */
function moveDown(capture?: "suggest") {
  return (state: EditorState, dispatch: Dispatch): boolean => {
    const $cell = cellAround(state.selection.$head);
    if ($cell === null) return false;
    const $below = nextCell($cell, "vert", 1);
    if ($below === null) return leaveTable(state, dispatch, 1, capture);
    if (dispatch !== undefined) {
      const below = $below.nodeAfter!;
      dispatch(
        state.tr
          .setSelection(
            TextSelection.create(
              state.doc,
              $below.pos + 1 + below.content.size,
            ),
          )
          .scrollIntoView(),
      );
    }
    return true;
  };
}

/** Shift-Enter in a cell: swallowed, so no hard break (which a cell cannot hold) is attempted. */
function inCell(state: EditorState): boolean {
  return (
    cellDepth(state.selection.$from) !== null ||
    state.selection instanceof CellSelection
  );
}

// -- Rows (#1172 Unit 6) -----------------------------------------------------

/** Marks a row command's transaction, so the Edit guard lets its shape change through. */
export const TABLE_ROW_EDIT = "dmTableRowEdit";

/** The row a row command acts on. */
export interface TableRowInfo {
  /** PM position at the table node. */
  tablePos: number;
  /** PM position at the row node. */
  rowPos: number;
  /** 0 = the header row; body rows are 1..bodyRows. */
  rowIndex: number;
  /** The number of body rows in the table. */
  bodyRows: number;
  /** The row's first cell's text, trimmed (for the row menu's aria-label). */
  firstCellText: string;
  /** False for the header row. */
  deletable: boolean;
}

/** The row holding the selection head (a cell selection's anchor cell), or null outside a table. */
export function tableRowAtSelection(state: EditorState): TableRowInfo | null {
  const { selection } = state;
  const $pos =
    selection instanceof CellSelection ? selection.$anchorCell : selection.$head;
  for (let depth = $pos.depth; depth > 1; depth--) {
    const row = $pos.node(depth);
    if (row.type.spec["tableRole"] !== "row") continue;
    const table = $pos.node(depth - 1);
    if (!isTable(table)) return null;
    // #1457: a table inside a list item has no row menu, row keys or row
    // suggestion yet: the row-line anchors (pm-table-row-suggest.ts) and the
    // paint (pm-table-paint.ts) locate top-level tables only. Its cells edit.
    if (depth - 1 !== 1) return null;
    const rowIndex = $pos.index(depth - 1);
    return {
      tablePos: $pos.before(depth - 1),
      rowPos: $pos.before(depth),
      rowIndex,
      bodyRows: table.childCount - 1,
      firstCellText: row.firstChild?.textContent.trim() ?? "",
      deletable: rowIndex > 0,
    };
  }
  return null;
}

/** A line's text with its CRLF `\r` set to `cr` ("\r" or ""). */
function withCr(text: string, cr: string): string {
  return (text.endsWith("\r") ? text.slice(0, -1) : text) + cr;
}

function crOf(text: string): string {
  return text.endsWith("\r") ? "\r" : "";
}

function rowTrail(row: PMNode): string {
  const trail = row.attrs["mdTrail"];
  return typeof trail === "string" ? trail : "|";
}

/**
 * Give the table's line at `rowIndex` (0 = the header; the delimiter row when
 * that is the header and the table has no body rows) the CRLF ending `cr`, on
 * `tr`. The table at `tablePos` in `tr.doc` is the one measured.
 */
function setLineCr(
  tr: Transaction,
  tablePos: number,
  rowIndex: number,
  cr: string,
  delimiter: boolean,
): void {
  const table = tr.doc.nodeAt(tablePos)!;
  if (delimiter) {
    const row = table.attrs["mdDelimiterRow"];
    if (typeof row !== "string" || withCr(row, cr) === row) return;
    tr.setNodeMarkup(tablePos, undefined, {
      ...table.attrs,
      mdDelimiterRow: withCr(row, cr),
    });
    return;
  }
  let rowPos = tablePos + 1;
  for (let r = 0; r < rowIndex; r++) rowPos += table.child(r).nodeSize;
  const row = table.child(rowIndex);
  const trail = rowTrail(row);
  if (withCr(trail, cr) === trail) return;
  tr.setNodeMarkup(rowPos, undefined, {
    ...row.attrs,
    mdTrail: withCr(trail, cr),
  });
}

/** The caret at the end of row `rowIndex`'s first cell, in the table at `tablePos` of `tr.doc`. */
function caretInRow(tr: Transaction, tablePos: number, rowIndex: number): void {
  const table = tr.doc.nodeAt(tablePos)!;
  let rowPos = tablePos + 1;
  for (let r = 0; r < rowIndex; r++) rowPos += table.child(r).nodeSize;
  const cell = table.child(rowIndex).firstChild!;
  tr.setSelection(TextSelection.create(tr.doc, rowPos + 2 + cell.content.size));
}

/**
 * Insert an empty row below the selection's row (the header included: the new
 * row is then the first body row), the caret in its first cell. It copies the
 * row above's edge text and each cell's alignment and padding (see the file
 * comment); a CRLF table's EOLs stay as they were.
 */
export function insertRowBelow(state: EditorState, dispatch?: Dispatch): boolean {
  const info = tableRowAtSelection(state);
  if (info === null) return false;
  if (dispatch === undefined) return true;
  const { schema } = state;
  const table = state.doc.nodeAt(info.tablePos)!;
  const template = table.child(info.rowIndex);
  const header = table.child(0);
  const cr = crOf(rowTrail(header));
  const delimiter = table.attrs["mdDelimiterRow"];
  const lastIndex = table.childCount - 1;
  const lastLine =
    lastIndex === 0
      ? typeof delimiter === "string"
        ? delimiter
        : ""
      : rowTrail(table.child(lastIndex));
  const becomesLast = info.rowIndex === lastIndex;

  let lead = template.attrs["mdLead"];
  if (typeof lead !== "string") lead = "|";
  if (info.rowIndex === 0 && typeof delimiter === "string") {
    lead = /^[ \t]*/.exec(delimiter)![0] + (lead as string).replace(/^[ \t]*/, "");
  }
  const cells: PMNode[] = [];
  template.forEach((cell) => {
    cells.push(
      schema.nodes.tableCell!.create({
        align: cell.attrs["align"],
        mdPadBefore: cell.attrs["mdPadBefore"],
        mdPadAfter: cell.attrs["mdPadAfter"],
      }),
    );
  });
  const row = schema.nodes.tableRow!.create(
    {
      mdLead: lead,
      mdTrail: withCr(rowTrail(template), becomesLast ? crOf(lastLine) : cr),
    },
    cells,
  );

  const tr = state.tr;
  // The old last line is no longer last: it ends as every other line does.
  if (becomesLast) setLineCr(tr, info.tablePos, lastIndex, cr, lastIndex === 0);
  const at = info.rowPos + template.nodeSize;
  tr.insert(at, row);
  tr.setSelection(TextSelection.create(tr.doc, at + 2));
  dispatch(tr.setMeta(TABLE_ROW_EDIT, true).scrollIntoView());
  return true;
}

/**
 * Delete the selection's row, a body row only (false for the header, with no
 * dispatch). The caret goes to the first cell of the row that now has its
 * index, else of the row above. Deleting the last row hands its EOL to the
 * line above, so the file's last line keeps the ending it had.
 */
export function deleteRow(state: EditorState, dispatch?: Dispatch): boolean {
  const info = tableRowAtSelection(state);
  if (info === null || !info.deletable) return false;
  if (dispatch === undefined) return true;
  const table = state.doc.nodeAt(info.tablePos)!;
  const row = table.child(info.rowIndex);
  const lastIndex = table.childCount - 1;
  const tr = state.tr;
  tr.delete(info.rowPos, info.rowPos + row.nodeSize);
  if (info.rowIndex === lastIndex) {
    const above = info.rowIndex - 1;
    setLineCr(tr, info.tablePos, above, crOf(rowTrail(row)), above === 0);
  }
  caretInRow(tr, info.tablePos, Math.min(info.rowIndex, lastIndex - 1));
  dispatch(tr.setMeta(TABLE_ROW_EDIT, true).scrollIntoView());
  return true;
}

/**
 * The live Edit surface's table behaviour (see the file comment). Priority
 * above StarterKit's list and hard-break keys, which would otherwise see Tab
 * and Shift-Enter first.
 */
export const TableEditingExtension = Extension.create<{
  /** #1172 Unit 5: under suggest capture only the keys are installed (see the file comment). */
  capture?: "suggest";
  /**
   * #1460 U4: the live capture, read on every key and event — the editor
   * changes mode without a remount, so the Edit-only parts (the row keys,
   * the guard, `tableEditing()`) stand aside while it answers "suggest".
   * Takes precedence over the construction-time `capture`.
   */
  getCapture?: () => "suggest" | undefined;
}>({
  name: "dmTableEditing",
  priority: 1000,

  addOptions() {
    return { capture: undefined, getCapture: undefined };
  },

  addKeyboardShortcuts() {
    const run =
      (command: (state: EditorState, dispatch: Dispatch) => boolean) =>
      (): boolean =>
        command(this.editor.state, (tr) => this.editor.view.dispatch(tr));
    const { getCapture, capture: fixed } = this.options;
    const capture = (): "suggest" | undefined => (getCapture === undefined ? fixed : getCapture());
    const keys: Record<string, () => boolean> = {
      Tab: () => run(moveByTab(1, capture()))(),
      "Shift-Tab": () => run(moveByTab(-1, capture()))(),
      Enter: () => run(moveDown(capture()))(),
      "Shift-Enter": () => inCell(this.editor.state),
      // #1172 Unit 6: the row commands, Edit only (false outside a table).
      "Mod-Alt-Enter": () => capture() !== "suggest" && run(insertRowBelow)(),
      "Mod-Alt-Backspace": () => capture() !== "suggest" && run(deleteRow)(),
    };
    return keys;
  },

  addProseMirrorPlugins() {
    const { getCapture, capture: fixed } = this.options;
    if (getCapture === undefined) {
      if (fixed === "suggest") return [];
      // The guard's paste runs before tableEditing()'s, whose cell paste can
      // add rows and columns.
      return [tableGuardPlugin(), tableEditing({ allowTableNodeSelection: false })];
    }
    // #1460 U4: the Edit-only parts answer to the live mode being Edit — not
    // merely "not Suggest". In Read (View) the view is not editable, and a
    // reader's drag or triple-click across cells stays a native text
    // selection, as it was on the CM rendered surface; a CellSelection there
    // would hide the text selection and break copy and comment anchoring.
    const editor = this.editor;
    const editing = (): boolean => getCapture() !== "suggest" && editor.isEditable;
    return [
      gatePlugin(tableGuardPlugin(), editing),
      gatePlugin(tableEditing({ allowTableNodeSelection: false }), editing),
      // A cell selection made in Edit survives into neither Suggest, whose
      // capture strikes a plain text selection cell by cell instead, nor
      // View. Judged from the mode transaction's own meta: `setEditable`
      // runs after it, so `editing()` still answers for the old mode here.
      new Plugin({
        key: new PluginKey("dmTableModeSelection"),
        appendTransaction(transactions, _oldState, newState) {
          if (!(newState.selection instanceof CellSelection)) return null;
          let next: ReturnType<typeof pmModeChange> = null;
          for (const tr of transactions) next = pmModeChange(tr) ?? next;
          if (next === null || next === "edit") return null;
          const $head = newState.selection.$headCell;
          return newState.tr.setSelection(Selection.near(newState.doc.resolve($head.pos + 1)));
        },
      }),
    ];
  },
});
