// The one definition of a version number (#740 D1, decision
// product/decisions/2026-11-01-text-version-ordinals.md): `vN` is a
// TEXT-VERSION ordinal. It counts the versions of a document whose
// marker-stripped text changed (`VersionHistoryItem.textChange`), so a
// version that only wrote annotations (a comment, a reply, a suggestion
// proposed or rejected, a sign-off ask or decision) carries the number of the
// text it sits on and reads "on vN".
//
// Every surface that prints a number goes through `textVersionOrdinal`: the
// host's `docVersionOrdinal` (history items' `versionOrdinal`, the guest band,
// receipts, sign-off emails, restore labels, the exported record, the CLI) and
// the web's `approvalVersionOrdinal` (the chip, Review vN…, History, the ask
// cards, the phone). Nothing else may count versions: two counting rules is
// how one signature came to show five numbers.
//
// It replaces the commit ordinal of plans/2026-08-14-signoff-surfacing.md T1.
// T1's rule survives: the number is presentation only, taken from the
// document's own history, and omitted rather than guessed. Only the unit
// changed, from commits to texts. Identity and staleness stay the pinned
// `contentHash` (D5); no API accepts an ordinal.

/**
 * The number of the version at `index` in a document's whole version list.
 *
 * @param textChanges newest-first, parallel to the document's version list:
 *   whether each version changed the text. Null or undefined when the list
 *   was never classified.
 * @param complete true only when the list is the document's WHOLE history;
 *   counting from the oldest needs all of it.
 * @param index the version's position in that list.
 * @returns the 1-based count of text changes at or before the version, or
 *   null when it cannot be honestly computed (I4): an incomplete list, a
 *   position outside it, an unclassified list, or any entry without a literal
 *   boolean flag (an older host, a failed read). A number is never mixed from
 *   flagged and unflagged entries.
 */
export function textVersionOrdinal(
  textChanges: readonly (boolean | undefined)[] | null | undefined,
  complete: boolean,
  index: number
): number | null {
  if (!complete || textChanges === null || textChanges === undefined) return null;
  if (!Number.isInteger(index) || index < 0 || index >= textChanges.length) return null;
  let count = 0;
  for (let i = textChanges.length - 1; i >= 0; i -= 1) {
    const flag = textChanges[i];
    if (typeof flag !== "boolean") return null;
    if (flag && i >= index) count += 1;
  }
  // The oldest version always changes the text (a root or a create, D3), so a
  // real list never counts zero here; if one does, there is no "v0".
  return count === 0 ? null : count;
}

/**
 * The words for one version, so every surface prints the same thing: "v3"
 * for a version that changed the text, "on v3" for one that only annotated it.
 */
export function versionNumberLabel(ordinal: number, textChange: boolean): string {
  return textChange ? `v${ordinal}` : `on v${ordinal}`;
}
