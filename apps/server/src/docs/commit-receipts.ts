// ---------------------------------------------------------------------------
// The receipts a BackendDocStore commit carries to its `onCommit` observer:
// the markers and suggestion decisions the committing transform itself
// produced. Constructed ONLY at the mint / decide call sites, from the
// transform's own answer, and threaded through the locked save as explicit
// arguments that default to empty — so a plain save that happens to contain
// (or remove) a well-formed marker provably carries none.
// ---------------------------------------------------------------------------

import type { PrincipalKind } from "@draftmesh/contracts";

/**
 * A marker the committing transform minted. Matched on the triple: a receipt
 * for one path never stands for a marker id on another path in the same
 * commit, and a receipt for a comment never stands for an `approval` with the
 * same id.
 */
export interface MintedMarker {
  path: string;
  markerId: string;
  /** The marker type the transform wrote — `"approval"`, `"approval_request"`, `"comment"`, … */
  type: string;
}

/**
 * A suggestion the committing transform decided. `author*` is the marker's
 * OWN stamp at the moment it was decided — a claim the marker made, not a
 * verified identity.
 */
export interface DecidedSuggestion {
  path: string;
  markerId: string;
  decision: "accepted" | "rejected";
  authorPrincipalId: string | null;
  authorPrincipalKind: PrincipalKind | null;
}
