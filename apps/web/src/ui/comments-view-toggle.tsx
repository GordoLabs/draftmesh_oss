// The Comments panel's layout control (epic #406, Phase 0+1 — the desktop
// board's `inspMenu`).
//
// WHAT REPLACED WHAT. This was a text button reading "View: List" that flipped
// to "View: In-place" — a permanently-drawn control for a choice almost nobody
// changes, sitting at the top of the panel where the panel's own business
// belongs. The board demotes it to a 26px "⋯" at the right of the filter-chip
// row, holding two menu items with the current one ticked. Same two modes,
// same callback, one fewer permanent word.
//
// `data-dm-comments-view-toggle` is carried over VERBATIM onto the new button:
// `document-view-html-format.test.tsx` asserts the control is absent for an
// HTML document by that attribute, and the affordance moved — it did not
// change identity.
//
// IN PLACE IS OMITTED, NOT DISABLED, when the pane cannot host a margin
// (ADR-007: never render a dead control). The old button stayed focusable
// while aria-disabled so a screen-reader user could hear WHY; a menu has
// somewhere better to put that sentence — a quiet line under the two items,
// which is readable by everyone rather than only by whoever tabs onto a
// control that does nothing.

import { useEffect, useRef, useState, type JSX } from "react";

type CommentMode = "list" | "inplace";

/** The sentence explaining why "In place" is not on offer. One place, so the
 *  menu and any future surface word it identically. */
export const IN_PLACE_UNAVAILABLE_REASON =
  "In-place comments need a wider document pane — widen the window or collapse a side panel.";

export function CommentsLayoutMenu(props: {
  mode: CommentMode;
  onChange: (m: CommentMode) => void;
  /** The pane is too narrow (or the surface otherwise cannot host a margin),
   *  so "In place" is not offered. Named for what it means, not for a
   *  disabled state — nothing here renders disabled. */
  disabled?: boolean;
}): JSX.Element {
  const { mode, onChange, disabled = false } = props;
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  // Outside-click dismissal. Bound only while open, and on `mousedown` so the
  // menu is gone before the click lands on whatever was behind it.
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent): void {
      if (wrapRef.current?.contains(e.target as Node) === true) return;
      setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // In-place is unavailable only FROM list mode: a reader already in the
  // margin keeps the way back, exactly as the old toggle did.
  const inPlaceOffered = !disabled || mode === "inplace";

  function pick(next: CommentMode): void {
    setOpen(false);
    if (next !== mode) onChange(next);
  }

  const itemClasses =
    "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

  return (
    <span ref={wrapRef} className="relative ml-auto inline-flex shrink-0">
      <button
        type="button"
        data-dm-comments-view-toggle
        aria-label="Comment layout"
        title="Comment layout"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-[26px] w-[26px] items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      >
        {/* Horizontal ellipsis, decorative — the name is on the button. */}
        <svg
          viewBox="0 0 16 16"
          className="h-4 w-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          aria-hidden="true"
          focusable="false"
        >
          <circle cx="3.5" cy="8" r="1" fill="currentColor" stroke="none" />
          <circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" />
          <circle cx="12.5" cy="8" r="1" fill="currentColor" stroke="none" />
        </svg>
      </button>

      {open ? (
        <div
          role="menu"
          aria-label="Comment layout"
          data-dm-comments-layout-menu
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              // The document view binds Escape for its own dismissals; a menu
              // must not close two things at once.
              e.stopPropagation();
              setOpen(false);
            }
          }}
          className="absolute right-0 top-[30px] z-30 min-w-[150px] rounded-xl border border-zinc-200 bg-white p-1.5 shadow-lg"
        >
          <button
            type="button"
            role="menuitemradio"
            aria-checked={mode === "list"}
            data-dm-comments-layout="list"
            onClick={() => pick("list")}
            className={itemClasses}
          >
            <CheckSlot checked={mode === "list"} />
            List
          </button>
          {inPlaceOffered ? (
            <button
              type="button"
              role="menuitemradio"
              aria-checked={mode === "inplace"}
              data-dm-comments-layout="inplace"
              onClick={() => pick("inplace")}
              className={itemClasses}
            >
              <CheckSlot checked={mode === "inplace"} />
              In place
            </button>
          ) : (
            // Say WHY rather than drawing a dead row (UI review 2026-08-02:
            // the pane is too narrow to host a comment margin next to the
            // prose). Not a status region — nothing changed, this is the
            // menu's own explanatory text.
            <p
              data-dm-comments-layout-unavailable
              className="px-2 py-1.5 text-[11.5px] leading-snug text-zinc-500"
            >
              {IN_PLACE_UNAVAILABLE_REASON}
            </p>
          )}
        </div>
      ) : null}

      {/* Announce the RENDERED mode. `mode` is the effective mode, so an
          auto-fallback to List updates this too — neutral wording, never an
          error, per the accessibility AC this control has carried since
          LAYOUT-005. */}
      <span role="status" aria-live="polite" className="sr-only">
        Comments: {mode === "list" ? "List" : "In-place"} view
      </span>
    </span>
  );
}

/** A 16px slot that holds a tick for the current item and nothing for the
 *  other — so the two rows' labels stay on one left edge. */
function CheckSlot(props: { checked: boolean }): JSX.Element {
  if (!props.checked) return <span aria-hidden="true" className="inline-block h-4 w-4 shrink-0" />;
  return (
    <svg
      viewBox="0 0 16 16"
      className="h-4 w-4 shrink-0 text-zinc-700"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
    </svg>
  );
}
