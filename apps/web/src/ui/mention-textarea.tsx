// MentionTextarea: controlled textarea with @-mention typeahead
// (threaded-replies spec 2026-07-04; grouped sections: comment-mentions D7).
//
// Suggestions come from `participants` (derived from workspace markers + self
// — see mentions.ts). The listbox is split into People / Agents sections;
// agents are the participants carrying `principalKind: "agent"`. A mention is
// always a principal. Picking a suggestion inserts "@Name " into the text;
// structured refs are extracted at submit time via extractMentionRefs, so the
// inline @Name stays in the prose (portability — raw-file readers still see
// it).
//
// a11y: one role="listbox" with role="option" rows and aria-activedescendant
// on the textarea; section headers are role="presentation" rows (they must not
// be options — arrow keys walk a FLAT index across sections). All rendering is
// React text nodes — never dangerouslySetInnerHTML.
//
// Issue #1168: the listbox is PORTALLED to document.body at a fixed position
// measured from the textarea (below it, or above when fewer than 200px are
// left under it), re-measured on any scroll or resize while open — the
// editor's slash-menu precedent. Inside the rail it used to be an absolute
// child of a card whose `content-visibility` clips paint, so it opened cut
// off under the next card.
//
// Issue #1168 also adds the unlinked-mention notice: when the surrounding
// MentionComposeContext says the mentionables roster loaded, every @-name the
// text would store as a name-only ref (unlinkedMentionRefs — the posted
// chip's "not linked" rule) is named under the box, live, before posting.
// The token being typed is not flagged while the picker still offers matches.
// Each row offers `Use @Full Name` when exactly one listed person fits
// (suggestMentionFix). It names only the typed token — never a person outside
// the roster.

import type { JSX } from "react";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PrincipalRef } from "@draftmesh/contracts";
import {
  findActiveMentionToken,
  replaceMentionToken,
  suggestMentionFix,
  unlinkedMentionRefs,
} from "../workspaces/mentions";

/** One pickable row. It yields an inserted "@Name ". */
type Suggestion = { kind: "principal"; name: string; ref: PrincipalRef };

interface Section {
  label: "People" | "Agents";
  items: Suggestion[];
}

/**
 * Issue #1168: what the document around a composer knows about its roster.
 * `rosterAvailable` — the mentionables roster loaded, so "nobody on the list
 * matches" means something; `rosterPartial` — the server said the list may
 * be incomplete, so the notice hedges. The default (no provider) shows no
 * notice at all.
 */
export interface MentionComposeContextValue {
  rosterAvailable: boolean;
  rosterPartial: boolean;
}

export const MentionComposeContext = createContext<MentionComposeContextValue>({
  rosterAvailable: false,
  rosterPartial: false,
});

/** Rows named before the notice collapses the rest into "+N more". */
const NOTICE_ROW_CAP = 3;
/** Below this much room under the textarea, the listbox opens above it. */
const LISTBOX_FLIP_THRESHOLD_PX = 200;
const LISTBOX_GAP_PX = 4;

type ListboxPosition = { left: number; top: number } | { left: number; bottom: number };

function listboxPositionFor(textarea: HTMLTextAreaElement | null): ListboxPosition {
  if (textarea === null) return { left: 0, top: 0 };
  const rect = textarea.getBoundingClientRect();
  const below = window.innerHeight - rect.bottom;
  if (below < LISTBOX_FLIP_THRESHOLD_PX) {
    return { left: rect.left, bottom: window.innerHeight - rect.top + LISTBOX_GAP_PX };
  }
  return { left: rect.left, top: rect.bottom + LISTBOX_GAP_PX };
}

export function MentionTextarea(props: {
  value: string;
  onChange: (value: string) => void;
  participants: PrincipalRef[];
  ariaLabel: string;
  rows?: number;
  className?: string;
  disabled?: boolean;
  // Focus the textarea on mount (e.g. CommentComposer's focus-on-mount behavior).
  autoFocus?: boolean;
  /**
   * Issue #1289: the phone thread sheet's composer. It sizes the box itself
   * (auto-grow), hands it to MSheet as the initial focus target and fills it
   * from the quick-reply chips, so it needs the node; the wrapper class lets
   * the box take the flex row's width. All optional; the desktop chip's
   * Reply / Answer / Edit boxes pass only `inputRef`, to focus on open (#1247).
   */
  inputRef?: { current: HTMLTextAreaElement | null };
  placeholder?: string;
  testId?: string;
  wrapperClassName?: string;
}): JSX.Element {
  const {
    value,
    onChange,
    participants,
    ariaLabel,
    rows = 3,
    className,
    disabled = false,
    autoFocus,
    inputRef,
    placeholder,
    testId,
    wrapperClassName = "relative",
  } = props;
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  // One node, two holders: this component's own ref (the listbox measures and
  // refocuses through it) and the caller's, when it passed one.
  const setTextareaNode = (node: HTMLTextAreaElement | null): void => {
    textareaRef.current = node;
    if (inputRef !== undefined) inputRef.current = node;
  };
  const [token, setToken] = useState<{ start: number; query: string } | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const compose = useContext(MentionComposeContext);

  useEffect(() => {
    if (autoFocus) textareaRef.current?.focus();
  }, []);

  const query = token === null || dismissed ? null : token.query.toLowerCase();
  const matches = (name: string): boolean => query !== null && name.toLowerCase().startsWith(query);
  const allSections: Section[] = [
    {
      label: "People",
      items: participants
        .filter((p) => p.principalKind !== "agent" && matches(p.name))
        .map((p): Suggestion => ({ kind: "principal", name: p.name, ref: p })),
    },
    {
      label: "Agents",
      items: participants
        .filter((p) => p.principalKind === "agent" && matches(p.name))
        .map((p): Suggestion => ({ kind: "principal", name: p.name, ref: p })),
    },
  ];
  const sections = allSections.filter((s) => s.items.length > 0);
  const suggestions = sections.flatMap((s) => s.items);
  const open = suggestions.length > 0;
  const clampedHighlight = Math.min(highlight, Math.max(0, suggestions.length - 1));

  // Issue #1168: the portalled listbox's fixed position, measured while open.
  const [listboxPos, setListboxPos] = useState<ListboxPosition>({ left: 0, top: 0 });
  useLayoutEffect(() => {
    if (!open) return;
    setListboxPos(listboxPositionFor(textareaRef.current));
  }, [open, value]);
  useEffect(() => {
    if (!open) return;
    const recompute = (): void => setListboxPos(listboxPositionFor(textareaRef.current));
    // Capture: the rail and the document scroll inside their own containers.
    window.addEventListener("scroll", recompute, true);
    window.addEventListener("resize", recompute);
    return () => {
      window.removeEventListener("scroll", recompute, true);
      window.removeEventListener("resize", recompute);
    };
  }, [open]);

  // Issue #1168: the @-names that would reach nobody. Only when the roster
  // loaded — without it the list is just names seen in markers. The token
  // still being typed is left alone while the picker offers matches for it.
  const activeQuery = open && token !== null ? token.query.toLowerCase() : null;
  const unlinked = compose.rosterAvailable
    ? unlinkedMentionRefs(value, participants).filter(
        (ref) => activeQuery === null || ref.name.toLowerCase() !== activeQuery
      )
    : [];

  function applyFix(typed: string, fullName: string): void {
    onChange(replaceMentionToken(value, typed, fullName, participants));
    requestAnimationFrame(() => textareaRef.current?.focus());
  }

  function syncToken(nextValue: string, caret: number): void {
    setToken(findActiveMentionToken(nextValue, caret));
    setDismissed(false);
    setHighlight(0);
  }

  function pick(item: Suggestion): void {
    if (token === null) return;
    const before = value.slice(0, token.start);
    // The whole token word must be replaced, not just up to the live caret —
    // the caret can sit mid-token (e.g. after arrow-key movement), in which
    // case slicing at the caret would leave a residual word tail behind.
    const wordEnd =
      token.start + 1 + (/^[^\s@]*/.exec(value.slice(token.start + 1))?.[0]?.length ?? 0);
    const after = value.slice(wordEnd);
    const inserted = `@${item.name} `;
    onChange(before + inserted + after);
    setToken(null);
    // Restore focus and place the caret after the inserted mention.
    const nextCaret = before.length + inserted.length;
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (ta !== null) {
        ta.focus();
        ta.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (!open) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setHighlight((h) => Math.min(h + 1, suggestions.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHighlight((h) => Math.max(h - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = suggestions[clampedHighlight];
      if (chosen !== undefined) pick(chosen);
    } else if (e.key === "Escape") {
      e.preventDefault();
      // The Escape closes the listbox only — never the sheet or dialog around
      // the box (the phone thread sheet dismisses itself on Escape, #1289).
      e.stopPropagation();
      setDismissed(true);
    }
  }

  function suggestionKey(item: Suggestion): string {
    return item.ref.principalId ?? `name:${item.name.toLowerCase()}`;
  }

  // Flat option index across sections, so aria-activedescendant and the arrow
  // keys agree regardless of which sections are present.
  let optionIndex = -1;

  return (
    <div className={wrapperClassName}>
      <textarea
        ref={setTextareaNode}
        aria-label={ariaLabel}
        {...(placeholder !== undefined ? { placeholder } : {})}
        {...(testId !== undefined ? { "data-testid": testId } : {})}
        aria-expanded={open}
        aria-activedescendant={open ? `dm-mention-opt-${clampedHighlight}` : undefined}
        value={value}
        rows={rows}
        disabled={disabled}
        className={className ?? "w-full resize-y rounded border border-zinc-200 bg-white p-2 text-sm text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"}
        onChange={(e) => {
          onChange(e.target.value);
          syncToken(e.target.value, e.target.selectionStart ?? e.target.value.length);
        }}
        onKeyDown={handleKeyDown}
        onClick={(e) => syncToken(value, (e.target as HTMLTextAreaElement).selectionStart ?? value.length)}
        onSelect={(e) => syncToken(value, (e.target as HTMLTextAreaElement).selectionStart ?? value.length)}
        onBlur={() => {
          // Delay so an option mousedown can fire before the list unmounts.
          setTimeout(() => setToken(null), 0);
        }}
      />
      {open ? createPortal(
        <ul
          role="listbox"
          aria-label="Mention suggestions"
          data-dm-mention-listbox=""
          style={{ position: "fixed", ...listboxPos }}
          className="z-50 max-h-48 w-64 overflow-auto rounded-lg border border-zinc-200 bg-white py-1 shadow-lg"
        >
          {sections.map((section) => (
            <li key={section.label} role="presentation">
              <span
                className="dm-section-label block px-3 pt-1.5 pb-0.5"
                aria-hidden="true"
              >
                {section.label}
              </span>
              {/* role="group" — the ARIA pattern for labelled option sections
                  inside one listbox (the arrow keys still walk a flat index). */}
              <ul role="group" aria-label={section.label}>
                {section.items.map((item) => {
                  optionIndex += 1;
                  const i = optionIndex;
                  return (
                    <li
                      key={suggestionKey(item)}
                      id={`dm-mention-opt-${i}`}
                      role="option"
                      aria-selected={i === clampedHighlight}
                      // Pick on CLICK, not mousedown (#1289): a mousedown pick
                      // closed the listbox at once, so the click that follows
                      // landed on whatever sat under it — on the phone sheet,
                      // a quick-reply chip that replaced the draft. Mousedown
                      // only keeps the textarea focused, which keeps the
                      // listbox open until the click arrives.
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pick(item)}
                      className={
                        "flex cursor-pointer items-baseline justify-between gap-2 px-3 py-1.5 text-sm text-zinc-800" +
                        (i === clampedHighlight ? " bg-zinc-100" : "")
                      }
                    >
                      <span>{item.name}</span>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>,
        document.body
      ) : null}
      {unlinked.length > 0 ? (
        <div
          role="status"
          data-dm-mention-unlinked=""
          className="mt-1 border-l-2 border-amber-400 pl-2 text-xs text-zinc-600"
        >
          {unlinked.slice(0, NOTICE_ROW_CAP).map((ref) => {
            const fix = suggestMentionFix(ref.name, participants);
            return (
              <p key={ref.name.toLowerCase()} className="py-0.5">
                {`“@${ref.name}” isn't linked to anyone who can see this document, ${
                  compose.rosterPartial
                    ? "so they may not be emailed about it."
                    : "so no one will be emailed about it."
                }`}
                {fix !== null ? (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="font-medium text-zinc-800 underline hover:text-zinc-950"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => applyFix(ref.name, fix.name)}
                    >
                      {`Use @${fix.name}`}
                    </button>
                  </>
                ) : null}
              </p>
            );
          })}
          {unlinked.length > NOTICE_ROW_CAP ? (
            <p className="py-0.5">{`+${unlinked.length - NOTICE_ROW_CAP} more`}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
