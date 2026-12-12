// ---------------------------------------------------------------------------
// "Which replies did this write ADD?" (issue #1188).
//
// Replies used to be append-only, so every reader that asked this question
// answered it with a length comparison: the new replies were the ones at or
// past the old count. #1188 broke that premise on purpose. A plain reply on a
// RESOLVED question is inserted just before the last reply, so the answer
// stays last (question-markers D2: "the last reply is the answer"), and an
// author may now withdraw one of their own replies, which shrinks the array.
// An index is no longer a reply's identity.
//
// A reply written since #1188 carries an `id` (`r-<ulid>`), and that is its
// identity. A legacy reply has none, so it is matched by its whole content
// instead: an id-less reply in `next` counts as added only when no unconsumed
// id-less reply in `prev` has byte-identical JSON. That is a MULTISET match,
// so a legacy answer that an insertion moved one slot down is not "added",
// and two identical legacy replies stay two.
//
// One more rule keeps legacy history labels and mention keys exactly as they
// were: the id-less replies counted as added are capped at the NET GROWTH in
// id-less replies, taken from the end. A whole save that rewords a legacy
// reply (`[A]` → `[A']`) changed a reply, it did not add one; before #1188
// that read as "Updated", and it still does. A reword plus an append
// (`[A]` → `[A', B]`) counts only `B`, as the length rule did.
//
// Pure. Engine code imports it as `./reply-diff.js`; server code as
// `@draftmesh/engine/docs/reply-diff`.
// ---------------------------------------------------------------------------

import type { MarkerReply } from "@draftmesh/contracts";

/** The id that identifies a reply, or null for a legacy (id-less) reply. */
export function replyIdOf(reply: MarkerReply): string | null {
  return typeof reply.id === "string" && reply.id !== "" ? reply.id : null;
}

/**
 * The indexes into `next` of the replies this write added, ascending. See the
 * header for the rules.
 */
export function addedReplyIndexes(prev: readonly MarkerReply[], next: readonly MarkerReply[]): number[] {
  const prevIds = new Set<string>();
  const prevIdless = new Map<string, number>();
  let prevIdlessCount = 0;
  for (const reply of prev) {
    const id = replyIdOf(reply);
    if (id !== null) {
      prevIds.add(id);
    } else {
      const key = JSON.stringify(reply);
      prevIdless.set(key, (prevIdless.get(key) ?? 0) + 1);
      prevIdlessCount += 1;
    }
  }

  const addedWithId: number[] = [];
  const unmatchedIdless: number[] = [];
  let nextIdlessCount = 0;
  next.forEach((reply, idx) => {
    const id = replyIdOf(reply);
    if (id !== null) {
      if (!prevIds.has(id)) addedWithId.push(idx);
      return;
    }
    nextIdlessCount += 1;
    const key = JSON.stringify(reply);
    const left = prevIdless.get(key) ?? 0;
    if (left > 0) {
      prevIdless.set(key, left - 1);
    } else {
      unmatchedIdless.push(idx);
    }
  });

  const growth = Math.max(0, nextIdlessCount - prevIdlessCount);
  const addedIdless = growth === 0 ? [] : unmatchedIdless.slice(-growth);
  return [...addedWithId, ...addedIdless].sort((a, b) => a - b);
}
