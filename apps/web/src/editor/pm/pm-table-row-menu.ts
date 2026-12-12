// #1172 Unit 6 (spec table-editing-and-row-anchors D9, D13): the table row
// menu's state. All the menu's state lives here; table-row-menu.tsx only draws
// the snapshot this reports and runs an item on click. Nothing is ever stamped
// into the ProseMirror DOM.
//
// The plugin view's update hook reports the row holding the selection
// (`tableRowAtSelection`) through `onChange`, only when that row changes (or
// on a null transition) — never from inside apply. A read-only view still
// reports the row, flagged `editable: false`: the component then shows no
// button, but an already open menu stays mounted. The Suggest surface turns
// read-only for the moment a flush posts, and opening the menu moves focus out
// of the view, which is itself what flushes a pending type-over — reporting
// null there unmounted the open menu and dropped focus to <body>.
//
// Keys:
//  - Mod-Alt-r, both modes, in a table: open the menu from the keyboard. The
//    request travels in the snapshot as a monotonic nonce (`openRequest`):
//    each press bumps it and re-reports the row, and the component opens the
//    menu (focus on its first item) whenever it sees a nonce it has not yet
//    handled. A nonce, not a boolean, so a second press after Escape opens it
//    again and a remount of the component never replays an old request.
//  - Suggest capture only (Edit's row keys are TableEditingExtension's):
//    Mod-Alt-Enter → onSuggestRow("insert", row); Mod-Alt-Backspace →
//    onSuggestRow("delete", row) on a body row. Each is false outside a table,
//    when there is no onSuggestRow (or it returns false: pm-editor.tsx's
//    wrapper does when its prop is unset), and (delete) on the header, so the
//    key falls through exactly as Edit's deleteRow does there.
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { tableRowAtSelection, type TableRowInfo } from "./pm-table-view";

export type TableRowSuggestKind = "insert" | "delete";

/** What the plugin reports: the selection's row, plus the open-request nonce (0 = never asked). */
export interface TableRowMenuSnapshot extends TableRowInfo {
  readonly openRequest: number;
  /** False while the view refuses user input (read-only, or a Suggest flush posting): the items are disabled and no button is drawn. */
  readonly editable: boolean;
}

export interface TableRowMenuOptions {
  /** Called from the plugin view's update hook (and by Mod-Alt-r), only when the snapshot changes. */
  onChange?: (snapshot: TableRowMenuSnapshot | null) => void;
  capture?: "suggest";
  /** #1460 U4: the live capture (the editor changes mode without a remount); takes precedence over `capture`. */
  getCapture?: () => "suggest" | undefined;
  /** Whether a menu is drawn at all (pm-editor.tsx draws none in Suggest without onSuggestRow); Mod-Alt-r is false when not. */
  canOpenMenu?: () => boolean;
  /** Returning false means nobody took the suggestion (the key then falls through). */
  onSuggestRow?: (kind: TableRowSuggestKind, info: TableRowInfo) => boolean | void;
}

interface TableRowMenuStorage {
  openRequest: number;
  /** Re-reports the current row with the current nonce; set by the live plugin view. */
  reportNow: (() => void) | null;
}

export const tableRowMenuKey = new PluginKey("dmTableRowMenu");

function sameRow(a: TableRowInfo | null, b: TableRowInfo | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.tablePos === b.tablePos &&
    a.rowPos === b.rowPos &&
    a.rowIndex === b.rowIndex &&
    a.bodyRows === b.bodyRows &&
    a.firstCellText === b.firstCellText &&
    a.deletable === b.deletable
  );
}

export const TableRowMenuExtension = Extension.create<TableRowMenuOptions, TableRowMenuStorage>({
  name: "dmTableRowMenu",
  // Above TableEditingExtension (1000), so these keys are seen first; none overlap.
  priority: 1001,

  addOptions() {
    return {
      onChange: undefined,
      capture: undefined,
      getCapture: undefined,
      canOpenMenu: undefined,
      onSuggestRow: undefined,
    };
  },

  addStorage() {
    return { openRequest: 0, reportNow: null };
  },

  addKeyboardShortcuts() {
    const rowHere = (): TableRowInfo | null =>
      this.editor.view.editable ? tableRowAtSelection(this.editor.state) : null;
    const keys: Record<string, () => boolean> = {
      "Mod-Alt-r": () => {
        if (rowHere() === null || this.options.canOpenMenu?.() === false) return false;
        this.storage.openRequest += 1;
        this.storage.reportNow?.();
        return true;
      },
    };
    const { getCapture, capture: fixed } = this.options;
    const capture = (): "suggest" | undefined => (getCapture === undefined ? fixed : getCapture());
    if (getCapture !== undefined || fixed === "suggest") {
      const suggest = (kind: TableRowSuggestKind) => (): boolean => {
        // Suggest capture only: in Edit these keys fall through to
        // TableEditingExtension's row commands.
        if (capture() !== "suggest") return false;
        const info = rowHere();
        const onSuggestRow = this.options.onSuggestRow;
        if (info === null || onSuggestRow === undefined) return false;
        if (kind === "delete" && !info.deletable) return false;
        return onSuggestRow(kind, info) !== false;
      };
      keys["Mod-Alt-Enter"] = suggest("insert");
      keys["Mod-Alt-Backspace"] = suggest("delete");
    }
    return keys;
  },

  addProseMirrorPlugins() {
    const { options, storage } = this;
    return [
      new Plugin({
        key: tableRowMenuKey,
        view(view) {
          let reportedRow: TableRowInfo | null = null;
          let reportedNonce = storage.openRequest;
          let reportedEditable = view.editable;
          const report = (): void => {
            const row = tableRowAtSelection(view.state);
            const nonce = storage.openRequest;
            const editable = view.editable;
            if (sameRow(row, reportedRow) && nonce === reportedNonce && editable === reportedEditable) return;
            reportedRow = row;
            reportedNonce = nonce;
            reportedEditable = editable;
            options.onChange?.(row === null ? null : { ...row, openRequest: nonce, editable });
          };
          storage.reportNow = report;
          // A caret that starts in a table is reported at once; null needs no report.
          report();
          return {
            update() {
              report();
            },
            destroy() {
              if (storage.reportNow !== null) storage.reportNow = null;
              reportedRow = null;
              options.onChange?.(null);
            },
          };
        },
      }),
    ];
  },
});
