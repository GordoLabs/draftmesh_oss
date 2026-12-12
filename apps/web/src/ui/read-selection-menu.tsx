// Selection popup for the rendered (Viewing/Suggesting) DocModes
// (2026-07-04): after the user selects any text in the rendered document,
// this floating menu offers the things you can do with a selection there —
// Comment on it, Ask about it, or Suggest an edit to it (P1-2). It replaces
// the removed ENH-3c double-click edit accelerator: double/triple click are
// now pure native word/paragraph selection gestures, which summon this menu
// like any other selection.
//
// Unlike SelectionBubble (code view, CM-selection-driven, CM-geometry-
// positioned), the rendered surface has NO live CM selection — selections
// happen in the browser's native Selection over widget-rendered HTML — so
// the parent (document-view.tsx) tracks `selectionchange` and hands this
// component a pre-computed position relative to the prose container. This
// component is purely presentational: visibility semantics live entirely in
// the parent's gate + the `position !== null` check.
//
// #406 Phase 2 — "Selection menu" target state:
//   • Annotation verbs ONLY, ordered by mode: Suggesting shows
//     Suggest edit · Comment · Ask; Viewing and (#605) Editing show
//     Comment · Ask. Suggesting an edit is a Suggest-mode act, so the verb is
//     absent while Viewing, and pointless while Editing — you can just edit.
//   • A verb the viewer's grant forbids is ABSENT (its handler prop is simply
//     not wired), never greyed.
//   • A verb THIS SELECTION blocks (multi-block, inside a marker span,
//     unmappable) stays, dimmed via aria-disabled (NOT the `disabled`
//     attribute — a keyboard user must still be able to reach it and read
//     why), and the menu grows ONE visible caption line under the row
//     carrying the reason. The reason is never only in `title=`.
//   • "Copy link to section" is not a verb — it moved into the menu's own
//     "⋯" overflow.

import type { JSX, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { CommentIcon, LinkIcon, PencilIcon } from "./icons";
import { commentShortcutAria } from "./comment-shortcut";

// preventDefault on mousedown (not click) keeps the native DOM selection
// alive while a menu button is activated — otherwise the button's own
// focus/click would collapse the selection before the handler can read it
// (same trick as selection-bubble.tsx's preserveEditorFocus).
function preserveSelection(e: ReactMouseEvent): void {
  e.preventDefault();
}

/**
 * document-view.tsx's per-selection anchor-failure reasons are written as
 * terse status fragments (they were `title=` tooltips). Now that they print as
 * a visible caption the board's full sentences are the product copy; anything
 * not in this table (the dirty-buffer and marker-lock reasons, which are
 * already sentences about what to do next) prints verbatim.
 */
const CAPTION_COPY: Readonly<Record<string, string>> = {
  "Select within a single block": "Suggest needs a selection inside a single paragraph or list item.",
  "Selection touches a comment marker": "Suggest can't start inside another comment's text.",
  "This content can't be quoted": "This selection can't be quoted.",
};

export function captionForReason(reason: string): string {
  return CAPTION_COPY[reason] ?? reason;
}

/** One annotation verb in the row. */
type Verb = {
  key: "suggest" | "comment" | "ask";
  label: string;
  ariaLabel: string;
  icon: JSX.Element;
  onActivate: () => void;
  disabled: boolean;
  reason: string | undefined;
  /** #605: the verb's keyboard chord, when it has one. */
  shortcut?: { label: string; aria: string };
};

const VERB_CLASS =
  "flex h-[30px] items-center gap-1.5 whitespace-nowrap rounded-lg px-[11px] text-[13px] font-medium text-zinc-700";

const MORE_ITEM_CLASS =
  "flex h-9 w-full items-center gap-2.5 whitespace-nowrap rounded-lg px-2.5 text-left text-[13px] text-zinc-700 hover:bg-zinc-100";

export function ReadSelectionMenu(props: {
  /** Popup position relative to the prose container, or null to hide. */
  position: { top: number; left: number } | null;
  /** Parent-computed mode/overlay gate (a rendered mode, no preview/latest overlay, composer closed). */
  visible: boolean;
  /** "Comment". Optional like every other verb: a caller with no comment
   *  capability simply omits it, and the verb is absent rather than greyed. */
  onComment?: () => void;
  commentDisabled?: boolean;
  commentDisabledReason?: string;
  /** #250 D1: "Ask" — the same composer in question mode. Omitted where the
   *  caller doesn't offer asking — the HTML doc-frame menu, whose anchors can
   *  be unverifiable, stays Comment-only. Shares Comment's disabled gate and
   *  reason: creating a question needs the same comment capability. */
  onAsk?: () => void;
  /** "Suggest edit". Omitted for formats that have no suggestion surface
   *  (HTML docs are view/comment only) and for a viewer whose grant forbids
   *  suggesting. Rendered only in `mode === "suggest"` — see the header. */
  onSuggest?: () => void;
  suggestDisabled?: boolean;
  suggestDisabledReason?: string;
  /** "Copy link to section" — a read-only action, never disabled, and since
   *  Phase 2 it lives in the "⋯" overflow rather than the verb row. */
  onCopyLink?: () => void;
  /**
   * Which mode summoned the menu. "suggest" leads with Suggest edit; "view"
   * (the default) and "edit" (#605) offer Comment and Ask only.
   */
  mode?: "view" | "suggest" | "edit";
  /** #605: the Comment chord as people read it (`commentShortcutLabel`), shown
   *  in the Comment button's tooltip and exposed as `aria-keyshortcuts`.
   *  Omitted where the chord doesn't reach this menu (the HTML doc-frame). */
  commentShortcut?: string | null;
  /**
   * Issue #434: a one-off message about the LAST verb the viewer clicked —
   * e.g. Comment/Ask on a selection that could not be mapped back to the
   * source. Announced (role="status") and shown in the caption slot, taking
   * precedence over a disabled verb's reason, so a click is never silent.
   */
  notice?: string | null;
}): JSX.Element | null {
  const {
    position,
    visible,
    onComment,
    commentDisabled,
    commentDisabledReason,
    onAsk,
    onSuggest,
    suggestDisabled,
    suggestDisabledReason,
    onCopyLink,
    mode = "view",
    notice = null,
    commentShortcut = null,
  } = props;

  const [moreOpen, setMoreOpen] = useState(false);
  const moreWrapRef = useRef<HTMLSpanElement | null>(null);

  // The popup is unmounted/remounted per selection, but `visible` can also
  // flip while it stays mounted — retire a stale submenu either way.
  useEffect(() => {
    if (!visible || position === null) setMoreOpen(false);
  }, [visible, position]);

  useEffect(() => {
    if (!moreOpen) return;
    const onDocMouseDown = (e: MouseEvent): void => {
      const wrap = moreWrapRef.current;
      if (wrap !== null && e.target instanceof Node && wrap.contains(e.target)) return;
      setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, [moreOpen]);

  if (!visible || position === null) return null;

  const verbs: Verb[] = [];
  // Order is the whole point of `mode`: Suggesting leads with the verb that
  // mode exists for; Viewing never offers it at all.
  if (mode === "suggest" && onSuggest != null) {
    verbs.push({
      key: "suggest",
      label: "Suggest edit",
      // aria-label deliberately differs from the toolbar's affordances: both
      // can be on screen at once, and duplicate role+name pairs are ambiguous
      // for AT and for every exact-name query in the test suites.
      ariaLabel: "Suggest edit",
      icon: <PencilIcon className="h-4 w-4" />,
      onActivate: onSuggest,
      disabled: suggestDisabled === true,
      reason: suggestDisabledReason,
    });
  }
  if (onComment != null) {
    verbs.push({
      key: "comment",
      label: "Comment",
      ariaLabel: "Comment on this selection",
      icon: <CommentIcon className="h-4 w-4" />,
      onActivate: onComment,
      disabled: commentDisabled === true,
      reason: commentDisabledReason,
      ...(commentShortcut !== null && commentShortcut !== ""
        ? { shortcut: { label: commentShortcut, aria: commentShortcutAria(commentShortcut) } }
        : {}),
    });
  }
  if (onAsk != null) {
    verbs.push({
      key: "ask",
      label: "Ask",
      // Distinct accessible name from the code-view bubble's "Ask a question
      // about selection" — same duplicate-role+name reason as above.
      ariaLabel: "Ask a question about this selection",
      icon: <QuestionIcon className="h-4 w-4" />,
      onActivate: onAsk,
      // Asking rides Comment's gate exactly: same capability, same anchor.
      disabled: commentDisabled === true,
      reason: commentDisabledReason,
    });
  }

  // A menu with no verb at all has nothing to offer: the section actions are
  // not worth a popup on their own (they have header/overflow homes).
  if (verbs.length === 0) return null;

  const hasMore = onCopyLink != null;

  // ONE caption for the row — the first blocked verb in render order, which is
  // the one the viewer reached for.
  let caption: string | null = null;
  for (const v of verbs) {
    if (v.disabled && v.reason !== undefined && v.reason !== "") {
      caption = captionForReason(v.reason);
      break;
    }
  }

  const onKeyDown = (e: ReactKeyboardEvent): void => {
    if (e.key !== "Escape") return;
    if (!moreOpen) return;
    // Escape closes the submenu FIRST — the parent's own Escape handling
    // (dismissing the whole popup) only gets the next press.
    e.stopPropagation();
    e.preventDefault();
    setMoreOpen(false);
  };

  return (
    <div
      role="menu"
      aria-label="Annotate selection"
      data-dm-read-selection-menu
      onKeyDown={onKeyDown}
      className="absolute z-40 flex flex-col rounded-xl border border-zinc-300 bg-white p-[5px] shadow-lg"
      style={{ top: position.top, left: position.left }}
    >
      <div className="flex items-center gap-0.5">
        {verbs.map((v) => (
          <button
            key={v.key}
            type="button"
            aria-label={v.ariaLabel}
            // aria-disabled, never `disabled`: a dimmed verb stays focusable
            // so a keyboard user can land on it and hear the caption.
            {...(v.disabled ? { "aria-disabled": "true" as const } : {})}
            onMouseDown={preserveSelection}
            onClick={v.disabled ? undefined : v.onActivate}
            // The reason wins the tooltip: it is what the viewer needs when
            // the verb is dimmed. Otherwise a verb with a chord names it.
            {...(v.reason !== undefined && v.reason !== ""
              ? { title: v.reason }
              : v.shortcut !== undefined
                ? { title: `${v.label} (${v.shortcut.label})` }
                : {})}
            {...(v.shortcut !== undefined ? { "aria-keyshortcuts": v.shortcut.aria } : {})}
            className={VERB_CLASS + (v.disabled ? " cursor-not-allowed text-zinc-400" : " hover:bg-zinc-100")}
          >
            {v.icon} {v.label}
          </button>
        ))}
        {hasMore ? (
          <>
            <span aria-hidden="true" className="mx-[3px] h-[18px] w-px bg-zinc-200" />
            <span ref={moreWrapRef} className="relative">
              <button
                type="button"
                aria-label="More"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                onMouseDown={preserveSelection}
                onClick={() => setMoreOpen((v) => !v)}
                className={VERB_CLASS + " hover:bg-zinc-100"}
              >
                <DotsIcon className="h-4 w-4" />
              </button>
              {moreOpen ? (
                <span
                  role="menu"
                  aria-label="Section actions"
                  data-dm-selection-more
                  className="absolute right-0 top-9 z-50 block min-w-[210px] rounded-xl border border-zinc-300 bg-white p-1.5 shadow-lg"
                >
                  {onCopyLink != null ? (
                    <button
                      type="button"
                      aria-label="Copy link to section"
                      onMouseDown={preserveSelection}
                      onClick={() => {
                        setMoreOpen(false);
                        onCopyLink();
                      }}
                      className={MORE_ITEM_CLASS}
                    >
                      <LinkIcon className="h-4 w-4" /> Copy link to section
                    </button>
                  ) : null}
                </span>
              ) : null}
            </span>
          </>
        ) : null}
      </div>
      {notice !== null && notice !== "" ? (
        <span
          role="status"
          aria-live="polite"
          data-dm-selection-notice
          className="mt-1 max-w-[300px] whitespace-normal border-t border-zinc-100 px-[11px] pb-1 pt-1.5 text-xs leading-snug text-amber-700"
        >
          {notice}
        </span>
      ) : caption !== null ? (
        <span
          data-dm-selection-caption
          className="mt-1 max-w-[300px] whitespace-normal border-t border-zinc-100 px-[11px] pb-1 pt-1.5 text-xs leading-snug text-zinc-500"
        >
          {caption}
        </span>
      ) : null}
    </div>
  );
}

function QuestionIcon(props: { className?: string }): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      aria-hidden="true"
      className={props.className ?? "h-4 w-4"}
    >
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9.88 9a2.25 2.25 0 1 1 3.2 2.02c-.68.33-1.08 1.03-1.08 1.79v.44"
      />
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 16.5h.01" />
      <circle cx="12" cy="12" r="9" />
    </svg>
  );
}

function DotsIcon(props: { className?: string }): JSX.Element {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      aria-hidden="true"
      className={props.className ?? "h-4 w-4"}
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="M5 12h.01M12 12h.01M19 12h.01" />
    </svg>
  );
}
