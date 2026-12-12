// The capability a marker PATCH requires, rated by the TARGET marker's type.
// Lives in the engine so the OSS doc path can rate a patch without any
// database imports.

import type { Capability, MarkerType } from "@draftmesh/contracts";

/**
 * The capability a marker PATCH requires, derived from the TARGET marker's
 * type — not from the request body. The route can only classify by body shape
 * (`marker_comment` when no accept/reject action is present), which rates
 * every non-decide patch at `comment`; but `computePatchMarker` mutates
 * payload/status/assignedTo on ANY marker the id names. Without this second,
 * target-typed check a `comment` grantee could rewrite another author's
 * pending suggestion prose (applied verbatim on accept) or flip an approval
 * marker's recorded decision — both explicitly rated above `comment` in the
 * op table.
 *
 * A reply-only patch is commentary and stays at `comment` for every target
 * type. Any other mutation requires the tier that owns the target's meaning:
 * comment-family markers → `comment`, suggestions → `suggest` (proposed
 * prose), approvals → `edit` (recorded decisions), approval requests →
 * `comment` (an ask, rated like assigning a comment), unknown → `edit`
 * (fail-closed, same rule as the op table).
 *
 * TWO OF THESE RATINGS ARE NOW LARGELY MOOT, and knowing which matters when
 * you read a `comment` next to `approval_request` and wonder how much it
 * grants. The ENGINE (`computePatchMarker`) refuses on marker type before any
 * capability is spent:
 *
 *   - `approval` is PATCH-immutable outright — every patch is a 400, so its
 *     `edit` rating is now defence in depth over a door that no longer opens.
 *     A decision record changes only through POST /approvals.
 *   - `approval_request` accepts ONLY `{ status }` and `{ addReply }`; a
 *     `payload` or `assignedTo` patch is a 400 regardless of capability
 *     (the pin is server-stamped; reassignment is cancel + new request).
 *
 * So the `comment` rating on `approval_request` only ever gates the two
 * mutations that survive: cancelling/answering (status) and replying. That is
 * exactly the tier those deserve — and it is why the entry is spelled out
 * rather than left to the fail-closed default, which would lock a requestee
 * without edit rights out of cancelling the request addressed to them.
 *
 * Keep both entries anyway. This function is the route's own rating and must
 * stay correct on its own terms: a rating that leaned on an engine refusal
 * would silently become an escalation the day the engine relaxed one.
 *
 * `editReply` and `withdrawReply` (#1188) are REPLY-SHAPED: they reword or
 * remove one reply and touch nothing else on the marker, so they rate
 * `comment` like `addReply` and deliberately do not count as mutating beyond
 * a reply. The rating is not the whole rule for them: only the reply's own
 * author may use either, and that gate lives in the engine
 * (`computePatchMarker`), where it holds at every capability, `edit` included.
 */
export function requiredCapabilityForMarkerPatch(
  targetType: MarkerType,
  patch: {
    addReply?: unknown;
    status?: unknown;
    payload?: unknown;
    assignedTo?: unknown;
    editReply?: unknown;
    withdrawReply?: unknown;
  }
): Capability {
  const mutatesBeyondReply =
    patch.payload !== undefined || patch.status !== undefined || patch.assignedTo !== undefined;
  if (!mutatesBeyondReply) return "comment";
  switch (targetType) {
    case "comment":
    case "question":
    case "answer":
    case "approval_request":
      return "comment";
    case "suggestion":
      return "suggest";
    case "approval":
      return "edit";
    default:
      return "edit";
  }
}
