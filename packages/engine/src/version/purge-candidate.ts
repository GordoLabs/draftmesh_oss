// ---------------------------------------------------------------------------
// Issue #1708 (specs/self-serve-purge-design.md D5, D6, §4.4): the ONE
// decision behind `VersionBackend.purgeCandidate` — which lives a purge of a
// deleted file erases, or why it erases nothing.
//
// Pure over the row lookups a backend supplies, like `life-readability.ts`,
// so the Postgres backend and the in-memory test backend cannot decide
// differently: each only says how its rows are read. The shared backend
// contract (`test/helpers/version-backend-contract.ts`) still holds both to
// one answer.
//
// The order of the checks is the order of the refusals:
//
//   1. a file lives at the path                        → `live`
//   2. the path's tombstone list is empty              → `no_tombstone`
//   3. the listed tombstone is not the one named       → `stale_tombstone`
//   4. the set cannot be known                         → `ambiguous` / `too_long`
//   5. a life of the set is live or leads to one       → `leads_to_live`
//   6. a life's way forward is cut at the hop limit    → `too_long`
//
// A purge destroys rows and bytes for good, so everything here that is not
// provably "walled, and this document" is a refusal, and a row that
// contradicts the tombstone that named it is thrown, never worked around.
// ---------------------------------------------------------------------------

import type { PurgeCandidate, PurgeCandidateResult, Tombstone } from "./backend.js";
import { documentLineage, lifeFate } from "./life-readability.js";
import type { LifeFate, LifeRow, LifeRowSource } from "./life-readability.js";

/** What one life holds, from its version rows. */
export interface LifeVersionStats {
  versions: number;
  /** The sum of the stored sizes of its versions. */
  bytes: number;
  /** When its first and its final version were written (ISO-8601 UTC). */
  firstVersionAt: string;
  lastVersionAt: string;
}

/** How a backend's rows are read for `purgeCandidateFrom`. */
export interface PurgeCandidateRows {
  /** The path's listed tombstone: `tombstones({ path, limit: 1 })`'s one row, or undefined. */
  tombstone(path: string): Promise<Tombstone | undefined>;
  /**
   * EVERY life, as the wall (`lifeReadable`) sees them. Used to decide
   * whether a file lives at the path and what becomes of each life of the
   * set, so a purge refuses exactly what a reader could still read.
   */
  all: LifeRowSource;
  /**
   * The lives a purge may take: `all` less any life a copyright takedown
   * seals (#1713 D5). The set is walked over these alone, so a sealed life
   * is never in it and never walked through, and the answer is the one a
   * store without that life gives. A backend with no takedowns passes `all`.
   */
  purgeable: LifeRowSource;
  /** Version counts, sizes and times of the given lives (ids of `purgeable` rows), by id. */
  stats(ids: readonly string[]): Promise<Map<string, LifeVersionStats>>;
}

export async function purgeCandidateFrom(
  path: string,
  deleteVersionId: string,
  rows: PurgeCandidateRows
): Promise<PurgeCandidateResult> {
  const allAtPath = await rows.all.rowsOfPath(path);
  if (allAtPath.some((r) => r.deletedSeq === null)) return { ok: false, reason: "live" };

  const tombstone = await rows.tombstone(path);
  if (tombstone === undefined) return { ok: false, reason: "no_tombstone" };
  if (tombstone.deleteVersionId !== deleteVersionId) return { ok: false, reason: "stale_tombstone" };

  // The life that delete ended. A commit ends at most one life of a path.
  const purgeableAtPath = await rows.purgeable.rowsOfPath(path);
  const ended = purgeableAtPath.filter((r) => r.deletedCommitId === tombstone.deleteVersionId && r.endKind === "delete");
  const target = ended[0];
  if (target === undefined || ended.length !== 1) {
    throw new Error(`version store: the tombstone of "${path}" names ${ended.length} lives`);
  }
  if (target.lastSha !== tombstone.contentId) {
    throw new Error(`version store: the tombstone of "${path}" and its life disagree on the final bytes`);
  }

  const lineage = await documentLineage(target, rows.purgeable);
  if (!lineage.ok) return { ok: false, reason: lineage.reason };

  // D6: every life of the set must be walled — judged over ALL rows, as the
  // wall judges it. A live one anywhere outranks a cut walk.
  const fates = new Map<string, Promise<LifeFate>>();
  let cut = false;
  for (const life of lineage.lives) {
    const fate = await lifeFate(life, rows.all, fates);
    if (fate === "live") return { ok: false, reason: "leads_to_live" };
    if (fate === "too_long") cut = true;
  }
  if (cut) return { ok: false, reason: "too_long" };

  const stats = await rows.stats(lineage.lives.map((l) => l.id));
  const describe = (life: LifeRow): PurgeCandidate["documents"][number] => {
    const held = stats.get(life.id);
    if (life.deletedSeq === null || held === undefined || held.versions < 1) {
      throw new Error(`version store: a life of "${life.path}" in a purge set has no ended versions`);
    }
    return {
      id: life.id,
      path: life.path,
      createdSeq: life.createdSeq,
      deletedSeq: life.deletedSeq,
      versions: held.versions,
      bytes: held.bytes,
      firstVersionAt: held.firstVersionAt,
      lastVersionAt: held.lastVersionAt,
    };
  };
  const rest = lineage.lives
    .filter((l) => l.id !== target.id)
    .sort(
      (x, y) =>
        y.createdSeq - x.createdSeq || (x.path < y.path ? -1 : x.path > y.path ? 1 : x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
    );

  // What `tombstones({ path })` will list once the set is gone: the newest
  // `delete`-ended life left that a purge may see, unless a later life of the
  // path was a restore of it. (Any restore of it that this purge takes would
  // have put it in the set, so the lives left decide.)
  const inSet = new Set(lineage.lives.map((l) => l.id));
  const older = purgeableAtPath
    .filter((r) => !inSet.has(r.id) && r.deletedSeq !== null && r.endKind === "delete")
    .sort((x, y) => (y.deletedSeq ?? 0) - (x.deletedSeq ?? 0))[0];
  const earlierDeletedAtPath =
    older !== undefined &&
    !allAtPath.some(
      (n) =>
        !inSet.has(n.id) &&
        n.createdSeq > (older.deletedSeq ?? 0) &&
        n.createdKind === "rollback" &&
        n.firstSha === older.lastSha
    );

  return {
    ok: true,
    candidate: {
      path,
      deleteVersionId: tombstone.deleteVersionId,
      documents: [describe(target), ...rest.map(describe)],
      finalContentId: tombstone.contentId,
      earlierDeletedAtPath,
    },
  };
}
