// ENH-3e/3f: floating bubble toolbar over a non-empty selection, EDIT MODE
// ONLY. In read/comment mode there is ZERO formatting chrome (ENH-3e) — the
// `visible` prop is the parent's mode/overlay gate (edit mode, no version
// preview, not marker-adoption-locked, composer closed; see document-view.tsx/
// editor-shell.tsx callers for the exact expression) — this component itself
// only adds the empty-selection/missing-view/missing-selection checks that
// are intrinsic to "is there something to show a bubble over".
//
// Positioning is CM-geometry-derived (`view.coordsAtPos`), matching the
// CM-doc-is-truth convention annotation-margin.tsx already established for
// chip placement — never a DOM Selection API rect.

import type { JSX, MouseEvent as ReactMouseEvent } from "react";
import type { CmViewAccess } from "../editor/cm-view-access";
import { insertLink, toggleBold, toggleInlineCode, toggleItalic } from "../editor/editor-state";
import { useSelectionSettled } from "./selection-settle";

/** Vertical offset (px) the bubble is drawn above the selection start. */
const BUBBLE_OFFSET_PX = 40;

// preventDefault on mousedown (not click) keeps focus — and therefore the
// live CM selection — on the editor while a bubble button is activated, so
// the formatting/comment commands operate on the selection that summoned the
// bubble rather than whatever the button's own focus would collapse it to
// (same trick as read-selection-menu.tsx's preserveSelection).
function preserveEditorFocus(e: ReactMouseEvent): void {
  e.preventDefault();
}

export function SelectionBubble(props: {
  /** The live CM6 view, as an accessor — see `editor/cm-view-access.ts` for
   *  why a view is never handed over as a prop directly (issue #409). */
  view: CmViewAccess | null;
  /** CM6 primary selection, tracked by the parent via onSelectionChange. */
  selection: { from: number; to: number } | null;
  /** Parent-computed mode/overlay gate (edit mode only, no preview, not locked, composer closed). */
  visible: boolean;
  onComment: () => void;
  commentDisabled: boolean;
  commentDisabledReason?: string;
  /** #250 D1: "Ask" — opens the same composer in question mode. Optional
   *  (mirroring ReadSelectionMenu's `onSuggest`/`onCopyLink`): a caller that
   *  doesn't wire it simply doesn't get the button. Gated on exactly the same
   *  `commentDisabled`/reason as Comment — asking IS commenting, scope-wise
   *  (`MARKER_POST_SCOPE.question === "marker_comment"`). */
  onAsk?: () => void;
  /** HTML docs: the markdown formatting commands (bold/italic/code/link all
   *  insert markdown delimiters) are meaningless in an HTML document, and the
   *  buffer is read-only there anyway — so the bubble collapses to just the
   *  Comment affordance rather than showing four inert buttons. Defaults true. */
  formattingEnabled?: boolean;
  /** #605: the Comment chord as people read it (`commentShortcutLabel`) —
   *  named in the Comment button's tooltip unless a disabled reason owns it. */
  commentShortcut?: string | null;
}): JSX.Element | null {
  const { selection, visible, onComment, commentDisabled, commentDisabledReason, onAsk } = props;
  const commentShortcut = props.commentShortcut ?? null;
  // Resolved during render, so everything below reads exactly as it did when
  // the view itself was the prop.
  const view = props.view === null ? null : props.view();
  const formattingEnabled = props.formattingEnabled ?? true;

  // The bubble waits for the selection GESTURE to finish rather than
  // appearing on the first non-empty selection a drag passes through — see
  // selection-settle.ts. Called before any early return, as hooks must be.
  const settled = useSelectionSettled(
    selection !== null && selection.from !== selection.to
      ? `${selection.from}:${selection.to}`
      : null,
  );
  const hasSelection = selection !== null && selection.from !== selection.to;

  // ENH-3e: read/comment mode shows ZERO formatting chrome; an empty
  // selection (nothing wrapped) shows nothing either.
  if (!visible || view === null || !hasSelection || !settled) {
    return null;
  }

  // coordsAtPos can return null (or, per annotation-margin.tsx's own
  // coordsAtPos guard, throw) when the offset falls inside a decoration CM's
  // layout engine can't resolve a sub-position within (e.g. jsdom, or an
  // off-screen block) — this must never prevent the bubble from rendering:
  // visibility semantics are owned entirely by the `visible`/selection checks
  // above, not by whether layout happens to be resolvable this render pass.
  let top = 0;
  let left = 0;
  try {
    const coords = view.coordsAtPos(Math.min(selection.from, selection.to));
    if (coords !== null) {
      const scrollerRect = view.scrollDOM.getBoundingClientRect();
      top = coords.top - scrollerRect.top - BUBBLE_OFFSET_PX;
      left = Math.max(0, coords.left - scrollerRect.left);
    }
  } catch (err) {
    // Fall through to the top:0/left:0 fallback — still render the bubble
    // (visibility must never depend on layout resolvability). Unresolvable
    // layout normally surfaces as coordsAtPos returning null (handled above
    // without throwing), so an actual throw is unexpected — log it rather
    // than silently mispositioning forever.
    console.error("[selection-bubble] coordsAtPos threw; using origin fallback.", err);
  }

  // Formatting buttons deliberately have no "close after use" logic: each
  // toggle* command re-selects the wrapped text (e.g. "word" -> "**word**"
  // with the new delimiters re-selected), so the parent's onSelectionChange
  // feed reports a still-non-empty selection and this component simply
  // re-renders in place at the (possibly shifted) new coordinates.
  return (
    <div
      role="toolbar"
      aria-label="Text formatting"
      data-dm-bubble-toolbar
      className="absolute z-40 flex items-center gap-1 rounded-md border border-zinc-300 bg-white px-1 py-0.5 shadow-md"
      style={{ top, left }}
    >
      {formattingEnabled ? (
        <>
      <button
        type="button"
        aria-label="Bold"
        onMouseDown={preserveEditorFocus}
        onClick={() => toggleBold(view)}
        className="rounded px-2 py-1 text-sm font-bold text-zinc-700 hover:bg-zinc-100"
      >
        B
      </button>
      <button
        type="button"
        aria-label="Italic"
        onMouseDown={preserveEditorFocus}
        onClick={() => toggleItalic(view)}
        className="rounded px-2 py-1 text-sm italic text-zinc-700 hover:bg-zinc-100"
      >
        I
      </button>
      <button
        type="button"
        aria-label="Inline code"
        onMouseDown={preserveEditorFocus}
        onClick={() => toggleInlineCode(view)}
        className="rounded px-2 py-1 font-mono text-sm text-zinc-700 hover:bg-zinc-100"
      >
        {"<>"}
      </button>
      <button
        type="button"
        aria-label="Link"
        onMouseDown={preserveEditorFocus}
        onClick={() => insertLink(view)}
        className="rounded px-2 py-1 text-sm text-zinc-700 hover:bg-zinc-100"
      >
        🔗
      </button>
        </>
      ) : null}
      <button
        type="button"
        aria-label="Comment on selection"
        onMouseDown={preserveEditorFocus}
        onClick={onComment}
        disabled={commentDisabled}
        title={
          commentDisabledReason !== undefined && commentDisabledReason !== ""
            ? commentDisabledReason
            : commentShortcut !== null && commentShortcut !== ""
              ? `Comment (${commentShortcut})`
              : undefined
        }
        className={
          "rounded px-2 py-1 text-sm text-amber-700 hover:bg-amber-50" +
          (commentDisabled ? " cursor-not-allowed opacity-50" : "")
        }
      >
        💬
      </button>
      {/* #250 D1. The accessible name deliberately differs from the read-mode
          menu's "Ask a question about this selection": both toolbars can be on
          screen at once, and duplicate role+name pairs are ambiguous for AT
          and for every exact-name query in the suites (the rule
          read-selection-menu.tsx records for its own Comment button). */}
      {onAsk != null ? (
        <button
          type="button"
          aria-label="Ask a question about selection"
          onMouseDown={preserveEditorFocus}
          onClick={onAsk}
          disabled={commentDisabled}
          title={commentDisabledReason}
          className={
            "rounded px-2 py-1 text-sm text-amber-700 hover:bg-amber-50" +
            (commentDisabled ? " cursor-not-allowed opacity-50" : "")
          }
        >
          ❓
        </button>
      ) : null}
    </div>
  );
}
