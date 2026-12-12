// "vN compared with current" — the History tab's side-by-side diff (epic #406,
// Phase 2).
//
// The History tab can already SHOW a prior version (selecting a row swaps the
// read surface for that version's content). What it could not do is answer the
// question a reader actually has in front of a list of versions — "what
// changed?" — without reading two whole documents and holding the difference in
// their head. This dialog answers it directly.
//
// Three things are deliberate:
//
// 1. IT REUSES THE CONFLICT DIFF, NOT A SECOND ONE. `conflict-diff.ts` already
//    owns line alignment, word-level marks, and — the part that matters — the
//    work budgets that stop a large document from freezing the tab
//    (`LINE_DIFF_MAX_LINES`, `DIFF_MAX_MATCHES`). A version history reaches
//    documents at least as large as a conflict does, so a hand-rolled diff here
//    would be the same code minus the guards.
//
// 2. IT IS CALLED AS A THREE-WAY WITH THE OLD VERSION AS ITS OWN BASE:
//    `buildSideBySide(version, version, current)`. The direct (empty-base) arm
//    marks only insertions — `insOnlySegments` emits no `del` at all — so a
//    line that lost a clause would read as unchanged on the left and the
//    reader would never see what went. Passing the old version as the base puts
//    it on the three-way path, where the right-hand cell carries both the
//    deleted and the inserted words. The left column is `same` by construction
//    (it IS the base); that is correct, not a missing feature.
//
// 3. IT MUTATES NOTHING. The only verb in the footer is "Restore this version…",
//    and it CLOSES this dialog and hands back to the row's own two-step
//    arm→confirm rather than confirming here. Same hard rule as
//    `comment-popout.tsx`: nothing inside a dialog may open a second
//    `aria-modal`, because `connection-screens.tsx` disables every global
//    shortcut while any modal is in the document and a nested pair makes "is a
//    modal open" ambiguous to close.
//
// 4. IT OPENS AT THE FIRST CHANGE (#741 D14). A change is a maximal run of
//    consecutive non-`same` rows; the dialog scrolls the first into view on
//    open and steps through the rest with **Previous change** / **Next change**
//    under *Change 1 of 3*. Grace scrolled a long ECO twice to find one struck
//    ±0.10 — the comparison, not the reader, should know where the change is.
//
// Portalled to `document.body` for the reason every modal here is: the
// inspector rail is a flex/overflow container and a `z-50` rendered inside it
// loses to the document's sticky chrome.

import type { JSX, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { buildSideBySide, rowKind } from "./conflict-diff";
import type { Cell, DiffRow, Segment } from "./conflict-diff";

const FOCUSABLE_SELECTORS =
  'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])';

function getFocusable(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTORS));
}

/**
 * The dialog's title.
 *
 * The ordinal is OMITTED, never guessed (the epic-wide rule): a history that is
 * not fully loaded cannot be numbered from the oldest, so the title falls back
 * to naming the row's position rather than inventing a "v?".
 */
export function versionCompareTitle(ordinal: number | null | undefined): string {
  return ordinal === null || ordinal === undefined
    ? "This version compared with current"
    : `v${ordinal} compared with current`;
}

/** The column heading over the older side — same omission rule as the title. */
export function versionCompareColumnLabel(ordinal: number | null | undefined): string {
  return ordinal === null || ordinal === undefined ? "This version" : `v${ordinal}`;
}

/**
 * One side of one row.
 *
 * `null` is an empty cell — the other side added a line here. It renders as
 * blank rather than as the word "nothing": a diff column reads as a document,
 * and prose injected into it would be indistinguishable from content.
 */
function CompareCell(props: { cell: Cell; side: "version" | "current" }): JSX.Element {
  const { cell, side } = props;
  if (cell === null) {
    return (
      <pre
        data-dm-compare-side={side}
        className="m-0 whitespace-pre-wrap break-words rounded bg-zinc-50 px-2 py-1 text-sm text-zinc-400"
      />
    );
  }
  return (
    <pre
      data-dm-compare-side={side}
      className={[
        "m-0 whitespace-pre-wrap break-words rounded px-2 py-1 text-sm text-zinc-800",
        cell.kind === "same" ? "bg-white" : "bg-zinc-50",
      ].join(" ")}
    >
      {cell.segments.map((seg: Segment, i: number) => {
        if (seg.kind === "del") {
          return (
            <del key={i} className="dm-suggest-del rounded px-0.5">
              {seg.text}
            </del>
          );
        }
        if (seg.kind === "ins") {
          return (
            <ins key={i} className="dm-suggest-ins rounded px-0.5">
              {seg.text}
            </ins>
          );
        }
        return <Fragment key={i}>{seg.text}</Fragment>;
      })}
    </pre>
  );
}

/**
 * The changes in a diff: each a maximal run of consecutive rows that are not
 * `same`, as `[first, last]` row indices. A `too-large` diff is all `same` rows
 * (`zipPlain`), so it reports none and offers no stepping — the dialog already
 * says it could not compare line by line.
 */
export function diffChanges(rows: readonly DiffRow[]): Array<{ first: number; last: number }> {
  const changes: Array<{ first: number; last: number }> = [];
  rows.forEach((row, index) => {
    if (rowKind(row) === "same") return;
    const open = changes[changes.length - 1];
    if (open !== undefined && open.last === index - 1) open.last = index;
    else changes.push({ first: index, last: index });
  });
  return changes;
}

/**
 * The change to open at (#741 D14: a comment's **See what changed** lands on
 * the commented paragraph, not on an unrelated edit above it).
 *
 * The diff is line by line and a paragraph may be hard-wrapped over several
 * lines, so the quote's line need not itself have changed — the edit that set
 * `contextChanged` can be two lines further down the same paragraph. So: find
 * the row whose text holds the hint's first line (newer side first — the
 * quote survived — then older), take the block around it (rows up to the
 * nearest blank line on each side), and open at the first change inside that
 * block; failing that, the first change at or after the row; failing that,
 * the first change.
 */
export function initialChangeIndex(
  rows: readonly DiffRow[],
  changes: ReadonlyArray<{ first: number; last: number }>,
  hint: string | undefined
): number {
  const needle =
    (hint ?? "")
      .replace(/\r/g, "")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "") ?? "";
  if (needle === "" || changes.length === 0) return 0;
  const cellText = (row: DiffRow, side: "left" | "right"): string | null => {
    const cell = row[side];
    return cell === null ? null : cell.segments.filter((seg) => seg.kind !== "del").map((seg) => seg.text).join("");
  };
  const isBlank = (row: DiffRow): boolean =>
    (cellText(row, "left") ?? "").trim() === "" && (cellText(row, "right") ?? "").trim() === "";
  let at = -1;
  for (const side of ["right", "left"] as const) {
    at = rows.findIndex((row) => (cellText(row, side) ?? "").includes(needle));
    if (at !== -1) break;
  }
  if (at === -1) return 0;
  let blockStart = at;
  while (blockStart > 0 && !isBlank(rows[blockStart - 1]!)) blockStart -= 1;
  let blockEnd = at;
  while (blockEnd < rows.length - 1 && !isBlank(rows[blockEnd + 1]!)) blockEnd += 1;
  const inBlock = changes.findIndex((c) => c.last >= blockStart && c.first <= blockEnd);
  if (inBlock !== -1) return inBlock;
  const after = changes.findIndex((c) => c.last >= at);
  return after === -1 ? 0 : after;
}

/** "Change 2 of 3"; a single change needs no stepping and says "1 change". */
export function changePositionLabel(index: number, total: number): string {
  return total === 1 ? "1 change" : `Change ${index + 1} of ${total}`;
}

export interface VersionCompareDialogProps {
  /** The older version's content, already fetched by the row's selection. */
  versionContent: string;
  /** The document as it stands now. */
  currentContent: string;
  /** Ordinal of the older version, or null when the history is incomplete. */
  ordinal?: number | null;
  onClose: () => void;
  /**
   * Starts the row's restore flow. Absent when this viewer may not restore
   * (a dirty buffer, or the current version) — the footer then offers no verb,
   * per ADR-007's absence-not-disablement rule.
   */
  onRestore?: (() => void) | undefined;
  /** Overrides the title (#741: the sign-off compare's own wording). Absent
   *  means History's `versionCompareTitle(ordinal)`, unchanged. */
  title?: string | undefined;
  /** Overrides the older column's heading. Absent means History's default. */
  columnLabel?: string | undefined;
  /** Overrides the newer column's heading. Absent means "Current". */
  currentLabel?: string | undefined;
  /** A status line under the title (the sign-off compare's scope note, its
   *  "edited after you opened this" notice and **Compare again**). */
  status?: ReactNode;
  /** Text the dialog should open at (#741 D14: a comment's quote). Absent or
   *  unmatched opens at the first change. */
  initialChangeHint?: string | undefined;
}

export function VersionCompareDialog(props: VersionCompareDialogProps): JSX.Element {
  const { versionContent, currentContent, ordinal, onClose, onRestore } = props;
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const titleId = useId();

  // See the header note: the old version is its OWN base so the three-way arm
  // runs and deletions actually get marked.
  const diff = useMemo(
    () => buildSideBySide(versionContent, versionContent, currentContent),
    [versionContent, currentContent]
  );
  const changes = useMemo(() => diffChanges(diff.rows), [diff.rows]);
  // Row index → the change it belongs to, for the row's data attribute.
  const changeOfRow = useMemo(() => {
    const map = new Map<number, number>();
    changes.forEach((change, i) => {
      for (let row = change.first; row <= change.last; row += 1) map.set(row, i);
    });
    return map;
  }, [changes]);
  const [stepped, setStepped] = useState<{ base: string; hint: string | undefined; index: number } | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // The active change. It starts at the hinted (or first) change and follows
  // the stepper — but only for THIS base: a different older side (a new pair,
  // a new hint) starts over. A newer side that moves underneath (History's
  // current content after a save) keeps the reader's place, clamped to the
  // changes that still exist, rather than throwing them back to change 1.
  const steppedHere =
    stepped !== null && stepped.base === versionContent && stepped.hint === props.initialChangeHint ? stepped.index : null;
  const activeChange =
    changes.length === 0
      ? 0
      : Math.min(steppedHere ?? initialChangeIndex(diff.rows, changes, props.initialChangeHint), changes.length - 1);
  const step = (delta: number): void => {
    const next = activeChange + delta;
    if (next < 0 || next > changes.length - 1) return;
    setStepped({ base: versionContent, hint: props.initialChangeHint, index: next });
  };

  // Bring the active change into view: on open, then on every step. jsdom has
  // no `scrollIntoView`, hence the guard.
  useEffect(() => {
    if (changes.length === 0) return;
    const row = bodyRef.current?.querySelector<HTMLElement>(`[data-dm-compare-change="${activeChange}"]`);
    if (row !== null && row !== undefined && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "center" });
    }
    // Scroll on a STEP (or a new pair), never because the newer side re-diffed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeChange, versionContent]);

  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => {
      previousFocusRef.current?.focus();
    };
  }, []);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.key === "Escape") {
        // stopPropagation so Esc closes THIS surface only — the document view
        // binds Esc for its own dismissals.
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = getFocusable(dialog);
      if (focusable.length === 0) return;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (e.shiftKey) {
        if (document.activeElement === first) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    },
    [onClose]
  );

  function handleBackdropClick(e: MouseEvent<HTMLDivElement>): void {
    if (e.target === e.currentTarget) onClose();
  }

  const title = props.title ?? versionCompareTitle(ordinal);
  const columnLabel = props.columnLabel ?? versionCompareColumnLabel(ordinal);
  const currentLabel = props.currentLabel ?? "Current";

  return createPortal(
    <div
      role="presentation"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      data-dm-version-compare-backdrop="true"
      onClick={handleBackdropClick}
      onKeyDown={handleKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-dm-version-compare="true"
        className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-xl border border-zinc-200 bg-white shadow-xl"
        // React portal events bubble through the REACT tree, not the DOM tree.
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-5 py-4">
          <h2 id={titleId} className="text-base font-semibold text-zinc-900">
            {title}
          </h2>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="rounded-md px-2 py-1 text-sm font-medium text-zinc-600 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
          >
            Close
          </button>
        </div>

        {props.status !== undefined && props.status !== null ? (
          <div data-dm-compare-status className="border-b border-zinc-200 px-5 py-2 text-xs text-zinc-600">
            {props.status}
          </div>
        ) : null}

        {changes.length > 0 ? (
          <div
            data-dm-compare-stepper
            className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-zinc-200 px-5 py-2 text-xs text-zinc-600"
          >
            <span role="status" aria-live="polite" data-dm-compare-position>
              {changePositionLabel(activeChange, changes.length)}
            </span>
            {changes.length > 1 ? (
              <>
                {/* aria-disabled, never `disabled`: a focused button that turns
                    disabled drops focus to <body>, outside this dialog's
                    Escape and Tab handling. At an end the click is a no-op. */}
                <button
                  type="button"
                  aria-disabled={activeChange === 0}
                  onClick={() => step(-1)}
                  className="font-medium text-accent underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400 aria-disabled:text-zinc-400 aria-disabled:no-underline"
                >
                  Previous change
                </button>
                <button
                  type="button"
                  aria-disabled={activeChange === changes.length - 1}
                  onClick={() => step(1)}
                  className="font-medium text-accent underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400 aria-disabled:text-zinc-400 aria-disabled:no-underline"
                >
                  Next change
                </button>
              </>
            ) : null}
          </div>
        ) : null}

        <div ref={bodyRef} className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {/* Column headings. Single column at phone width — a two-column diff
              at 375px is two unreadable columns, not a comparison. */}
          <div className="mb-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
            <p className="dm-section-label">
              {columnLabel}
            </p>
            <p className="dm-section-label">
              {currentLabel}
            </p>
          </div>

          {diff.mode === "too-large" ? (
            <p role="status" className="mb-2 text-xs text-zinc-500">
              Too large to compare line by line
            </p>
          ) : null}

          <div className="space-y-0.5">
            {diff.rows.map((row: DiffRow, index: number) => {
              const change = changeOfRow.get(index);
              const active = change !== undefined && change === activeChange;
              return (
                <div
                  key={index}
                  data-dm-compare-row={rowKind(row)}
                  {...(change !== undefined ? { "data-dm-compare-change": String(change) } : {})}
                  {...(active ? { "data-dm-compare-active": "true" } : {})}
                  className={[
                    "grid grid-cols-1 gap-2 rounded sm:grid-cols-2",
                    active ? "ring-2 ring-amber-300 ring-offset-1" : "",
                  ].join(" ")}
                >
                  <CompareCell cell={row.left} side="version" />
                  <CompareCell cell={row.right} side="current" />
                </div>
              );
            })}
          </div>
        </div>

        {onRestore !== undefined ? (
          <div className="flex items-center justify-end gap-2 border-t border-zinc-200 px-5 py-3">
            {/* Closes and hands back to the ROW's two-step confirm — never a
                second aria-modal (see the header note). */}
            <button
              type="button"
              onClick={() => {
                onClose();
                onRestore();
              }}
              className="rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
            >
              Restore this version…
            </button>
          </div>
        ) : null}
      </div>
    </div>,
    document.body
  );
}
