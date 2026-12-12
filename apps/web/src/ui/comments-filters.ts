// Which threads a Comments list shows, and what its counts mean (epic #406,
// Phase 0+1 — "relevance-gated chrome").
//
// Pure, and deliberately so: the panel head's filter chips, the header's one
// count and the resolved disclosure all read this module, so a count can never
// describe a different set from the list under it. That divergence is the
// whole failure mode the phase is fixing — a "12 comments" badge over a list
// showing four.
//
// Two rules are IMPORTED rather than restated, because both already exist and
// have each drifted once:
//   - "does this need me?" is `inbox/inbox-partition.ts`'s partition, the
//     same one the phone's queue runs on. A desktop copy of the reason chain
//     would be a second opinion about the same question.
//   - "is this mine?" goes through `refMatchesStamp` via `makeIsSelf` (and
//     `principalIds` for the alias set, #274), never display-name equality.
//
// RESOLVED IS NOT A FILTER. Every function here is over OPEN threads only; a
// resolved thread reaches a surface through `splitResolved`'s second bucket
// and nowhere else. "Excluded from every count" is the spec's relevance-matrix
// row, and it is expressed here by there being no arm that could include one.

import type { Annotation } from "@draftmesh/contracts";
import { makeIsSelf } from "../workspaces/signoff-identity";
import { principalIds, type CurrentPrincipal } from "../workspaces/identity-store";
import { docNeedsYou } from "../workspaces/needs-you";
import type { PartitionOptions } from "../inbox/inbox-partition";

/** The chips on the panel head. "open" and "all" are the same set today —
 *  both are "every open thread" — and stay distinct because the head prints
 *  them as different words and a later phase may widen "all". */
export type ThreadFilter = "needs" | "open" | "mine" | "questions" | "all";

const THREAD_TYPES = new Set<string>(["comment", "question", "answer", "suggestion"]);

/**
 * Is this marker a THREAD — something a person talks in?
 *
 * `approval` (a decision record) and `approval_request` (an ask) are not:
 * they are the sign-off record, rendered by their own block, and counting
 * them as comments is what made the old header's number disagree with its
 * list. The legacy `answer` type is still a thread: nothing writes one any
 * more, but a file that carries one shows a conversation.
 */
export function isThreadMarker(m: Annotation): boolean {
  return m !== null && typeof m === "object" && THREAD_TYPES.has(m.type);
}

/**
 * An OPEN thread — what every list and count here is over.
 *
 * The orphan arm mirrors what the panel can actually render: a comment whose
 * anchored prose is gone has nothing to point at, so it is not a live thread
 * on this surface. A SUGGESTION is the exception and stays open — an orphaned
 * suggestion still carries a decision someone owes, and dropping it would hide
 * a pending change rather than tidy a list.
 */
export function isOpenThread(m: Annotation): boolean {
  if (!isThreadMarker(m)) return false;
  if (m.status !== "open") return false;
  if (m.orphaned === true && m.type !== "suggestion") return false;
  return true;
}

/**
 * Does this thread wait on the viewer?
 *
 * The full document marker set is context, not just the candidate thread: a
 * suggestion can need the viewer because their approval record is elsewhere
 * in the document. Callers that only have one marker may omit it.
 */
export function threadNeedsMe(
  m: Annotation,
  self: CurrentPrincipal | null,
  docPath: string,
  docMarkers: readonly Annotation[] = [m],
  opts?: PartitionOptions
): boolean {
  if (self === null) return false;
  return docNeedsYou(docMarkers, docPath, self, opts).some((item) => item.marker.id === m.id);
}

/**
 * Did the viewer write this thread?
 *
 * Id first and id alone when the marker carries one: a stamp is identity, and
 * the alias set (#274) is part of it. The display-name fallback applies ONLY
 * to a marker with no stamp — a legacy or hand-authored one — where a name is
 * the only evidence there is. Never the other way around: a name match must
 * not claim a stamped marker written by a different person who shares a label.
 */
export function threadIsMine(m: Annotation, self: CurrentPrincipal | null): boolean {
  if (self === null || m === null || typeof m !== "object") return false;
  const stamp = m.principalId;
  if (typeof stamp === "string" && stamp !== "") {
    const ids = principalIds(self);
    return ids.principalId === stamp || (ids.aliases ?? []).includes(stamp);
  }
  return makeIsSelf(self)({ name: typeof m.author === "string" ? m.author : "" });
}

/** Every open thread matching `filter`, in the input's order (the panel
 *  renders in document order and a filter must not reshuffle it). */
export function filterThreads(
  markers: readonly Annotation[],
  filter: ThreadFilter,
  self: CurrentPrincipal | null,
  docPath: string,
  docMarkers: readonly Annotation[] = markers,
  opts?: PartitionOptions
): Annotation[] {
  switch (filter) {
    case "needs": {
      // The workspace sweep retains open orphans, so Needs you does too. Open
      // keeps its established renderability rule below; this arm is the one
      // place an addressed orphan remains actionable and countable.
      const needsIds = new Set(
        docNeedsYou(docMarkers, docPath, self, opts).map((item) => item.marker.id)
      );
      return markers.filter(
        (m) =>
          isThreadMarker(m) &&
          m.status === "open" &&
          needsIds.has(m.id)
      );
    }
    case "mine":
      return markers.filter(isOpenThread).filter((m) => threadIsMine(m, self));
    case "questions":
      return markers.filter(isOpenThread).filter((m) => m.type === "question");
    case "open":
    case "all":
      return markers.filter(isOpenThread);
  }
}

/**
 * The number beside each chip. `resolved` is the disclosure's count and the
 * only one here that is not over open threads — it is what the disclosure
 * hides, not a filter anyone can select into.
 */
export function threadCounts(
  markers: readonly Annotation[],
  self: CurrentPrincipal | null,
  docPath: string,
  docMarkers: readonly Annotation[] = markers,
  opts?: PartitionOptions
): { needs: number; open: number; mine: number; questions: number; resolved: number } {
  const { open, resolved } = splitResolved(markers);
  const needsIds = new Set(
    docNeedsYou(docMarkers, docPath, self, opts).map((item) => item.marker.id)
  );
  return {
    needs: markers.filter(
      (m) =>
        isThreadMarker(m) &&
        m.status === "open" &&
        needsIds.has(m.id)
    ).length,
    open: open.length,
    mine: open.filter((m) => threadIsMine(m, self)).length,
    questions: open.filter((m) => m.type === "question").length,
    resolved: resolved.length,
  };
}

/**
 * The list and the disclosure under it, from one pass — so the two can never
 * be derived from different predicates.
 *
 * `open` is `isOpenThread`, which is `filterThreads(…, "open")` by
 * construction. A marker that is neither (an orphaned comment) appears in
 * NEITHER bucket, on purpose: it is not a live thread and it is not something
 * anyone resolved.
 */
export function splitResolved(markers: readonly Annotation[]): {
  open: Annotation[];
  resolved: Annotation[];
} {
  const open: Annotation[] = [];
  const resolved: Annotation[] = [];
  for (const m of markers) {
    if (!isThreadMarker(m)) continue;
    if (isOpenThread(m)) open.push(m);
    else if (m.status === "resolved") resolved.push(m);
  }
  return { open, resolved };
}

/**
 * The header's ONE count: open threads plus open sign-off asks.
 *
 * An ask is not a thread — it is excluded from the panel's chips and its
 * lists — but it IS an open piece of business on the document, and the
 * collapsed header carries a single number for "how much is live here". A
 * decision RECORD (`approval`) is not counted: it is the answer, not the
 * question.
 */
export function openThreadCount(markers: readonly Annotation[]): number {
  let count = 0;
  for (const m of markers) {
    if (isOpenThread(m)) count += 1;
    else if (m.type === "approval_request" && m.status === "open") count += 1;
  }
  return count;
}
