// Issue #605 part 2: the presentational "Insert block" list for the "/" menu.
// All state lives in pm-slash-menu.ts's plugin; this only draws the snapshot
// it reports and runs an item on click. Portalled to document.body and
// positioned `fixed` from the "/" character's coordinates, so it never stamps
// anything onto (or inside) the ProseMirror contenteditable.

import { useEffect, useLayoutEffect, useState } from "react";
import type { JSX } from "react";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/core";
import { runSlashItem, type SlashMenuSnapshot } from "./pm-slash-menu";

const OPTION_CLASS =
  "flex h-9 w-full items-center gap-2.5 whitespace-nowrap rounded-lg px-2.5 text-left text-[13px] text-zinc-700";

interface Position {
  readonly top: number;
  readonly left: number;
}

function positionFor(editor: Editor, from: number): Position {
  try {
    const coords = editor.view.coordsAtPos(from);
    return { top: coords.bottom + 4, left: coords.left };
  } catch {
    // jsdom (no layout) or a position the view can't measure right now.
    return { top: 0, left: 0 };
  }
}

export function SlashMenu(props: { editor: Editor; menu: SlashMenuSnapshot }): JSX.Element {
  const { editor, menu } = props;
  const [position, setPosition] = useState<Position>(() => positionFor(editor, menu.from));

  useLayoutEffect(() => {
    setPosition(positionFor(editor, menu.from));
  }, [editor, menu]);

  useEffect(() => {
    const recompute = (): void => setPosition(positionFor(editor, menu.from));
    // Capture: the document scrolls inside its own scroll container, not the window.
    window.addEventListener("scroll", recompute, true);
    window.addEventListener("resize", recompute);
    return () => {
      window.removeEventListener("scroll", recompute, true);
      window.removeEventListener("resize", recompute);
    };
  }, [editor, menu.from]);

  return createPortal(
    <div
      data-dm-slash-menu=""
      role="listbox"
      aria-label="Insert block"
      style={{ position: "fixed", top: position.top, left: position.left }}
      className="z-40 min-w-[200px] rounded-xl border border-zinc-300 bg-white p-1.5 shadow-lg"
      // Keep the editor focused (and its selection intact) through a click.
      onMouseDown={(event) => event.preventDefault()}
    >
      {menu.items.map((item, i) => {
        const selected = i === menu.index;
        return (
          <div
            key={item.id}
            role="option"
            aria-selected={selected}
            data-dm-slash-item={item.id}
            className={OPTION_CLASS + (selected ? " bg-zinc-100" : " hover:bg-zinc-50")}
            onClick={() => {
              runSlashItem(editor, item.id);
            }}
          >
            {item.label}
          </div>
        );
      })}
    </div>,
    document.body
  );
}
