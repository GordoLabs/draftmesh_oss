// "Same text as vK" (#740 D9): the clause that follows a decision's number
// when the version it pins holds the same marker-stripped text as an earlier
// version K. One rule for every surface that prints it — the record popover,
// History, the guest band, the CLI and the exported record — so two surfaces
// can never name different Ks for one decision.
//
// A version number is a text-version ordinal (#740 D1, `text-ordinal.ts`), so
// two decisions on one unchanged text already share a number and need no
// clause. What a number cannot show is a RETURN to an earlier wording
// (A→B→A): the text flags compare a version only with the one before it. So
// K comes from the pinned hashes alone:
//
//   Equal pinned `contentHash` strings among the document's standing
//   decisions: every decision whose number is above the lowest number sharing
//   its hash reads "same text as" that lowest one. The hashes are the host's
//   own stamps (I3); nothing here hashes text.
//
// It omits rather than guesses (I4): a decision with no number or no hash
// takes no part. (Before D1, under commit ordinals, a first source read K off
// the `textChange` flags; under text ordinals that K is always the pin's own
// number, so it is gone.)

/**
 * K for each decision from equal pinned hashes, in input order. A decision
 * with no ordinal or no hash takes no part and gets null; so does the lowest
 * ordinal of each hash group, and every decision whose hash nobody shares.
 */
export function sameTextOrdinalsByHash(
  decisions: readonly { ordinal: number | null; contentHash: string | null | undefined }[]
): (number | null)[] {
  const lowest = new Map<string, number>();
  for (const d of decisions) {
    if (d.ordinal === null || typeof d.contentHash !== "string" || d.contentHash === "") continue;
    const seen = lowest.get(d.contentHash);
    if (seen === undefined || d.ordinal < seen) lowest.set(d.contentHash, d.ordinal);
  }
  return decisions.map((d) => {
    if (d.ordinal === null || typeof d.contentHash !== "string" || d.contentHash === "") return null;
    const k = lowest.get(d.contentHash);
    return k !== undefined && k < d.ordinal ? k : null;
  });
}

/** The words, so every surface prints the same clause: "same text as v18". */
export function sameTextClause(k: number): string {
  return `same text as v${k}`;
}
