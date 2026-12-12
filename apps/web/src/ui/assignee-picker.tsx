import { mentionableAvailability } from "../workspaces/mentionables";
// AssigneePicker: pick ONE principal from the participants/mentionables roster.
//
// #250 D7: the Ask composer assigns a question at CREATION time, where there
// is no marker id yet — so it holds the chosen `PrincipalRef` as local form
// state and sends it in the POST body. `AnnotationChip`'s own Assign control
// looks similar but is a different interaction: it PATCHes an existing marker
// by id, with an Unassign arm that writes `null`. Same roster, same agent
// badge, same arm→pick→cancel shape; deliberately not the same component,
// because "choose a value for a form" and "mutate a marker" have different
// failure modes and different disabled semantics.
//
// a11y: each option's accessible name is the principal's DISPLAY NAME only —
// the agent badge is a visual + SR hint beside it, never part of the control's
// name (the same rule annotation-chip.tsx records for AGENT-008 AC1).

import type { JSX } from "react";
import { useState } from "react";
import type { PrincipalRef } from "@draftmesh/contracts";
import { AuthorKindBadge } from "./author-label";

export function AssigneePicker(props: {
  /** Roster — the same `participants` list the mention typeahead is fed. */
  participants: PrincipalRef[];
  /** Currently chosen assignee, or null for "nobody". */
  value: PrincipalRef | null;
  onChange: (next: PrincipalRef | null) => void;
  disabled?: boolean;
  /** Accessible name of the arm button / fieldset. */
  label?: string;
  /**
   * Phase 4: offer the Clear arm (a `null` pick). Default true. False where
   * the server refuses an unassign — an `addressee`-required request must
   * keep one person as its addressee.
   */
  allowClear?: boolean;
}): JSX.Element {
  const { participants, value, onChange } = props;
  const disabled = props.disabled === true;
  const label = props.label ?? "Assign to";
  const [armed, setArmed] = useState(false);

  if (participants.length === 0 && value === null) {
    // Nothing to pick from (a solo workspace with no agents): render nothing
    // rather than an arm button that opens an empty list.
    return <></>;
  }

  return (
    <div className="mt-2" data-dm-assignee-picker>
      {armed && !disabled ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label={label}>
          {participants.map((p) => (
            <button
              key={p.principalId ?? p.name}
              type="button"
              aria-label={p.name}
              disabled={!mentionableAvailability(p).assignable}
              onClick={() => {
                if (!mentionableAvailability(p).assignable) return;
                onChange(p);
                setArmed(false);
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
            >
              {p.name}
              {mentionableAvailability(p).suspended ? <span className="text-amber-800">Suspended</span> : null}
              {p.principalKind === "agent" ? <AuthorKindBadge principalKind="agent" /> : null}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setArmed(false)}
            className="rounded text-xs font-medium text-zinc-500 hover:text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
          >
            Cancel
          </button>
        </div>
      ) : value !== null ? (
        <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-600">
          <span>
            {label}:{" "}
            <span className="font-medium text-zinc-800">{value.name}</span>
          </span>
          {value.principalKind === "agent" ? <AuthorKindBadge principalKind="agent" /> : null}
          <button
            type="button"
            disabled={disabled}
            onClick={() => setArmed(true)}
            className="rounded font-medium text-zinc-600 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
          >
            Change
          </button>
          {props.allowClear === false ? null : (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChange(null)}
            className="rounded font-medium text-red-700 hover:text-red-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-400"
          >
            Clear
          </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          disabled={disabled}
          aria-label={label}
          onClick={() => setArmed(true)}
          className="rounded text-xs font-medium text-zinc-600 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2"
        >
          {label}
        </button>
      )}
    </div>
  );
}
