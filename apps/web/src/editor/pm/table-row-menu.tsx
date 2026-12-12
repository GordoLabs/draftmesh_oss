// #1172 Unit 6 (spec table-editing-and-row-anchors D9 "row menu (⋯ on the row,
// and keyboard)", D13 a11y): the presentational row menu. All state about
// WHICH row lives in pm-table-row-menu.ts's plugin; this draws the snapshot it
// reports — a "⋯" button beside the row's <tr> and, when opened, a menu.
// Portalled to document.body and positioned `fixed` from the row's measured
// right edge, so nothing is ever stamped onto (or inside) the ProseMirror
// contenteditable.
//
// Opening: a click on "⋯", or Mod-Alt-r in the editor (the snapshot's
// `openRequest` nonce — a value this component has not yet handled opens the
// menu with focus on its first item). ArrowUp/Down move, Enter/Space
// activate, Escape (and Tab) close and return focus to the editor. Mouse-down
// on the overlay is prevented, so a click never moves the editor's selection.
//
// Edit items run insertRowBelow/deleteRow on the live view and refocus the
// editor; Suggest items call onSuggestRow. Delete is aria-disabled on the
// header row ("The header row stays") and does nothing there.
//
// A read-only view (`row.editable` false): no "⋯" button is drawn, but a menu
// that is already open stays, its items disabled, until the view takes input
// again. The Suggest surface is read-only for the moment a flush posts, and
// opening this menu is what flushes a pending type-over (focus leaves the
// view), so unmounting here dropped the open menu and the keyboard focus.
//
// Phones: the overlay is desktop chrome and stays hidden below 768px (`md:`);
// the phone has no table-editing surface.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { JSX, KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import { deleteRow, insertRowBelow, type TableRowInfo } from "./pm-table-view";
import type { TableRowMenuSnapshot, TableRowSuggestKind } from "./pm-table-row-menu";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iP(hone|[oa]d)/.test(navigator.platform);

const ITEM_CLASS =
  "flex h-9 w-full items-center justify-between gap-4 whitespace-nowrap rounded-lg px-2.5 text-left text-[13px] text-zinc-700 outline-none focus:bg-zinc-100 hover:bg-zinc-50 aria-disabled:cursor-default aria-disabled:text-zinc-400 aria-disabled:hover:bg-transparent";

interface Position {
  readonly top: number;
  readonly left: number;
}

interface MenuItem {
  readonly id: string;
  readonly label: string;
  readonly hint: string;
  readonly keyshortcuts: string;
  readonly disabled: boolean;
  readonly run: () => void;
}

/** "Row options: Ana" / "Row options: header row, Owner" (D13); an empty first cell names the row by number. */
export function tableRowMenuLabel(row: TableRowInfo): string {
  if (row.rowIndex === 0) return row.firstCellText === "" ? "Row options: header row" : `Row options: header row, ${row.firstCellText}`;
  return `Row options: ${row.firstCellText === "" ? `row ${row.rowIndex}` : row.firstCellText}`;
}

function positionFor(editor: Editor, rowPos: number): Position {
  try {
    const dom = editor.view.nodeDOM(rowPos);
    if (!(dom instanceof HTMLElement)) return { top: 0, left: 0 };
    const rect = dom.getBoundingClientRect();
    return { top: rect.top, left: rect.right + 4 };
  } catch {
    // jsdom (no layout) or a position the view can't measure right now.
    return { top: 0, left: 0 };
  }
}

export function TableRowMenu(props: {
  editor: Editor;
  row: TableRowMenuSnapshot;
  mode: "edit" | "suggest";
  onSuggestRow?: (kind: TableRowSuggestKind, info: TableRowInfo) => void;
}): JSX.Element {
  const { editor, row, mode, onSuggestRow } = props;
  const [position, setPosition] = useState<Position>(() => positionFor(editor, row.rowPos));
  const [open, setOpen] = useState(false);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const rootRef = useRef<HTMLDivElement | null>(null);
  // The open-request nonce already acted on; the mount-time value is never replayed.
  const handledRequest = useRef(row.openRequest);

  useLayoutEffect(() => {
    setPosition(positionFor(editor, row.rowPos));
  }, [editor, row]);

  useEffect(() => {
    const recompute = (): void => setPosition(positionFor(editor, row.rowPos));
    // Capture: the document scrolls inside its own scroll container, not the window.
    window.addEventListener("scroll", recompute, true);
    window.addEventListener("resize", recompute);
    return () => {
      window.removeEventListener("scroll", recompute, true);
      window.removeEventListener("resize", recompute);
    };
  }, [editor, row.rowPos]);

  // The selection moved to another row (or the row's shape changed): the open menu is stale.
  useEffect(() => {
    setOpen(false);
  }, [row.rowPos, row.tablePos]);

  // Mod-Alt-r: open with focus on the first item.
  useEffect(() => {
    if (row.openRequest === handledRequest.current) return;
    handledRequest.current = row.openRequest;
    setOpen(true);
  }, [row.openRequest]);

  // Focus the first item whenever the menu opens.
  useEffect(() => {
    if (open) itemRefs.current[0]?.focus();
  }, [open]);

  // A mouse-down anywhere outside the overlay closes it.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [open]);

  const closeToEditor = (): void => {
    setOpen(false);
    editor.view.focus();
  };

  const runEdit = (command: typeof insertRowBelow): void => {
    const { view } = editor;
    command(view.state, view.dispatch);
    closeToEditor();
  };

  const suggest = (kind: TableRowSuggestKind): void => {
    // The row as it stands now, without the open-request nonce.
    const { openRequest: _nonce, ...info } = row;
    void _nonce;
    onSuggestRow?.(kind, info);
    closeToEditor();
  };

  const header = !row.deletable;
  const locked = !row.editable;
  const items: MenuItem[] =
    mode === "edit"
      ? [
          {
            id: "insert",
            label: "Insert row below",
            hint: IS_MAC ? "⌘⌥↩" : "Ctrl Alt Enter",
            keyshortcuts: IS_MAC ? "Meta+Alt+Enter" : "Control+Alt+Enter",
            disabled: locked,
            run: () => runEdit(insertRowBelow),
          },
          {
            id: "delete",
            label: "Delete row",
            hint: IS_MAC ? "⌘⌥⌫" : "Ctrl Alt Backspace",
            keyshortcuts: IS_MAC ? "Meta+Alt+Backspace" : "Control+Alt+Backspace",
            disabled: header || locked,
            run: () => runEdit(deleteRow),
          },
        ]
      : [
          {
            id: "insert",
            label: "Suggest a row below",
            hint: IS_MAC ? "⌘⌥↩" : "Ctrl Alt Enter",
            keyshortcuts: IS_MAC ? "Meta+Alt+Enter" : "Control+Alt+Enter",
            disabled: locked,
            run: () => suggest("insert"),
          },
          {
            id: "delete",
            label: "Suggest removing this row",
            hint: IS_MAC ? "⌘⌥⌫" : "Ctrl Alt Backspace",
            keyshortcuts: IS_MAC ? "Meta+Alt+Backspace" : "Control+Alt+Backspace",
            disabled: header || locked,
            run: () => suggest("delete"),
          },
        ];

  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const current = itemRefs.current.findIndex((el) => el === document.activeElement);
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp": {
        const step = event.key === "ArrowDown" ? 1 : -1;
        const next = ((current === -1 ? 0 : current + step) + items.length) % items.length;
        itemRefs.current[next]?.focus();
        break;
      }
      case "Home":
        itemRefs.current[0]?.focus();
        break;
      case "End":
        itemRefs.current[items.length - 1]?.focus();
        break;
      case "Enter":
      case " ": {
        const item = items[current];
        if (item !== undefined && !item.disabled) item.run();
        break;
      }
      case "Escape":
      case "Tab":
        closeToEditor();
        break;
      default:
        return;
    }
    // document-view.tsx has bubble-phase window keydown listeners (Escape
    // clears the selected marker): an open menu's keys are the menu's alone.
    event.preventDefault();
    event.stopPropagation();
  };

  const label = tableRowMenuLabel(row);
  // Read-only and nothing open: nothing to offer (see the file comment).
  if (locked && !open) return <></>;
  return createPortal(
    <div
      ref={rootRef}
      data-dm-table-row-menu=""
      style={{ position: "fixed", top: position.top, left: position.left }}
      className="z-40 hidden md:block"
      // Keep the editor's selection intact through a click.
      onMouseDown={(event) => event.preventDefault()}
    >
      <button
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        data-dm-table-row-menu-button=""
        className="flex h-6 w-6 items-center justify-center rounded-md border border-zinc-300 bg-white text-[13px] leading-none text-zinc-600 shadow-sm hover:bg-zinc-50"
        onClick={() => setOpen((was) => !was)}
      >
        ⋯
      </button>
      {open ? (
        <div
          role="menu"
          aria-label={label}
          className="mt-1 min-w-[220px] rounded-xl border border-zinc-300 bg-white p-1.5 shadow-lg"
          onKeyDown={onMenuKeyDown}
          // A Space keyup would click the focused item a second time.
          onKeyUp={(event) => {
            if (event.key === " ") event.preventDefault();
          }}
        >
          {items.map((item, i) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              tabIndex={-1}
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              data-dm-table-row-item={item.id}
              aria-disabled={item.disabled ? true : undefined}
              aria-keyshortcuts={item.keyshortcuts}
              title={item.disabled ? (header && item.id === "delete" ? "The header row stays" : "Saving…") : undefined}
              className={ITEM_CLASS}
              onClick={() => {
                if (!item.disabled) item.run();
              }}
            >
              <span>{item.label}</span>
              <span aria-hidden="true" className="text-[11px] text-zinc-400">
                {item.hint}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </div>,
    document.body
  );
}
