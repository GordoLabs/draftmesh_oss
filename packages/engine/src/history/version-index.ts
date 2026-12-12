// ---------------------------------------------------------------------------
// The per-document version index seam (issue #503).
//
// Per-document history (`version-history.ts`) is a walk of the workspace log
// asking "did this commit change THIS path?" — O(workspace commits), which a
// cloud team workspace outgrows within hours of autosave. A host that keeps an
// index of which commits changed which path hands one of these to the history
// functions, and they are served from it instead.
//
// The contract is EXACTNESS OR NOTHING: an answer must be the very list the
// unbounded scan would produce, or `null`, and on `null` (or a throw) the
// engine runs the scan exactly as it always has. The engine never mixes the
// two within one answer. Hosts without an index pass nothing and are
// unchanged.
// ---------------------------------------------------------------------------

import { timePhase } from "@draftmesh/platform/obs/request-phases";

/** One commit that changed the queried path, with the commit it was compared against. */
export interface DocVersionIndexHit {
  id: string;
  /**
   * The commit the change was judged against — the next entry of the log from
   * `id` (its first parent on the linear sync chain), exactly the parent the
   * scan compares with. `null` for the root commit, which "changes" every path
   * it contains.
   */
  parentId: string | null;
}

export interface DocVersionIndexPage {
  /** Newest first. */
  versions: DocVersionIndexHit[];
  /**
   * True when no older version of the path exists beyond `versions` — the
   * list reached the root. A page with `versions.length < limit` MUST be
   * exhausted; an index that cannot promise that answers `null` instead.
   */
  exhausted: boolean;
}

export interface DocVersionIndexQuery {
  /** Workspace-relative path, byte-equal to the recorded tree path (same contract as the scan). */
  path: string;
  /** A concrete commit id — the resolved tip, or a history cursor. */
  from: string;
  /**
   * true: `from` itself is a candidate (a tip). false: only commits strictly
   * older than `from` (a cursor — the scan resumes from its parent).
   */
  inclusive: boolean;
  /** Most versions to return; `Infinity` asks for the whole list. */
  limit: number;
}

export interface DocVersionIndex {
  /**
   * The versions of `path` along the chain from `from`, newest first — or
   * `null` when this index cannot answer exactly (not yet built that far,
   * unknown anchor, storage failure). Never a guess.
   */
  versionsOf(query: DocVersionIndexQuery): Promise<DocVersionIndexPage | null>;
}

/**
 * Ask the index, treating any failure as "no answer" — an index is an
 * accelerator and must never fail a read the scan could serve.
 */
export async function askIndex(
  index: DocVersionIndex | undefined,
  query: DocVersionIndexQuery
): Promise<DocVersionIndexPage | null> {
  if (index === undefined) return null;
  try {
    // Issue #956: the index round trip, plus any catch-up it queues behind.
    const page = await timePhase("history.index", () => index.versionsOf(query));
    if (page === null) return null;
    // Defensive: a short page that does not claim exhaustion breaks the
    // contract, and serving it would silently drop older versions.
    if (page.versions.length < query.limit && !page.exhausted) return null;
    return page;
  } catch {
    return null;
  }
}
