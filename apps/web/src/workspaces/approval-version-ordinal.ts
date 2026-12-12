// Version label derivation for the approval badge (issue #45 T1; #740 D1).
//
// The visible "v7" is a TEXT-VERSION ORDINAL: the number of versions of THIS
// DOCUMENT whose text changed, counted from the oldest up to the version in
// question (decision product/decisions/2026-11-01-text-version-ordinals.md,
// which replaces the count of every version in
// plans/2026-08-14-signoff-surfacing.md T1). A version that only wrote
// annotations (a comment, a reply, a sign-off ask or decision) carries the
// number of the text it sits on. It is NEVER derived from the opaque
// versionId (workspace-global, audit-only) and the versionId itself never
// reaches the DOM.
//
// ONE RULE: every function here counts through the engine's
// `textVersionOrdinal`, the same function the host's `docVersionOrdinal`
// calls, over the same per-document history the panel pages through. So the
// chip, Review vN…, the ask card, History, the phone, the guest band and a
// receipt cannot disagree about which version "v7" is. Never count
// `versions.length` or an index anywhere else.
//
// The pin it looks up is THE DOCUMENT'S OWN latest version at the time of the
// decision (issue #206) — the host resolves it per document before writing
// the marker.
//
// Consequences, by design:
//   - The host's own `versionOrdinal` on an item wins (issue #596): it is
//     counted over the WHOLE history by the same function, so it holds on a
//     partial page and on a list the Free tier's history window cut short.
//     Without it, the number is unknowable until the FULL history is loaded
//     (the list is newest-first; counting from the oldest needs the whole
//     list), so this returns null and the badge omits the number rather than
//     guessing. A windowed list is never complete (`historyIsComplete`).
//     DocumentView pages that history in on its own when a sign-off record is
//     present, but a budget-truncated or over-long history still lands here
//     as an omitted number.
//   - The host classifies; the web only counts (D2, I3). An item without a
//     literal `textChange` boolean makes every number from that list null:
//     omitted, never mixed.
//   - The ordinal is PRESENTATION ONLY and not stable under restore
//     (restoring appends a new version). The pinned contentHash remains the
//     identity of what was approved; staleness never uses the ordinal.

import { textVersionOrdinal } from "@draftmesh/engine/history/text-ordinal";

/** What numbering reads off a history item; a `VersionHistoryItem` satisfies it. */
export type OrdinalVersion = {
  versionId: string;
  textChange?: boolean | undefined;
  /**
   * The host's own number for this version (#740 D10), counted over the
   * document's WHOLE history by the same `textVersionOrdinal`. Preferred over
   * counting the loaded list: it holds on a partial page and on a list the
   * Free tier's history window cut short (issue #596), where counting from
   * the oldest loaded item would start at the window instead of v1.
   */
  versionOrdinal?: number | undefined;
};

function hostOrdinal(version: OrdinalVersion | undefined): number | null {
  const n = version?.versionOrdinal;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/**
 * The number of the version at `index` of a newest-first list, or null: the
 * host's number when the item carries one, else a count over the list, which
 * only a complete list can give.
 */
function ordinalAt(versions: readonly OrdinalVersion[], historyComplete: boolean, index: number): number | null {
  const host = hostOrdinal(versions[index]);
  if (host !== null) return host;
  return textVersionOrdinal(
    versions.map((v) => v.textChange),
    historyComplete,
    index
  );
}

/**
 * @param versions newest-first per-document history, as accumulated by the
 *   history store, each item carrying the host's `textChange` flag.
 * @param historyComplete true only when the whole history is loaded
 *   (`historyIsComplete`: the cursor exhausted and no history window) — a
 *   partial list cannot number from the oldest without the host's ordinal.
 * @param versionId the approval's pinned version, absent on older markers.
 * @returns the text-version number of that version (the count of text
 *   changes at or before it), or null when it cannot be honestly computed.
 */
export function approvalVersionOrdinal(
  versions: readonly OrdinalVersion[],
  historyComplete: boolean,
  versionId: string | undefined
): number | null {
  if (versionId === undefined || versionId === "") return null;
  return ordinalAt(
    versions,
    historyComplete,
    versions.findIndex((v) => v.versionId === versionId)
  );
}

/**
 * Ordinal of the version ON SCREEN — the kicker's "· v41" and the
 * "Review v41…" label (epic #406).
 *
 * The id a document READ reports is the workspace-global capture HEAD (see
 * the header comment above): it is in THIS document's history only while
 * this document was the last thing captured in the workspace. The moment a
 * sibling document changes, HEAD moves to a version this list never contains,
 * yet the bytes on screen are still this document's newest capture — so its
 * ordinal is the newest entry's. A direct hit wins; the fallback takes the
 * newest entry's host number, or counts it only when the history is complete
 * and non-empty, and otherwise answers null rather than guess.
 *
 * Approval PINS never come through here: the host resolves a pin per
 * document (#206), so `approvalVersionOrdinal` is exact for those.
 */
export function currentVersionOrdinal(
  versions: readonly OrdinalVersion[],
  historyComplete: boolean,
  versionId: string | null | undefined
): number | null {
  const direct = approvalVersionOrdinal(versions, historyComplete, versionId ?? undefined);
  if (direct !== null) return direct;
  return ordinalAt(versions, historyComplete, 0);
}

/** The per-item fields D13 reads; a full `VersionHistoryItem` satisfies it. */
export type NumberedVersion = OrdinalVersion & {
  principalId?: string;
  /** A recorded actor other than the committer (#765) — see `textEditedOrdinal`. */
  actor?: unknown;
  /** A delegated agent's person (#765) — see `textEditedOrdinal`. */
  onBehalfOf?: unknown;
};

/**
 * #740 D13: the number of the newest version at or before `versionId` (the
 * newest version when it is null) that changed the text and was committed by
 * one of `principalIds`, or null. Same completeness and flag rule as every
 * number here: without a complete, fully flagged list there is no notice,
 * never a guess. Display only — it changes no standing.
 *
 * Only a version whose committer IS the editor counts. A row carrying `actor`
 * (an assistant's or a bare disk edit pushed through someone's account) or
 * `onBehalfOf` (an agent committing for them) was not typed by the account
 * that committed it, and "you edited this text" about it would be false.
 *
 * The ids are compared exactly. Cloud stamps carry the WorkOS user id while a
 * commit carries the principal row id (AGENTS.md), so a caller passes every
 * form it knows the person by — the signed-in viewer's `principalIds` with
 * their aliases — and a form it does not know simply finds no match.
 */
export function textEditedOrdinal(
  versions: readonly NumberedVersion[],
  historyComplete: boolean,
  versionId: string | null | undefined,
  principalIds: ReadonlySet<string>
): number | null {
  if (principalIds.size === 0) return null;
  const from =
    versionId === null || versionId === undefined || versionId === ""
      ? 0
      : versions.findIndex((v) => v.versionId === versionId);
  if (from === -1) return null;
  for (let i = from; i < versions.length; i += 1) {
    const v = versions[i];
    // An unflagged version before the hit could be the person's own newer
    // text edit: no notice rather than an older number.
    if (typeof v?.textChange !== "boolean") return null;
    if (
      v?.textChange === true &&
      v.actor === undefined &&
      v.onBehalfOf === undefined &&
      v.principalId !== undefined &&
      principalIds.has(v.principalId)
    ) {
      // A hit in a partial list is still the newest such version; only its
      // number needs the host's ordinal or a complete list.
      return ordinalAt(versions, historyComplete, i);
    }
  }
  return null;
}
