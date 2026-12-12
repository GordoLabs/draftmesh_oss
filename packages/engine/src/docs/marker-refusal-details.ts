/**
 * The fixed `detail` strings marker writes are refused with, which other
 * layers match on to say more (the MCP error envelope adds a sentence for
 * #1244's and #1245's).
 *
 * A module that imports nothing (#1011, #1352): `@draftmesh/mcp/errors`, which
 * every CLI verb evaluates, reads them from here rather than from
 * marker-ops.ts and its markdown parser. marker-ops.ts and
 * marker-preservation.ts re-export them.
 */

/** The refusal detail for an anchored marker whose quote is not in the document (#1245). */
export const ANCHOR_QUOTE_NOT_FOUND_DETAIL =
  "anchor.quote does not occur in the document's text, so nothing was written.";

/**
 * The refusal detail for a sign-off request addressed to an agent (#1170).
 *
 * @deprecated unused after Phase 4; packages/mcp still imports it until wave 2.
 */
export const AGENT_SIGNOFF_ADDRESSEE_DETAIL =
  "An agent cannot be asked to sign off: approving is a human act. Address the request to a person.";

/** The `detail` prefix of a `preserveMarkers` refusal (#1244). */
export const MARKER_PRESERVATION_CONFLICT = "marker_preservation_conflict";

/** Phase 4: `requires` on a marker type that does not take it. */
export const REQUIRES_WRONG_TYPE_DETAIL = "requires is only for questions and sign-off requests.";

/** Phase 4: a `requires` value that is neither "human" nor "addressee". */
export const REQUIRES_INVALID_DETAIL = "requires must be human or addressee.";

/** Phase 4: `requires: "addressee"` without one identified person as the addressee. */
export const REQUIRES_ADDRESSEE_DETAIL =
  "requires: addressee needs one person as the addressee (assignedTo with a principalId).";

/** Phase 4: `requires: "human"` on a request addressed to an agent. */
export const REQUIRES_HUMAN_AGENT_DETAIL = "A request that requires a person cannot be addressed to an agent.";
