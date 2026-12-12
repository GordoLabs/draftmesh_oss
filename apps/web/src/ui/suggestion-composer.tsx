// SuggestionComposer: inline form for authoring a Suggest edit on a selected
// span (P1-2). Modeled directly on CommentComposer — same panel, same
// Tailwind vocabulary — but the primary field is the SUGGESTED TEXT itself
// (pre-filled with the original quote) rather than a comment body; a
// secondary optional note field carries an @mention-capable annotation.
//
// a11y: labelled form, focused textarea on mount, disabled submit when the
// edited text is unchanged from the original quote (inferSuggestionOp
// returns null in that case).
// Security: quote/text are React text nodes only — never dangerouslySetInnerHTML.
// Git vocabulary never user-facing. Error copy always from the daemon envelope.

import type { JSX } from "react";
import { useId, useState } from "react";
import type { PrincipalRef } from "@draftmesh/contracts";
import { RETRY_BUTTON_CLASSES } from "./workspace-screens";
import { MentionTextarea } from "./mention-textarea";
import { extractMentionRefs } from "../workspaces/mentions";
import { inferCodeSuggestionOp, inferSuggestionOp } from "../editor/suggestion-op";
import { TABLE_CELL_ONE_LINE, type CellSuggestionOutcome } from "../editor/pm/pm-island-anchor";
import type { RowSuggestionOutcome } from "../editor/pm/pm-table-row-suggest";

/** The payload a suggestion composer submits. */
export type SuggestionComposerPayload =
  | { op: "replace"; replacement: string }
  | { op: "delete" }
  | { op: "insert"; replacement: string };

/**
 * #1172 Unit 6 (spec D9): a row inserted below, or a row removed, as a
 * suggestion. `header` names the columns; `cells` is the starting row (empty
 * for an insert, the row's cells for a delete). An insert builds its payload
 * through `toPayload`; a delete always submits `{op:"delete"}`.
 */
export interface TableRowComposerTarget {
  kind: "insert" | "delete";
  header: string[];
  cells: string[];
  toPayload?: (cells: string[]) => RowSuggestionOutcome;
}

/** Each column's input label: its header text, or "Column N" when that is blank or repeats. */
function columnLabels(header: string[]): string[] {
  return header.map((h, i) => {
    const text = h.trim();
    const repeats = header.some((other, j) => j !== i && other.trim() === text);
    return text === "" || repeats ? `Column ${i + 1}` : text;
  });
}

export function SuggestionComposer(props: {
  /** The selected original text — pre-fills the editable suggested-text field. */
  quote: string;
  onSubmit: (
    payload: SuggestionComposerPayload,
    note: string,
    mentions: PrincipalRef[]
  ) => void;
  onCancel: () => void;
  submitting: boolean;
  /** Participants for @-mention typeahead. Display/routing hints only. */
  participants: PrincipalRef[];
  /**
   * #1172 Unit 2: a suggestion on one table cell. The field starts from the
   * cell's text rather than the quote (which may be the whole row, pipes and
   * all), refuses a line break, and `toPayload` writes the typed text back.
   */
  tableCell?: { text: string; toPayload: (typed: string) => CellSuggestionOutcome };
  /** #1172 Unit 6: a row insert or delete. Takes precedence over `tableCell`. */
  tableRow?: TableRowComposerTarget;
  /** #1458: given for a selection in code: why the composed payload can't be suggested as typed (code holding `-->`), or null. Its presence also makes whitespace-only text a replace, not a delete. */
  refusalFor?: (payload: SuggestionComposerPayload) => string | null;
}): JSX.Element {
  const { tableRow } = props;
  if (tableRow !== undefined) return <TableRowComposer {...props} tableRow={tableRow} />;
  return <TextSuggestionComposer {...props} />;
}

type ComposerProps = Parameters<typeof SuggestionComposer>[0];

function TextSuggestionComposer(props: ComposerProps): JSX.Element {
  const { quote, onSubmit, onCancel, submitting, participants, tableCell } = props;
  const [text, setText] = useState(tableCell?.text ?? quote);
  const [note, setNote] = useState("");
  const oneLineId = useId();

  const multiLineCell = tableCell !== undefined && /[\r\n]/.test(text);
  // #1458: in code (`refusalFor` is given only there) whitespace is content.
  const outcome =
    tableCell !== undefined
      ? tableCell.toPayload(text)
      : props.refusalFor !== undefined
        ? inferCodeSuggestionOp(quote, text)
        : inferSuggestionOp(quote, text);
  // #1172 Unit 5: typed text the cell's row cannot carry as written (it
  // would split the row or end the table) is refused with its reason.
  const composed = outcome !== null && "refused" in outcome ? null : outcome;
  const cellRefusal =
    outcome !== null && "refused" in outcome
      ? outcome.refused
      : composed !== null && props.refusalFor !== undefined
        ? props.refusalFor(composed)
        : null;
  const inferred = cellRefusal !== null ? null : composed;
  const submitDisabled = inferred === null || submitting;

  function handleSubmit(e: React.FormEvent): void {
    e.preventDefault();
    if (inferred === null || submitting) return;
    onSubmit(inferred, note, extractMentionRefs(note, participants));
  }

  return (
    <form
      aria-label="Add suggestion"
      onSubmit={handleSubmit}
      className="mt-3 rounded-xl border border-zinc-200 bg-zinc-50 p-4"
    >
      {/* Editable suggested text — pre-filled with the selected quote, plain
          (non-mention) textarea since this is replacement source text, not
          prose commentary. Controlled + focused on mount. */}
      <textarea
        aria-label={tableCell !== undefined ? "Suggested text for this cell" : "Suggested text"}
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={tableCell !== undefined ? 1 : 3}
        autoFocus
        disabled={submitting}
        {...(multiLineCell || cellRefusal !== null ? { "aria-invalid": true, "aria-describedby": oneLineId } : {})}
        className="w-full resize-y rounded border border-zinc-200 bg-white p-2 text-sm text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      />
      {multiLineCell || cellRefusal !== null ? (
        <p id={oneLineId} role="alert" className="mt-1 text-xs text-red-700">
          {multiLineCell ? TABLE_CELL_ONE_LINE : cellRefusal}
        </p>
      ) : null}

      {/* Optional note — @mention-capable, mirrors CommentComposer's textarea. */}
      <MentionTextarea
        ariaLabel="Note (optional)"
        value={note}
        onChange={setNote}
        participants={participants}
        rows={2}
        disabled={submitting}
        className="mt-2 w-full resize-y rounded border border-zinc-200 bg-white p-2 text-sm text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      />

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
          {submitting
            ? "Saving…"
            : inferred?.op === "delete"
              ? "Suggest deletion"
              : "Suggest replacement"}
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

/** #1172 Unit 6: the row composer, one single-line input per column. */
function TableRowComposer(props: ComposerProps & { tableRow: TableRowComposerTarget }): JSX.Element {
  const { onSubmit, onCancel, submitting, participants, tableRow } = props;
  const isInsert = tableRow.kind === "insert";
  const [cells, setCells] = useState<string[]>(() => tableRow.header.map((_h, i) => tableRow.cells[i] ?? ""));
  const [note, setNote] = useState("");
  const alertId = useId();
  const labels = columnLabels(tableRow.header);

  const outcome: RowSuggestionOutcome | { op: "delete" } = isInsert
    ? (tableRow.toPayload?.(cells) ?? null)
    : { op: "delete" };
  const refusal = outcome !== null && "refused" in outcome ? outcome.refused : null;
  const payload = outcome !== null && "refused" in outcome ? null : outcome;
  const submitDisabled = payload === null || submitting;

  function handleSubmit(e: React.FormEvent): void {
    e.preventDefault();
    if (payload === null || submitting) return;
    onSubmit(payload, note, extractMentionRefs(note, participants));
  }

  return (
    <form
      aria-label={isInsert ? "Suggest a new row" : "Suggest removing a row"}
      onSubmit={handleSubmit}
      className="mt-3 rounded-xl border border-zinc-200 bg-zinc-50 p-4"
    >
      {isInsert ? null : <p className="mb-2 text-sm font-medium text-zinc-700">Remove this row</p>}
      <div className="flex flex-wrap gap-2">
        {tableRow.header.map((_h, i) => (
          <label key={i} className="flex min-w-[8rem] flex-1 flex-col text-xs text-zinc-600">
            <span aria-hidden="true">{labels[i]}</span>
            <input
              type="text"
              aria-label={isInsert ? `${labels[i]} (new row)` : `${labels[i]} (row to remove)`}
              value={cells[i] ?? ""}
              onChange={(e) => {
                const value = e.target.value;
                setCells((prev) => prev.map((c, j) => (j === i ? value : c)));
              }}
              readOnly={!isInsert}
              disabled={submitting}
              autoFocus={isInsert && i === 0}
              {...(refusal !== null ? { "aria-invalid": true, "aria-describedby": alertId } : {})}
              className={
                "mt-1 w-full rounded border border-zinc-200 p-2 text-sm text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 " +
                (isInsert ? "bg-white" : "bg-zinc-100 line-through")
              }
            />
          </label>
        ))}
      </div>
      {refusal !== null ? (
        <p id={alertId} role="alert" className="mt-1 text-xs text-red-700">
          {refusal}
        </p>
      ) : null}

      <MentionTextarea
        ariaLabel="Note (optional)"
        value={note}
        onChange={setNote}
        participants={participants}
        rows={2}
        disabled={submitting}
        className="mt-2 w-full resize-y rounded border border-zinc-200 bg-white p-2 text-sm text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      />

      <div className="mt-2 flex gap-2">
        <button
          type="submit"
          disabled={submitDisabled}
          aria-disabled={submitDisabled}
          className={RETRY_BUTTON_CLASSES + " mt-0" + (submitDisabled ? " disabled:opacity-50 cursor-not-allowed" : "")}
        >
          {submitting ? "Saving…" : isInsert ? "Suggest new row" : "Suggest removing this row"}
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
