// Phase 4 hand-off (p4-interfaces §6, §11): the web side of "a person must
// decide this".
//
//   - `HumanDecisionBadge`: a small pill on an OPEN question or sign-off
//     request that carries `requires`. It says who must decide; it decides
//     nothing (the server enforces, this only tells the reader).
//   - `RequiresSelect`: the "Who decides" control the Ask and Request sign-off
//     composers share, so the two cannot drift apart.
//
// `marker.requires` is document bytes. The parser already normalized it
// (`normalizeRequirement`, fail-closed), so a present value here is "human" or
// "addressee"; anything else is treated as "human" again, never as "none".

import type { JSX } from "react";
import type { Annotation, MarkerRequirement, PrincipalRef } from "@draftmesh/contracts";
import { normalizeRequirement } from "@draftmesh/contracts";
import { isNonHumanStampId } from "@draftmesh/engine/docs/author-stamp";

export const HUMAN_DECISION_TITLE = "An agent cannot make this decision.";

/** The badge's label, or null when the marker shows no badge. */
export function humanDecisionLabel(
  marker: Pick<Annotation, "type" | "status" | "requires" | "assignedTo">,
): string | null {
  if (marker.type !== "question" && marker.type !== "approval_request") return null;
  if (marker.status !== "open") return null;
  if (marker.requires === undefined) return null;
  const requires = normalizeRequirement(marker.requires);
  if (requires === undefined) return null;
  if (requires === "human") return "Human decision";
  const name = typeof marker.assignedTo?.name === "string" ? marker.assignedTo.name.replace(/\s+/g, " ").trim() : "";
  return name === "" ? "Decision by the addressee" : `Decision by ${name}`;
}

export function HumanDecisionBadge(props: {
  marker: Pick<Annotation, "id" | "type" | "status" | "requires" | "assignedTo">;
}): JSX.Element | null {
  const label = humanDecisionLabel(props.marker);
  if (label === null) return null;
  return (
    <span
      data-dm-human-decision={props.marker.id}
      title={HUMAN_DECISION_TITLE}
      className="inline-flex shrink-0 items-center rounded-full border border-violet-200 bg-violet-50 px-1.5 py-px text-[10.5px] font-medium leading-4 text-violet-700"
    >
      {label}
    </span>
  );
}

// ---------------------------------------------------------------------------
// "Who decides" — the composers' `requires` control
// ---------------------------------------------------------------------------

/** The select's value: "" sends nothing (`requires` omitted). */
export type RequiresChoice = "" | MarkerRequirement;

/** An addressee as the composers hold it. */
export type RequiresAddressee = Pick<PrincipalRef, "principalId" | "principalKind">;

/**
 * Does the engine read this addressee as an agent (`addresseeLooksLikeAgent`)?
 * An agent kind, or an id in a namespace no human holds (`agent-…`,
 * `apitoken-…`). A cloud agent's plain ULID without its kind is not
 * recognisable here, as it is not in the engine either.
 */
export function addresseeLooksLikeAgent(ref: RequiresAddressee): boolean {
  if (ref.principalKind === "agent") return true;
  const id = ref.principalId;
  return id !== undefined && id !== "" && isNonHumanStampId(id);
}

/**
 * Which choices the engine's shape check (`checkRequirementShape`) can accept
 * for these addressees:
 *   - "A person": no addressee is an agent ("A request that requires a person
 *     cannot be addressed to an agent.").
 *   - "Only the addressee": exactly one addressee, a person with a non-empty
 *     principalId (a name-only ref names nobody the server can hold to it).
 */
export function requiresChoicesFor(addressees: readonly PrincipalRef[]): { human: boolean; addressee: boolean } {
  const human = !addressees.some(addresseeLooksLikeAgent);
  const only = addressees.length === 1 ? addressees[0] : undefined;
  const addressee =
    human && only !== undefined && typeof only.principalId === "string" && only.principalId.trim() !== "";
  return { human, addressee };
}

/**
 * What a composer sends for `choice`, given the draft's addressees AT SEND
 * TIME. A choice the addressees no longer allow (the assignee was cleared, a
 * second one ticked, or an agent picked) sends nothing rather than a
 * requirement the server would refuse.
 */
export function requiresToSend(
  choice: RequiresChoice,
  addressees: readonly PrincipalRef[]
): MarkerRequirement | undefined {
  const ok = requiresChoicesFor(addressees);
  if (choice === "human") return ok.human ? "human" : undefined;
  if (choice === "addressee") return ok.addressee ? "addressee" : undefined;
  return undefined;
}

export function RequiresSelect(props: {
  value: RequiresChoice;
  onChange: (next: RequiresChoice) => void;
  /** The draft's addressees now; each option is offered only where the engine accepts it. */
  addressees: readonly PrincipalRef[];
  disabled?: boolean;
}): JSX.Element {
  const ok = requiresChoicesFor(props.addressees);
  // A choice that stopped being valid shows as the default, which is also
  // what will be sent (`requiresToSend`).
  const shown: RequiresChoice =
    (props.value === "addressee" && !ok.addressee) || (props.value === "human" && !ok.human) ? "" : props.value;
  return (
    <label className="flex items-center gap-2 text-xs text-zinc-500">
      <span>Who decides</span>
      <select
        aria-label="Who decides"
        data-dm-requires-select
        value={shown}
        disabled={props.disabled === true}
        onChange={(e) => props.onChange(e.target.value as RequiresChoice)}
        className="rounded border border-zinc-300 bg-white px-1.5 py-0.5 text-xs text-zinc-700"
      >
        <option value="">Anyone who can</option>
        <option value="human" disabled={!ok.human}>
          A person
        </option>
        <option value="addressee" disabled={!ok.addressee}>
          Only the addressee
        </option>
      </select>
    </label>
  );
}
