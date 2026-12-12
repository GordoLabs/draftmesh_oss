// ---------------------------------------------------------------------------
// Issue #1648 (specs/document-delete-design.md D10, D11): which LIVES of a
// path a reader outside the deleted-file set may still read.
//
// A path's history is a sequence of lives — `document` rows, live for
// `[created_seq, deleted_seq)` (the commit that ended a life is its last
// history row). The wall follows the DOCUMENT, not the path name: a life is
// readable when the document it is still leads to something live —
//
//   - it is live now;
//   - it was RENAMED away and its one destination is readable. The
//     destination is the row the rename commit created at another path whose
//     FIRST bytes are this life's FINAL bytes (a rename moves bytes
//     unchanged). The retired git replay stamped `rename` on batched pushes,
//     so a rename-kind commit can also create unrelated files: with no such
//     row, or more than one, the life is NOT readable through the rename
//     (fail closed; #1648 boundary B-3). So a plain rename of a live document
//     keeps its old-path history readable, exactly as before #1648;
//   - it ended any other way (a `delete`, or any other kind) and SOME later
//     life of the same path is a restore of it (created by a `rollback`-kind
//     commit whose first bytes are this life's final bytes — the rule the
//     tombstone query uses) that is itself readable. Not only the next life:
//     delete → re-create → rename away → restore leaves the restore later
//     than the re-create (#1648 boundary B-4).
//
// Anything else — a document someone deleted, followed through any chain of
// renames — is walled. Pure over row lookups each backend supplies, so the
// in-memory backend answers by this rule and the Postgres backend's one
// recursive statement (`postgres-version-backend.ts`, `readableLivesCte`)
// is held to it by the shared backend contract.
// ---------------------------------------------------------------------------

/** One `document` row: a life of `path`. */
export interface LifeRow {
  id: string;
  path: string;
  createdSeq: number;
  /** Null while live. */
  deletedSeq: number | null;
  /** The kind of the commit that created the row (`rollback` for a restore). */
  createdKind: string;
  /** The commit that created the row (a rename's destination names its source by it). */
  createdCommitId?: string;
  /** The kind of the commit that ended it, or null while live. */
  endKind: string | null;
  deletedCommitId: string | null;
  /** The row's first and final bytes' addresses. */
  firstSha: string;
  lastSha: string;
  /** When the commit that ended it was made (ISO), or null while live. */
  endedAt: string | null;
}

export interface LifeRowSource {
  /** Every life of `path`, any order. */
  rowsOfPath(path: string): Promise<LifeRow[]>;
  /** Every life a commit CREATED (a rename's destination). */
  rowsCreatedBy(commitId: string): Promise<LifeRow[]>;
  /** Every life a commit ENDED (a rename's source). */
  rowsEndedBy(commitId: string): Promise<LifeRow[]>;
}

/**
 * Follow at most this many hops (renames and restores); beyond it, walled
 * (fail closed). Exported for the one other walk that must stop at the same
 * bound: a copyright takedown's seal set (`postgres-version-backend.ts`).
 */
export const MAX_HOPS = 64;

/**
 * Is `row` readable by a caller outside the deleted-file set? Memoized per
 * row id in `memo` (share one across a request).
 */
export async function lifeReadable(
  row: LifeRow,
  source: LifeRowSource,
  memo: Map<string, Promise<boolean>> = new Map(),
  hops = 0
): Promise<boolean> {
  const held = memo.get(row.id);
  if (held !== undefined) return held;
  const decided = (async (): Promise<boolean> => {
    if (row.deletedSeq === null) return true;
    if (hops >= MAX_HOPS) return false;
    if (row.lastSha === "") return false;
    if (row.endKind === "rename") {
      const destination = await renameDestination(row, source);
      return destination !== undefined && lifeReadable(destination, source, memo, hops + 1);
    }
    const deletedSeq = row.deletedSeq;
    const restores = (await source.rowsOfPath(row.path))
      .filter((r) => r.createdSeq > deletedSeq && r.createdKind === "rollback" && r.firstSha === row.lastSha)
      .sort((x, y) => x.createdSeq - y.createdSeq);
    for (const restore of restores) {
      if (await lifeReadable(restore, source, memo, hops + 1)) return true;
    }
    return false;
  })();
  memo.set(row.id, decided);
  return decided;
}

/**
 * The life of `rows` (one path's) a commit at `seq` belongs to: created at or
 * before it, and live through it — the commit that ENDED a life is that
 * life's last row. Undefined in a gap (no file at that commit).
 */
export function lifeAt(rows: readonly LifeRow[], seq: number): LifeRow | undefined {
  return rows.find((r) => r.createdSeq <= seq && (r.deletedSeq === null || seq <= r.deletedSeq));
}

/**
 * The ONE life a rename-ended `row` moved into: the row its ending commit
 * created at another path whose first bytes are `row`'s final bytes. Undefined
 * when there is none or more than one (fail closed, B-3).
 */
async function renameDestination(row: LifeRow, source: LifeRowSource): Promise<LifeRow | undefined> {
  if (row.deletedCommitId === null || row.lastSha === "") return undefined;
  const destinations = (await source.rowsCreatedBy(row.deletedCommitId)).filter(
    (d) => d.path !== row.path && d.firstSha === row.lastSha
  );
  return destinations.length === 1 ? destinations[0] : undefined;
}

/**
 * Issue #1648 (boundary B-5): the lives the document `live` is, followed BACK
 * through renames — each the source whose one destination (by the rule above)
 * is the next — nearest first, at most `MAX_HOPS`. Empty for a document that
 * was created where it is (or restored, or imported).
 */
export async function renameAncestry(live: LifeRow, source: LifeRowSource): Promise<LifeRow[]> {
  const out: LifeRow[] = [];
  let current = live;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (current.createdKind !== "rename") break;
    const createdBy = current.createdCommitId;
    if (createdBy === undefined) break;
    const sources = (await source.rowsEndedBy(createdBy)).filter(
      (s) => s.endKind === "rename" && s.path !== current.path && s.lastSha === current.firstSha
    );
    let found: LifeRow | undefined;
    for (const candidate of sources) {
      if ((await renameDestination(candidate, source))?.id === current.id) {
        if (found !== undefined) return out; // two sources claim it: stop (fail closed)
        found = candidate;
      }
    }
    if (found === undefined) break;
    out.push(found);
    current = found;
  }
  return out;
}

/**
 * Issue #1713 (specs/copyright-takedown-disable-design.md D4): the lives the
 * document `life` HAS BEEN, nearest first, followed back through renames AND
 * restores — what a copyright takedown seals, so the document is unreadable
 * under every name it has had. `life` itself is not in the list.
 *
 * Each step back from `current`:
 *   - created by a `rename`-kind commit: the ONE source `renameAncestry`
 *     follows (ended by that commit at another path, its final bytes these
 *     first bytes, and this row its one destination);
 *   - created by a `rollback`-kind commit (a restore of a deleted file, or of
 *     a document a takedown ended): the NEWEST earlier life of the same path
 *     that had ended before this one began — by anything but a rename — and
 *     whose final bytes are these first bytes: `lifeReadable`'s restore rule,
 *     read backwards;
 *   - created any other way: the document began here. A plain version
 *     rollback of a live document creates no row, so it is never a step.
 *
 * `truncated` says the walk STOPPED EARLY and earlier lives may exist that it
 * did not return: the hop limit was reached with a further step still to
 * take, a rename step was ambiguous (two sources claim it, or a row ended
 * by that rename carries these bytes but is not provably this document's
 * source — the retired git replay stamped `rename` on batched pushes, B-3),
 * or the walk ended at a row that LOOKS MOVED without a rename: the commit
 * that created it also ended a row at another path whose final bytes are
 * these first bytes (a delete and an add in one `save` or `import` commit).
 * Nothing proves that is the same document, so it is never followed.
 * The caller reports it; it never guesses a source.
 */
export async function documentAncestry(
  life: LifeRow,
  source: LifeRowSource
): Promise<{ lives: LifeRow[]; truncated: boolean }> {
  const lives: LifeRow[] = [];
  const seen = new Set<string>([life.id]);
  let current = life;
  for (;;) {
    let previous: LifeRow | undefined;
    if (current.createdKind === "rename") {
      const createdBy = current.createdCommitId;
      if (createdBy === undefined) break;
      const here = current;
      const candidates = (await source.rowsEndedBy(createdBy)).filter(
        (s) => s.endKind === "rename" && s.path !== here.path && s.lastSha !== "" && s.lastSha === here.firstSha
      );
      const claimed: LifeRow[] = [];
      for (const candidate of candidates) {
        if ((await renameDestination(candidate, source))?.id === here.id) claimed.push(candidate);
      }
      if (claimed.length !== 1) {
        // No candidate at all: the row was created by a rename-kind commit
        // that moved nothing into it (a replayed batch). Anything else is an
        // ambiguity the walk cannot resolve.
        return { lives, truncated: candidates.length > 0 };
      }
      previous = claimed[0];
    } else if (current.createdKind === "rollback") {
      const here = current;
      if (here.firstSha === "") break;
      previous = (await source.rowsOfPath(here.path))
        .filter(
          (r) =>
            r.id !== here.id &&
            r.deletedSeq !== null &&
            r.deletedSeq < here.createdSeq &&
            // A life that was RENAMED away lives on at its destination: a
            // restore never brings one back (`lifeReadable` follows a rename
            // to its destination, never to a later row of the same path).
            r.endKind !== "rename" &&
            r.lastSha === here.firstSha
        )
        .sort((x, y) => (y.deletedSeq ?? 0) - (x.deletedSeq ?? 0))[0];
    }
    if (previous === undefined || seen.has(previous.id)) break;
    // A further step exists past the limit: stop, and say so.
    if (lives.length >= MAX_HOPS) return { lives, truncated: true };
    lives.push(previous);
    seen.add(previous.id);
    current = previous;
  }
  return { lives, truncated: await looksMoved(current, seen, source) };
}

/**
 * Did the commit that created `row` also END a row at another path whose
 * final bytes are `row`'s first bytes — a move written as a delete and an add
 * under a kind the walk does not follow? `seen`: rows the walk already holds.
 */
async function looksMoved(row: LifeRow, seen: ReadonlySet<string>, source: LifeRowSource): Promise<boolean> {
  if (row.createdCommitId === undefined || row.firstSha === "") return false;
  return (await source.rowsEndedBy(row.createdCommitId)).some(
    (s) => !seen.has(s.id) && s.path !== row.path && s.lastSha === row.firstSha
  );
}

/**
 * Issue #1708 (specs/self-serve-purge-design.md D5, §4.4): the lives that are
 * the same document as `target` — what a purge of the deleted file `target`
 * erases — followed BACK through renames and restores to a fixed point.
 * `target` is first; the order of the rest is not part of the answer.
 *
 * Start with `{target}`. For each member M add:
 *   - M was created by a `rename`-kind commit: its ONE rename source, by
 *     `renameAncestry`'s rule (ended by that commit at another path, its
 *     final bytes M's first bytes, and M its one destination);
 *   - M was created by a `rollback`-kind commit (a restore): EVERY earlier
 *     life of the same path that ended other than by a rename, before M
 *     began, and whose final bytes are M's first bytes — `lifeReadable`'s
 *     restore rule, read backwards. Every one, not the newest alone: each is
 *     a life the wall would call readable through M, so each is M's document;
 *   - M was created any other way: the document began there.
 *
 * This is NOT `documentAncestry`, though it reads alike: a takedown seals one
 * chain and reports where it stopped; a purge destroys, so it takes the whole
 * set or nothing. It REFUSES (nothing is returned to erase) when:
 *   - `too_long`: the set would hold more than `MAX_HOPS` lives;
 *   - `ambiguous`: a rename step cannot be resolved to one source — some row
 *     the creating commit ended at another path carries M's first bytes, yet
 *     not exactly one of them has M as its one destination (two sources, or a
 *     source with twin destinations: only the retired git replay's batched
 *     `rename` commits write that, B-3), or the row does not name the commit
 *     that created it. Taking none would leave the document's earlier name
 *     readable in History after a purge said it was erased; taking all could
 *     erase an unrelated file. Neither is a guess a purge may make.
 *
 * A move written as a delete and an add under another commit kind is not a
 * step (nothing in the store calls that the same document: the wall does not
 * follow it either), and is not a refusal.
 *
 * `source` decides what the walk can see: a caller that must never take
 * certain lives (ones a copyright takedown seals, #1713 D5) passes a source
 * without them, and the answer is the one a store without those rows gives.
 */
export async function documentLineage(
  target: LifeRow,
  source: LifeRowSource
): Promise<{ ok: true; lives: LifeRow[] } | { ok: false; reason: "too_long" | "ambiguous" }> {
  const lives: LifeRow[] = [target];
  const seen = new Set<string>([target.id]);
  for (let i = 0; i < lives.length; i++) {
    const here = lives[i]!;
    let earlier: LifeRow[] = [];
    if (here.firstSha === "") continue; // no bytes to follow: the walk ends here
    if (here.createdKind === "rename") {
      const createdBy = here.createdCommitId;
      if (createdBy === undefined) return { ok: false, reason: "ambiguous" };
      const candidates = (await source.rowsEndedBy(createdBy)).filter(
        (s) => s.endKind === "rename" && s.path !== here.path && s.lastSha !== "" && s.lastSha === here.firstSha
      );
      const claimed: LifeRow[] = [];
      for (const candidate of candidates) {
        if ((await renameDestination(candidate, source))?.id === here.id) claimed.push(candidate);
      }
      // No candidate at all: a rename-kind commit that moved nothing into
      // this row (a replayed batch); the document began here.
      if (candidates.length > 0 && claimed.length !== 1) return { ok: false, reason: "ambiguous" };
      earlier = claimed;
    } else if (here.createdKind === "rollback") {
      earlier = (await source.rowsOfPath(here.path)).filter(
        (r) =>
          r.id !== here.id &&
          r.deletedSeq !== null &&
          r.deletedSeq < here.createdSeq &&
          r.endKind !== "rename" &&
          r.lastSha === here.firstSha
      );
    }
    for (const row of earlier) {
      if (seen.has(row.id)) continue;
      if (lives.length >= MAX_HOPS) return { ok: false, reason: "too_long" };
      seen.add(row.id);
      lives.push(row);
    }
  }
  return { ok: true, lives };
}

/**
 * Issue #1708 (spec D6): what becomes of the document `row` is, followed
 * FORWARD exactly as `lifeReadable` follows it, with the hop limit told apart
 * from a real wall:
 *
 *   - `live`: it is live, or leads to a live document (`lifeReadable` true);
 *   - `walled`: every way forward was followed to its end and none is live;
 *   - `too_long`: no way forward reached a live document, but one was cut at
 *     `MAX_HOPS`. `lifeReadable` calls that walled (a READ fails closed); a
 *     purge must not, because past the limit the document may be live.
 *
 * Only `walled` lets a purge erase the life. Memoized per row id in `memo`
 * (share one across a purge set). A memoized `walled` or `live` is exact at
 * any depth; a memoized `too_long` may come from a deeper visit, which only
 * ever refuses more.
 */
export async function lifeFate(
  row: LifeRow,
  source: LifeRowSource,
  memo: Map<string, Promise<LifeFate>> = new Map(),
  hops = 0
): Promise<LifeFate> {
  const held = memo.get(row.id);
  if (held !== undefined) return held;
  const decided = (async (): Promise<LifeFate> => {
    if (row.deletedSeq === null) return "live";
    if (hops >= MAX_HOPS) return "too_long";
    if (row.lastSha === "") return "walled";
    if (row.endKind === "rename") {
      const destination = await renameDestination(row, source);
      return destination === undefined ? "walled" : lifeFate(destination, source, memo, hops + 1);
    }
    const deletedSeq = row.deletedSeq;
    const restores = (await source.rowsOfPath(row.path))
      .filter((r) => r.createdSeq > deletedSeq && r.createdKind === "rollback" && r.firstSha === row.lastSha)
      .sort((x, y) => x.createdSeq - y.createdSeq);
    let cut = false;
    for (const restore of restores) {
      const fate = await lifeFate(restore, source, memo, hops + 1);
      if (fate === "live") return "live";
      if (fate === "too_long") cut = true;
    }
    return cut ? "too_long" : "walled";
  })();
  memo.set(row.id, decided);
  return decided;
}

/** `lifeFate`'s answer. */
export type LifeFate = "live" | "walled" | "too_long";

/** What a caller outside the deleted-file set may read of one path (`VersionBackend.pathWall`). */
export interface PathWall {
  /**
   * Every commit that changed the path — a version of one of its lives, or
   * the commit that ended one — with whether a life it belongs to is readable.
   * Unordered.
   */
  versions: Array<{ id: string; readable: boolean }>;
  /**
   * Per asked token: `readable` (a readable life held the path there),
   * `walled` (only a walled one did), `gap` (the token names a commit here,
   * at which the path held no file) or `unresolved` (it names no commit here:
   * "main", a malformed or foreign id — the read decides on its own).
   */
  tokens: Map<string, "readable" | "walled" | "gap" | "unresolved">;
}

/**
 * `PathWall` from one path's lives (each with its readability), the version
 * commits of each life, and each asked token's commit seq (null: unresolved).
 * Shared by both backends so they classify alike: a commit at which two lives
 * meet (one ended, one began) is readable when either life is.
 */
export function pathWallFrom(
  lives: ReadonlyArray<{ row: Pick<LifeRow, "id" | "createdSeq" | "deletedSeq" | "deletedCommitId">; readable: boolean }>,
  versionCommits: ReadonlyArray<{ documentId: string; commitId: string }>,
  tokenSeqs: ReadonlyMap<string, number | null>
): PathWall {
  const readableById = new Map(lives.map((l) => [l.row.id, l.readable]));
  const byCommit = new Map<string, boolean>();
  const note = (commitId: string, readable: boolean) => byCommit.set(commitId, (byCommit.get(commitId) ?? false) || readable);
  for (const v of versionCommits) note(v.commitId, readableById.get(v.documentId) ?? false);
  for (const l of lives) if (l.row.deletedCommitId !== null) note(l.row.deletedCommitId, l.readable);
  const tokens = new Map<string, "readable" | "walled" | "gap" | "unresolved">();
  for (const [token, seq] of tokenSeqs) {
    if (seq === null) {
      tokens.set(token, "unresolved");
      continue;
    }
    const at = lives.filter((l) => l.row.createdSeq <= seq && (l.row.deletedSeq === null || seq <= l.row.deletedSeq));
    tokens.set(token, at.length === 0 ? "gap" : at.some((l) => l.readable) ? "readable" : "walled");
  }
  return { versions: [...byCommit].map(([id, readable]) => ({ id, readable })), tokens };
}
