// "Needs deciding" — the comments panel's top block (issue #250, spec D5).
//
// Two lists, in this order:
//   1. the document's OPEN question markers, in document order, each rendered
//      as the ordinary AnnotationChip the list below renders — a question is
//      surfaced here, never MOVED here: it still appears at its numbered place
//      in the main list, because its place in the document is what an anchor
//      means;
//   2. "Found in the text (k)" — detected candidates (spec D3) that nobody has
//      tracked yet, each with Track as question and Dismiss.
//
// The block renders NOTHING when both lists are empty: an empty "Needs
// deciding" heading above a document that needs nothing decided is a lie in
// the reassuring direction's opposite.
//
// WHY `renderChip` RATHER THAN CHIP PROPS: a question chip needs a dozen
// props (participants, mention groups, reply/resolve/assign/answer/reopen
// handlers, busy, copy-link, flash, chip number) that are all already wired at
// the panel's one call site. Threading them through here would duplicate that
// wiring and guarantee the two lists drift. The caller hands us a render
// function instead, so a chip in this block is by construction the SAME chip
// as the one below it — including its number, which is its ordinal in the
// main list, not its index here.

import { useState, type ReactNode } from "react";
import type { Annotation } from "@draftmesh/contracts";
import type { QuestionCandidate } from "../workspaces/questions-store";
import { CANCEL_BUTTON_SM_CLASSES, CONFIRM_BUTTON_SM_CLASSES } from "./workspace-screens";

export interface NeedsDecidingProps {
  /** Open question markers, already filtered and in document order. */
  openQuestions: Annotation[];
  /** Undismissed detected candidates. Empty when the route is unavailable. */
  candidates: QuestionCandidate[];
  /** True when the document held more candidates than the detector's cap. */
  truncated?: boolean;
  renderChip: (marker: Annotation) => ReactNode;
  /** Absent ⇒ tracking is not offered (no comment capability, a dirty buffer,
   *  a marker op in flight). Never a disabled button: "this surface doesn't
   *  offer it" is not "temporarily unavailable". */
  onTrack?: (candidate: QuestionCandidate) => void;
  onDismiss: (candidate: QuestionCandidate) => void;
}

/** "1 open question" / "2 open questions" — the count copy the header badge
 *  and this heading share, so they can never disagree about the plural. */
export function openQuestionsLabel(count: number): string {
  return `${count} open question${count === 1 ? "" : "s"}`;
}

export function NeedsDeciding(props: NeedsDecidingProps): ReactNode {
  const { openQuestions, candidates, renderChip, onTrack, onDismiss } = props;

  // ONE TRACK PER CANDIDATE, per rendered list. Tracking is deliberately NOT
  // optimistic (`handleTrackQuestion`: the row moves on the canonical
  // read-back), and the questions store holds the PREVIOUS page on screen
  // through the refetch, so between "the write landed" and "the next questions
  // page arrives" the row is still rendered with a live button — and the
  // second click carries the ADVANCED base version, so it does not 412: it
  // writes a SECOND question marker on the same sentence. A row that visibly
  // does not disappear is exactly what invites that click.
  //
  // Remembering the click here rather than in the panel is not a shortcut: the
  // state being tracked is "I already asked for this one", which is this
  // list's own fact, and `annotatingDisabled` (which unmounts the button
  // entirely) is already false again by the time the window opens.
  //
  // Released when the candidate leaves the list — the success path, and the
  // only one that is unambiguous. A track that FAILS leaves its row disabled
  // until the next questions page, which is the conservative half: the failure
  // banner says what happened, and nothing is written twice.
  const [tracked, setTracked] = useState<ReadonlySet<string>>(() => new Set());
  const live = new Set(candidates.map((c) => c.id));
  const pending = new Set([...tracked].filter((id) => live.has(id)));
  if (pending.size !== tracked.size) setTracked(pending);

  if (openQuestions.length === 0 && candidates.length === 0) return null;

  return (
    <section
      data-dm-needs-deciding
      aria-label="Needs deciding"
      className="space-y-3 rounded-xl border border-blue-200 bg-blue-50/40 p-3"
    >
      <h3 className="dm-section-label flex items-baseline gap-1.5 text-blue-800">
        Needs deciding
        {openQuestions.length > 0 ? (
          <span className="normal-case tracking-normal text-blue-700 tabular-nums">
            {openQuestionsLabel(openQuestions.length)}
          </span>
        ) : null}
      </h3>

      {openQuestions.length > 0 ? (
        /* `renderChip` returns an AnnotationChip, which IS the <li> — never
           wrap it in another one. It carries its own `key`. */
        <ul role="list" aria-label="Open questions" className="space-y-3">
          {openQuestions.map((m) => renderChip(m))}
        </ul>
      ) : null}

      {candidates.length > 0 ? (
        <div data-dm-question-candidates className="space-y-2">
          <p className="dm-section-label">
            Found in the text ({candidates.length})
          </p>
          <ul role="list" aria-label="Found in the text" className="space-y-2">
            {candidates.map((c) => (
              <li
                key={c.id}
                data-dm-question-candidate={c.id}
                className="rounded-lg border border-zinc-200 bg-white p-2.5"
              >
                <p className="text-sm text-zinc-800">{c.text}</p>
                {c.heading !== undefined ? (
                  <p className="mt-0.5 truncate text-[11px] text-zinc-500">{c.heading.text}</p>
                ) : null}
                <div className="mt-2 flex items-center gap-2">
                  {onTrack !== undefined ? (
                    /* DISABLED, not hidden, once clicked: hiding the row makes
                       the list jump and re-creates the "did that work?"
                       ambiguity that the second click is an answer to. */
                    <button
                      type="button"
                      className={`${CONFIRM_BUTTON_SM_CLASSES} disabled:cursor-not-allowed disabled:opacity-60`}
                      disabled={pending.has(c.id)}
                      data-dm-tracking={pending.has(c.id) ? "" : undefined}
                      onClick={() => {
                        if (pending.has(c.id)) return;
                        setTracked(new Set([...pending, c.id]));
                        onTrack(c);
                      }}
                    >
                      {pending.has(c.id) ? "Tracking…" : "Track as question"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={CANCEL_BUTTON_SM_CLASSES}
                    onClick={() => onDismiss(c)}
                  >
                    Dismiss
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {/* Said plainly rather than silently truncating: the reader needs to
              know the list is not the whole document. */}
          {props.truncated === true ? (
            <p className="text-[11px] text-zinc-500 italic">
              This document has more possible questions than are listed here.
            </p>
          ) : null}
          <p className="text-[11px] text-zinc-500 italic">
            Dismissing hides a suggestion in this browser only.
          </p>
        </div>
      ) : null}
    </section>
  );
}
