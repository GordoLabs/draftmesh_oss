// Shaping a raw version history into the rows the inspector's History tab
// draws (epic #406, Phase 2).
//
// The daemon's history is one row per capture, and on a synced workspace that
// is mostly not news: every pull writes a `DraftMesh Sync` version, so an
// active document's history reads as a wall of "DraftMesh Sync pulled remote
// changes" with the two rows a person actually cares about — who edited, who
// signed off — buried between them. The board collapses runs of sync versions
// and bounded sessions of ordinary human prose edits, leaving explicit acts
// as their own rows.
//
// Pure derivation, deliberately: no fetching, no React, no formatting of
// times. The tab owns presentation; this owns the rule about what a row IS, so
// the desktop inspector and anything later (the phone's history sheet) group
// identically rather than each inventing a threshold.
//
// `index` / `firstIndex` are positions in the INPUT array, which the daemon
// returns newest-first. They are carried through because a history row's other
// job is addressing: the version ordinal, the "current version" test, and the
// diff-against-previous all key off position, and recomputing it from a
// grouped list is exactly the off-by-one that would misattribute a diff.

import type { VersionHistoryItem, VersionHistoryPurged } from "@draftmesh/engine/history/version-history";
import { decisionByline } from "@draftmesh/contracts";
import { historyProvenance } from "../ui/provenance";

export type HistoryRow =
  | { kind: "version"; item: VersionHistoryItem; index: number }
  | { kind: "sync-group"; items: VersionHistoryItem[]; firstIndex: number }
  | { kind: "edit-group"; items: VersionHistoryItem[]; firstIndex: number };

/**
 * The git author DraftMesh itself commits a sync apply under.
 *
 * BOTH halves are required. `attribution === "system"` alone also matches the
 * daemon's internal repairs, which are not sync and must stay visible as their
 * own rows; the name alone would let a person who happened to be called
 * "DraftMesh Sync" on a self-asserted local principal disappear into a
 * collapsed group. Belt and braces, on a display-only classification.
 */
const SYNC_PRINCIPAL = "DraftMesh Sync";

export function isSyncItem(item: VersionHistoryItem): boolean {
  return item.attribution === "system" && item.principal === SYNC_PRINCIPAL;
}

/** A run shorter than this is not worth a group — see `groupHistoryRows`. */
const MIN_GROUP = 2;
const EDIT_GROUP_MAX_SPAN_MS = 5 * 60 * 1000;

type GroupableEdit = VersionHistoryItem & {
  plainEdit: true;
  createdAt: string;
  principalId: string;
  attribution: NonNullable<VersionHistoryItem["attribution"]>;
};

function groupableEdit(item: VersionHistoryItem): GroupableEdit | null {
  if (
    item.plainEdit !== true ||
    item.principalId === undefined ||
    item.principalId.trim() === "" ||
    item.principal.trim() === "" ||
    item.attribution === undefined ||
    item.createdAt === undefined ||
    // A row naming a recorded actor or a delegation (issue #765) is never
    // folded into "<name> made N edits": the group names only the committer.
    hasProvenanceExtras(item)
  ) return null;
  const timestamp = Date.parse(item.createdAt);
  if (!Number.isFinite(timestamp)) return null;
  return item as GroupableEdit;
}

function hasProvenanceExtras(item: VersionHistoryItem): boolean {
  const extra = item as { actor?: unknown; onBehalfOf?: unknown };
  return extra.actor !== undefined || extra.onBehalfOf !== undefined;
}

/**
 * Who the row names (issue #765, spec §4.4): the recorded actor when a
 * marker stamp names one, the committer otherwise, plus "on behalf of
 * <person>" only where the host read delegation evidence. Assurance and
 * "via" are the kicker's job, not the sentence's.
 */
export function historySubjectText(item: VersionHistoryItem): string {
  const p = historyProvenance(item, false);
  return p.onBehalfOf !== undefined ? `${p.subject} on behalf of ${p.onBehalfOf.name}` : p.subject;
}

function sameEditActor(a: GroupableEdit, b: GroupableEdit): boolean {
  return (
    a.principalId === b.principalId &&
    a.principal === b.principal &&
    a.attribution === b.attribution
  );
}

/**
 * Collapse consecutive sync versions into one row each.
 *
 * A LONE sync version stays an ordinary version row. Collapsing it would
 * replace one honest row with one row that says the same thing less directly,
 * and "1 sync update" is a worse sentence than the row it replaced. The
 * threshold is therefore 2, not 1.
 *
 * Only CONSECUTIVE runs group: a person's edit between two syncs splits them,
 * because the thing a reader is scanning for is where their own work sits in
 * the sequence, and merging across it would move their edit's neighbours.
 */
export function groupHistoryRows(items: readonly VersionHistoryItem[]): HistoryRow[] {
  const rows: HistoryRow[] = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (item === undefined) {
      i += 1;
      continue;
    }
    const edit = groupableEdit(item);
    if (edit !== null) {
      const newestTime = Date.parse(edit.createdAt);
      let previousTime = newestTime;
      let end = i + 1;
      const run: VersionHistoryItem[] = [item];
      while (end < items.length) {
        const candidate = items[end];
        if (candidate === undefined) break;
        const next = groupableEdit(candidate);
        if (next === null || !sameEditActor(edit, next)) break;
        const nextTime = Date.parse(next.createdAt);
        // History is newest-first. A later timestamp while walking toward the
        // past is a clock reversal and ends the session.
        if (nextTime > previousTime || newestTime - nextTime > EDIT_GROUP_MAX_SPAN_MS) break;
        run.push(candidate);
        previousTime = nextTime;
        end += 1;
      }
      if (run.length >= MIN_GROUP) {
        rows.push({ kind: "edit-group", items: run, firstIndex: i });
        i = end;
        continue;
      }
    }
    if (!isSyncItem(item)) {
      rows.push({ kind: "version", item, index: i });
      i += 1;
      continue;
    }
    let end = i;
    const run: VersionHistoryItem[] = [];
    while (end < items.length) {
      const candidate = items[end];
      if (candidate === undefined || !isSyncItem(candidate)) break;
      run.push(candidate);
      end += 1;
    }
    if (run.length >= MIN_GROUP) rows.push({ kind: "sync-group", items: run, firstIndex: i });
    else rows.push({ kind: "version", item, index: i });
    i = end;
  }
  return rows;
}

/**
 * Does this history carry a sign-off decision at all?
 *
 * Drives whether the History tab shows its decisions affordance: on a document
 * nobody has ever signed off, a "decisions" filter that can only ever be empty
 * is a control that teaches the user the feature does not work (ADR-007's
 * absence-not-disablement rule, applied to a filter).
 *
 * `kind` is absent on older daemons, so this degrades to `false` — an honest
 * "we don't know of one", never a fabricated decision.
 */
export function historyHasDecision(items: readonly VersionHistoryItem[]): boolean {
  return items.some((item) => item.kind === "approval");
}

/**
 * The History tab's filter positions (#740 D6): **All · Text changes ·
 * Annotations · Decisions**. A view over the loaded rows; it never renumbers,
 * because every ordinal is counted from the full list.
 */
export type HistoryFilter = "all" | "text" | "annotations" | "decisions";

/**
 * Whether a row changed the document's text or only annotated it, or null
 * when the host did not say (#740 D6, from D2's `textChange`):
 *   - a version row by its own flag;
 *   - an edit group is text — every member is a `plainEdit`, which is a prose
 *     edit by definition;
 *   - a sync group is text if any member is, annotations if every member is
 *     not, and unknown if any member is unflagged and none is text.
 */
export function historyRowTextKind(row: HistoryRow): "text" | "annotations" | null {
  if (row.kind === "edit-group") return "text";
  const items = row.kind === "version" ? [row.item] : row.items;
  if (items.some((item) => item.textChange === true)) return "text";
  return items.every((item) => item.textChange === false) ? "annotations" : null;
}

/**
 * Do **Text changes** and **Annotations** belong in the filter? Only when
 * every loaded item carries the flag and both kinds are present (ADR-007
 * absence, as `historyHasDecision`): a list from an older host cannot be
 * split honestly, and a split that can only ever show everything or nothing
 * teaches the reader the control is broken.
 */
export function historyHasTextSplit(items: readonly VersionHistoryItem[]): boolean {
  if (items.some((item) => typeof item.textChange !== "boolean")) return false;
  return items.some((item) => item.textChange === true) && items.some((item) => item.textChange === false);
}

/** The rows `filter` keeps. Decisions keeps only the decision rows themselves. */
export function filterHistoryRows(rows: readonly HistoryRow[], filter: HistoryFilter): HistoryRow[] {
  if (filter === "all") return [...rows];
  if (filter === "decisions") return rows.filter((r) => r.kind === "version" && r.item.kind === "approval");
  return rows.filter((r) => historyRowTextKind(r) === (filter === "text" ? "text" : "annotations"));
}

/**
 * The verbs the engine's own change labels start with
 * (`engine/src/history/labels.ts` — "Edited plan.md", "Added plan.md",
 * "Deleted plan.md", "Updated 3 files", "Saved version"; and, since issue
 * #432, the marker acts `engine/src/history/marker-change-label.ts` names —
 * "Commented on plan.md", "Requested sign-off on plan.md", "Accepted a
 * suggestion from … on plan.md", "Restored plan.md from v3"), plus the ones a
 * later label may reasonably use.
 *
 * `historyActorLine` used to paste a name in front of that string unchanged
 * and got "Dana edited Edited plan.md" — the verb twice, once in each voice.
 * A label that already leads with a verb only needs its case adjusted; one
 * that does not keeps the old sentence, so an older daemon's free-text label
 * ("3 lines changed") reads as "Dana edited 3 lines changed" rather than
 * being mangled into a sentence with no verb at all.
 */
const LEADING_VERBS: ReadonlySet<string> = new Set([
  "Accepted",
  "Added",
  "Answered",
  "Asked",
  "Commented",
  "Created",
  "Deleted",
  "Edited",
  "Moved",
  "Removed",
  "Renamed",
  "Reopened",
  "Rejected",
  "Replied",
  "Requested",
  "Resolved",
  "Restored",
  "Saved",
  "Signed",
  "Suggested",
  "Updated",
  // marker-change-label.ts's reply withdrawal (#1188); missing, History read
  // "Dana edited Withdrew a reply on a comment on plan.md" (#1246).
  "Withdrew",
]);

/**
 * `whatChanged` re-voiced as something a person did, or null when it does not
 * start with a verb this knows.
 *
 * Only the FIRST WORD's case changes — the rest is the label verbatim, because
 * it carries a path whose capitalisation is the file's own.
 */
function actorVoiced(whatChanged: string): string | null {
  if (typeof whatChanged !== "string") return null;
  const cut = whatChanged.indexOf(" ");
  const head = cut === -1 ? whatChanged : whatChanged.slice(0, cut);
  if (!LEADING_VERBS.has(head)) return null;
  return head.toLowerCase() + whatChanged.slice(head.length);
}

/**
 * Issue #1648 (spec §7 "History rows"): the row a delete wrote says what
 * happened to THE DOCUMENT — "deleted this document". Only the host's
 * classified row (`kind: "deleted"`) is relabelled, and a host sends that
 * kind only with document delete switched on, to a caller allowed to read
 * deleted files. Null for every other row.
 *
 * A restore of a deleted document is NOT relabelled: on the wire its row is
 * the engine's "Restored plan.md from v7", identical to an ordinary "restore
 * this version" row (both are `rollback` commits with the same message), so
 * no client rule can tell them apart, and the existing label must not change
 * for a host without document delete.
 */
export function documentLifeLabel(item: Pick<VersionHistoryItem, "kind">): string | null {
  return item.kind === "deleted" ? "deleted this document" : null;
}

/**
 * The row's one sentence: who did what.
 *
 * Deliberately consistent with `history-panel.tsx`, which says the same things
 * in two pieces (`historyAuthorText` + `rowSummary`) because its layout has two
 * columns; the inspector's row is one line, so it is composed here. The
 * vocabulary must not drift: a "disk" row NAMES THE EVENT rather than a person
 * (the sentinel's author name is literally "Changed on disk"), and a decision
 * must never read like an edit.
 *
 * Order matters: a sign-off IS committed by a person with an ordinary
 * attribution, so the decision test has to run before the attribution tests or
 * every approval would print as an edit.
 */
export function historyActorLine(item: VersionHistoryItem): string {
  const provenance = historyProvenance(item, false);
  const who = provenance.onBehalfOf !== undefined
    ? `${provenance.subject} on behalf of ${provenance.onBehalfOf.name}`
    : provenance.subject;
  // `decision` is required to be present when `kind` is "approval", but it
  // arrives over the wire: a classified row with no decision is malformed, and
  // guessing "approved" for it would invent a sign-off. Degrade to the edit
  // sentence instead, exactly as `history-panel`'s `rowSummary` degrades to
  // `whatChanged`.
  if (item.kind === "approval" && item.decision !== undefined) {
    // Phase 4: the one shared byline — "Approved by release-bot (agent, for
    // Sasha)". A delegated row is an agent's commit by construction
    // (`VersionHistoryItem.onBehalfOf`), so it reads as one even where the
    // kind was not derivable.
    const kind = item.principalKind ?? (provenance.onBehalfOf !== undefined ? "agent" : undefined);
    return decisionByline(item.decision === "changes_requested" ? "changes_requested" : "approved", {
      name: provenance.subject,
      ...(kind !== undefined ? { principalKind: kind } : {}),
      onBehalfOf: provenance.onBehalfOf ?? null,
    });
  }
  if (isSyncItem(item)) return "DraftMesh Sync pulled remote changes";
  if (item.attribution === "disk" || provenance.deviceClaim === "disk") return "Changed on disk";
  const life = documentLifeLabel(item);
  if (life !== null) return `${who} ${life}`;
  // One verb, not two: "Dana edited plan.md", never "Dana edited Edited
  // plan.md". A label with no verb of its own keeps the original sentence.
  const voiced = actorVoiced(item.whatChanged);
  return voiced === null ? `${who} edited ${item.whatChanged}` : `${who} ${voiced}`;
}

/**
 * Issue #1708 (specs/self-serve-purge-design.md section 4.6, 4.8): History's
 * `purged` block off the wire. A host sends it only with purge switched on,
 * on the first page, to a caller who reads deleted files. Tolerated absent;
 * only well-formed records survive, in the host's order (newest first).
 */
export function parseHistoryPurged(raw: unknown): VersionHistoryPurged[] {
  if (!Array.isArray(raw)) return [];
  const records: VersionHistoryPurged[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const at = rec["at"];
    const erasureId = rec["erasureId"];
    const versions = rec["versions"];
    const by = rec["by"];
    if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) continue;
    if (typeof erasureId !== "string" || erasureId === "") continue;
    if (typeof versions !== "number" || !Number.isSafeInteger(versions) || versions < 0) continue;
    const name =
      by !== null && typeof by === "object" && typeof (by as Record<string, unknown>)["name"] === "string"
        ? ((by as Record<string, unknown>)["name"] as string)
        : "";
    records.push({ at, by: { name }, versions, erasureId });
  }
  return records;
}

/** "Dana Whitfield purged this document · 14 versions erased" (spec section 4.8). */
export function purgedRowLine(record: Pick<VersionHistoryPurged, "by" | "versions">): string {
  const who = record.by.name.trim() === "" ? "Someone" : record.by.name;
  const erased = record.versions === 1 ? "1 version erased" : `${record.versions} versions erased`;
  return `${who} purged this document · ${erased}`;
}
