// CommentComposer: inline form for authoring a new comment — or, in question
// mode (#250 D1), a new question — on a selected span.
//
// a11y: labelled form, focused textarea on mount, disabled submit when empty.
// Security: quote and text are React text nodes only — never dangerouslySetInnerHTML.
// Git vocabulary never user-facing. Error copy always from the daemon envelope.

import type { JSX } from "react";
import { useState } from "react";
import type { MarkerRequirement, PrincipalRef } from "@draftmesh/contracts";
import type { AnchorHint } from "../workspaces/selection-anchor";
import { anchorDisplayText } from "../workspaces/anchor-display";
import { RETRY_BUTTON_CLASSES } from "./workspace-screens";
import { MentionTextarea } from "./mention-textarea";
import { AssigneePicker } from "./assignee-picker";
import { extractMentionRefs } from "../workspaces/mentions";
import { RequiresSelect, requiresToSend, type RequiresChoice } from "./human-decision-badge";


/**
 * UI review 2026-08-02: cap the displayed anchor quote and cut it on a word
 * boundary — a long selection used to render in full, and any cut looked like
 * a mid-word chop. Display-only: the full quote still travels in the anchor.
 */
export const QUOTE_DISPLAY_MAX = 160;
export function truncateQuoteForDisplay(quote: string): string {
  if (quote.length <= QUOTE_DISPLAY_MAX) return quote;
  const cut = quote.slice(0, QUOTE_DISPLAY_MAX);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > QUOTE_DISPLAY_MAX / 2 ? cut.slice(0, lastSpace) : cut).trimEnd() + "\u2026";
}

// ---------------------------------------------------------------------------
// Choices (#250 D1)
// ---------------------------------------------------------------------------

/** At most this many choices travel in `payload.options`. */
export const MAX_QUESTION_CHOICES = 8;
/** Longest a single choice label may be, after trimming. */
export const MAX_QUESTION_CHOICE_CHARS = 120;

/**
 * Parse the Choices textarea (one choice per line) into the `payload.options`
 * list, per spec D1: blanks dropped, each line trimmed, exact duplicates
 * collapsed first-occurrence-wins, order preserved.
 *
 * Validation is reported, never silently applied: more than
 * `MAX_QUESTION_CHOICES` surviving lines, or any line longer than
 * `MAX_QUESTION_CHOICE_CHARS`, returns an `error` string the composer shows
 * inline and blocks submit on. Truncating instead would send something the
 * author did not write.
 */
export function parseQuestionChoices(raw: string): { options: string[]; error?: string } {
  const options: string[] = [];
  const seen = new Set<string>();
  let tooLong = false;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed.length > MAX_QUESTION_CHOICE_CHARS) tooLong = true;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    options.push(trimmed);
  }
  if (tooLong) {
    return {
      options,
      error: `Each choice must be ${MAX_QUESTION_CHOICE_CHARS} characters or fewer.`,
    };
  }
  if (options.length > MAX_QUESTION_CHOICES) {
    return {
      options,
      error: `A question can offer at most ${MAX_QUESTION_CHOICES} choices — remove ${options.length - MAX_QUESTION_CHOICES}.`,
    };
  }
  return { options };
}

/** What the composer emits in question mode. */
export interface QuestionDraft {
  prompt: string;
  options: string[];
  assignedTo: PrincipalRef | null;
  mentions: PrincipalRef[];
  /** Phase 4: "Who decides". Absent means anyone who can (nothing is sent). */
  requires?: MarkerRequirement;
}

export function CommentComposer(props: {
  anchor: AnchorHint;
  quote: string;
  /** #250 D1: "comment" (default) or "question" — the Ask composer. */
  mode?: "comment" | "question";
  onSubmit: (text: string, mentions: PrincipalRef[]) => void;
  /** Required in question mode; ignored in comment mode. */
  onSubmitQuestion?: (draft: QuestionDraft) => void;
  onCancel: () => void;
  submitting: boolean;
  /** Participants for @-mention typeahead. Display/routing hints only. */
  participants: PrincipalRef[];
}): JSX.Element {
  const { quote, onSubmit, onSubmitQuestion, onCancel, submitting, participants } = props;
  const mode = props.mode ?? "comment";
  const isQuestion = mode === "question";
  const [text, setText] = useState("");
  const [choicesRaw, setChoicesRaw] = useState("");
  const [assignedTo, setAssignedTo] = useState<PrincipalRef | null>(null);
  const [requiresChoice, setRequiresChoice] = useState<RequiresChoice>("");
  // Issue #208 part C: normalize FIRST, truncate second — the reader should
  // see the words, not the source's `**`/`- `/`> ` scaffolding, and cutting a
  // raw quote then stripping it gives an inconsistent length and can leave a
  // dangling delimiter. The `anchor` this composer submits is untouched.
  const displayQuote = truncateQuoteForDisplay(anchorDisplayText(quote));

  const choices = isQuestion ? parseQuestionChoices(choicesRaw) : { options: [], error: undefined };
  const submitDisabled =
    text.trim() === "" || submitting || (isQuestion && choices.error !== undefined);

  function handleSubmit(e: React.FormEvent): void {
    e.preventDefault();
    if (submitDisabled) return;
    const mentions = extractMentionRefs(text, participants);
    if (isQuestion) {
      // "Only the addressee" is judged at send time: an assignee cleared after
      // it was picked sends no requirement rather than one nobody can meet.
      const requires = requiresToSend(requiresChoice, assignedTo !== null ? [assignedTo] : []);
      onSubmitQuestion?.({
        prompt: text,
        options: choices.options,
        assignedTo,
        mentions,
        ...(requires !== undefined ? { requires } : {}),
      });
      return;
    }
    onSubmit(text, mentions);
  }

  return (
    <form
      aria-label={isQuestion ? "Ask a question" : "Add comment"}
      onSubmit={handleSubmit}
      className="mt-3 rounded-xl border border-zinc-200 bg-zinc-50 p-4"
    >
      {isQuestion ? (
        <h3 className="mb-2 text-sm font-semibold text-zinc-800">Ask a question</h3>
      ) : null}

      {/* Selected quote — React text node, never HTML-interpolated */}
      <p className="mb-2 text-xs text-zinc-500">
        On: &ldquo;{displayQuote}&rdquo;
      </p>

      {/* Focus-on-mount preserved via MentionTextarea's autoFocus so keyboard
          users land directly in the compose surface after activating the
          "Comment on selection" button. */}
      <MentionTextarea
        ariaLabel={isQuestion ? "Question" : "Comment text"}
        value={text}
        onChange={setText}
        participants={participants}
        rows={3}
        autoFocus
        disabled={submitting}
        className="w-full resize-y rounded border border-zinc-200 bg-white p-2 text-sm text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      />

      {isQuestion ? (
        <div className="mt-2">
          <label
            htmlFor="dm-question-choices"
            className="mb-1 block text-xs font-medium text-zinc-600"
          >
            Choices (optional) — one per line
          </label>
          <textarea
            id="dm-question-choices"
            aria-label="Choices"
            value={choicesRaw}
            onChange={(e) => setChoicesRaw(e.target.value)}
            rows={3}
            disabled={submitting}
            className="w-full resize-y rounded border border-zinc-200 bg-white p-2 text-sm text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          />
          {choices.error !== undefined ? (
            <p role="alert" className="mt-1 text-xs text-red-700" data-dm-choices-error>
              {choices.error}
            </p>
          ) : null}
          <AssigneePicker
            participants={participants}
            value={assignedTo}
            onChange={setAssignedTo}
            disabled={submitting}
          />
          <div className="mt-2">
            <RequiresSelect
              value={requiresChoice}
              onChange={setRequiresChoice}
              addressees={assignedTo !== null ? [assignedTo] : []}
              disabled={submitting}
            />
          </div>
        </div>
      ) : null}

      <div className="mt-2 flex gap-2">
        <button
          type="submit"
          disabled={submitDisabled}
          aria-disabled={submitDisabled}
          className={
            RETRY_BUTTON_CLASSES +
            " mt-0" +
            (submitDisabled ? " disabled:opacity-50 cursor-not-allowed" : "")
          }
        >
          {submitting ? "Saving…" : isQuestion ? "Ask" : "Comment"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          disabled={submitting}
          className="mt-0 rounded-lg border border-zinc-300 bg-white px-4 py-2 text-sm font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
