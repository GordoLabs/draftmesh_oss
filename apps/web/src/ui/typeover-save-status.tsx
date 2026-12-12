// Issue #451: the type-over save strip. A type-over suggestion (Suggest mode,
// select text and type over it) is POSTed by the suggest-flush pipeline
// (pm-suggest-flush.ts) with no composer in front of it, so before this there
// was nothing on screen saying whether it had been saved — and no way to add
// the note the popup SuggestionComposer offers. This strip shows the most
// recent type-over's state ("Saving…" / "Saved" / "Couldn't save · Retry")
// and, once it is saved, a Note field that PATCHes the note onto the marker
// the save created (the type-over has almost always autosaved by the time
// anyone starts writing a note, so the note cannot ride on the POST).
//
// The state is DERIVED from MarkerOpStore transitions (`nextTypeoverSaveState`,
// a pure reducer document-view.tsx feeds every scoped `markerOpState` it
// sees) rather than tracked by the flush controller: the store is the one
// place every path that can save a type-over converges — the controller's
// drain, and the failure/stale banners' own Retry, which bypasses the
// controller entirely. Other op kinds leave the strip untouched.
//
// Security: note text is a React text node / controlled textarea value only.

import type { JSX } from "react";
import { useEffect, useState } from "react";

import type { MarkerOp, MarkerOpState } from "../workspaces/marker-op-store";

type TypeoverPayload = Extract<MarkerOp, { kind: "addSuggestion" }>["payload"];

export type TypeoverNoteStatus = "idle" | "saving" | "saved" | "failed";

/**
 * #1466: a refusal outlives the save status. The flush that refuses one
 * region can POST another in the same pass (and a later flush can save a
 * different type-over), so the refused proposal's reason rides along on the
 * saving / saved / failed states as `refusal` rather than being overwritten
 * by them. It clears only when a flush refuses nothing (the refused text is
 * gone), the person dismisses it, or the document changes.
 */
type RefusalCarry = { refusal?: string };

export type TypeoverSaveState =
  | { status: "idle" }
  | ({ status: "saving" } & RefusalCarry)
  | ({
      status: "saved";
      /** The created marker's id — null only when the response carried none (a malformed-but-accepted echo), in which case no note can be attached. */
      markerId: string | null;
      payload: TypeoverPayload;
      note: string;
      noteStatus: TypeoverNoteStatus;
    } & RefusalCarry)
  | ({ status: "failed" } & RefusalCarry)
  /**
   * #1172 Unit 5: the flush refused the type-over — a table cell no
   * table-safe quote can anchor (the row repeats, or carries a marker). Its
   * marks stay in the editor and nothing was sent; `reason` says what to do
   * instead. Set by the flush controller's `onRefused`, not by the store.
   */
  | { status: "refused"; reason: string };

export const TYPEOVER_SAVE_IDLE: TypeoverSaveState = { status: "idle" };

/** The refusal reason the strip should still show, whatever the save status. */
export function typeoverRefusal(state: TypeoverSaveState): string | null {
  if (state.status === "refused") return state.reason;
  if (state.status === "idle") return null;
  return state.refusal ?? null;
}

/**
 * The flush controller's `onRefused` (and a refused row action): a reason
 * sets or replaces the refusal without discarding a save status beside it;
 * null (a flush that refused nothing) or a dismissal clears it. Returns
 * `prev` when nothing changes.
 */
export function withTypeoverRefusal(prev: TypeoverSaveState, reason: string | null): TypeoverSaveState {
  if (typeoverRefusal(prev) === reason) return prev;
  if (prev.status === "idle" || prev.status === "refused") {
    return reason === null ? TYPEOVER_SAVE_IDLE : { status: "refused", reason };
  }
  if (reason === null) {
    const { refusal: _dropped, ...rest } = prev;
    return rest as TypeoverSaveState;
  }
  return { ...prev, refusal: reason };
}

function carry(prev: TypeoverSaveState): RefusalCarry {
  const refusal = typeoverRefusal(prev);
  return refusal === null ? {} : { refusal };
}

/**
 * Pure transition: the strip's next state given the store's latest (doc-
 * scoped) op state. Only a type-over `addSuggestion` or a `suggestionNote`
 * aimed at the strip's own saved marker moves it; everything else (a
 * comment, a reply, an idle store) returns `prev` unchanged — identity
 * included, so a React state setter bails out.
 */
export function nextTypeoverSaveState(prev: TypeoverSaveState, op: MarkerOpState): TypeoverSaveState {
  if (op.status === "idle") return prev;
  if (op.op.kind === "addSuggestion" && op.op.origin === "typeover") {
    if (op.status === "posting") return prev.status === "saving" ? prev : { status: "saving", ...carry(prev) };
    if (op.status === "succeeded") {
      return {
        status: "saved",
        markerId: op.markerId ?? null,
        payload: op.op.payload,
        note: op.op.note ?? "",
        noteStatus: "idle",
        ...carry(prev),
      };
    }
    return prev.status === "failed" ? prev : { status: "failed", ...carry(prev) };
  }
  if (op.op.kind === "suggestionNote") {
    if (prev.status !== "saved" || prev.markerId !== op.op.markerId) return prev;
    if (op.status === "posting") return prev.noteStatus === "saving" ? prev : { ...prev, noteStatus: "saving" };
    if (op.status === "succeeded") {
      if (prev.noteStatus === "saved" && prev.note === op.op.note) return prev;
      return { ...prev, note: op.op.note, noteStatus: "saved" };
    }
    return prev.noteStatus === "failed" ? prev : { ...prev, noteStatus: "failed" };
  }
  return prev;
}

export function TypeoverSaveStatus(props: {
  state: TypeoverSaveState;
  /** Re-flush the still-pending type-over (and any retained queue). */
  onRetry: () => void;
  /** PATCH `note` onto the saved suggestion. */
  onSaveNote: (note: string) => void;
  /** True while another marker op is posting/adopting — the buttons wait. */
  busy: boolean;
  /** #1466: clear a refusal still shown beside a save. Omitted → no Dismiss. */
  onDismissRefusal?: () => void;
}): JSX.Element | null {
  const { state, onRetry, onSaveNote, busy, onDismissRefusal } = props;
  const refusal = typeoverRefusal(state);
  const [noteOpen, setNoteOpen] = useState(false);
  const [draft, setDraft] = useState("");

  const savedMarkerId = state.status === "saved" ? state.markerId : null;
  const noteStatus = state.status === "saved" ? state.noteStatus : "idle";
  // A new suggestion (a different marker) closes a note editor left open for
  // the previous one; a note that just saved closes it too.
  useEffect(() => {
    setNoteOpen(false);
  }, [savedMarkerId]);
  useEffect(() => {
    if (noteStatus === "saved") setNoteOpen(false);
  }, [noteStatus]);

  if (state.status === "idle") return null;

  const linkButton =
    "rounded px-1.5 py-0.5 text-xs font-medium text-zinc-700 underline underline-offset-2 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed disabled:opacity-50";

  const dismissButton =
    onDismissRefusal !== undefined ? (
      <>
        <span aria-hidden="true">·</span>
        <button type="button" onClick={onDismissRefusal} className={linkButton}>
          Dismiss
        </button>
      </>
    ) : null;

  return (
    <div data-dm-typeover-status={state.status} className="px-6 py-2 text-xs text-zinc-600">
      <p role="status" aria-live="polite" className="flex flex-wrap items-center gap-1">
        {state.status === "saving" ? <span>Saving suggestion…</span> : null}
        {state.status === "saved" ? (
          <>
            <span className="font-medium text-emerald-700">Suggestion saved</span>
            {state.noteStatus === "saved" ? <span>· Note saved</span> : null}
            {state.noteStatus === "saving" ? <span>· Saving note…</span> : null}
          </>
        ) : null}
        {state.status === "failed" ? (
          <>
            <span className="font-medium text-red-700">Couldn&apos;t save suggestion</span>
            <span aria-hidden="true">·</span>
            <button type="button" onClick={onRetry} disabled={busy} className={linkButton}>
              Retry
            </button>
          </>
        ) : null}
        {state.status === "refused" ? (
          <>
            <span className="font-medium text-red-700">Couldn&apos;t suggest this change</span>
            <span aria-hidden="true">·</span>
            <span data-dm-typeover-refused-reason>{state.reason}</span>
            {dismissButton}
          </>
        ) : null}
        {state.status === "saved" && state.markerId !== null && !noteOpen ? (
          <>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              onClick={() => {
                setDraft(state.note);
                setNoteOpen(true);
              }}
              className={linkButton}
            >
              {state.note.trim() === "" ? "Add note" : "Edit note"}
            </button>
          </>
        ) : null}
      </p>

      {state.status !== "refused" && refusal !== null ? (
        <p role="alert" data-dm-typeover-refusal className="mt-1 flex flex-wrap items-center gap-1">
          <span className="font-medium text-red-700">Couldn&apos;t suggest another change</span>
          <span aria-hidden="true">·</span>
          <span data-dm-typeover-refused-reason>{refusal}</span>
          {dismissButton}
        </p>
      ) : null}

      {state.status === "saved" && state.markerId !== null && noteOpen ? (
        <form
          aria-label="Suggestion note"
          className="mt-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (busy || state.noteStatus === "saving") return;
            onSaveNote(draft);
          }}
        >
          <textarea
            aria-label="Note (optional)"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={2}
            autoFocus
            disabled={state.noteStatus === "saving"}
            className="w-full resize-y rounded border border-zinc-200 bg-white p-2 text-sm text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          />
          {state.noteStatus === "failed" ? (
            <p role="alert" className="mt-1 text-xs text-red-700">
              Couldn&apos;t save the note. Try again.
            </p>
          ) : null}
          <div className="mt-1 flex gap-2">
            <button
              type="submit"
              disabled={busy || state.noteStatus === "saving"}
              className="rounded dm-btn-primary px-3 py-1 text-xs font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {state.noteStatus === "saving" ? "Saving…" : "Save note"}
            </button>
            <button
              type="button"
              onClick={() => setNoteOpen(false)}
              disabled={state.noteStatus === "saving"}
              className="rounded border border-zinc-300 bg-white px-3 py-1 text-xs font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
            >
              Cancel
            </button>
          </div>
        </form>
      ) : null}
    </div>
  );
}
