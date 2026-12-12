// Client-side fuzzy path scoring for the command palette's "name" mode.
//
// ---------------------------------------------------------------------------
// DUPLICATED FROM packages/engine/src/docs/search.ts (`scoreFuzzyName`).
// KEEP IN LOCKSTEP: if that function's point budget, separator set, or
// normalization changes, change this one identically — otherwise the palette
// (which ranks locally) and `POST /v1/workspaces/{ws}/search` with mode:"name"
// (which ranks in the engine) disagree about the same query.
//
// Why a copy rather than an import — ONE reason, and it is not "engine is
// off-limits here": packages/engine/src/docs/search.ts imports `increment`
// from `@draftmesh/platform/obs/metrics`, so a *runtime* import of that module
// would pull Node-side platform code into the browser bundle. Engine modules
// that pull nothing heavier than `@draftmesh/contracts` are imported directly
// (`docs/principal-match`, `docs/strip-markers`); `search.ts` is not one of them.
// The whole point of name mode in the palette is that it costs zero network
// and zero bundle weight beyond this file.
// ---------------------------------------------------------------------------

import type { DocListItem, SearchHit } from "@draftmesh/contracts";

/** Characters after which the next character starts a new path/name segment. */
const SEGMENT_SEPARATORS = new Set(["/", "-", "_", ".", " "]);

// Fuzzy-name point budget, per matched character.
const POINT_BASE = 1;
const POINT_CONSECUTIVE = 3;
const POINT_SEGMENT_START = 4;
const POINT_BASENAME = 2;
const POINT_MAX = POINT_BASE + POINT_CONSECUTIVE + POINT_SEGMENT_START + POINT_BASENAME;

/**
 * VSCode-palette style fuzzy match of `query` against a full workspace-relative
 * path: every query character must appear in order (a subsequence), and each
 * matched character earns points for being part of a consecutive run, for
 * starting a path/word segment, and for landing in the basename rather than a
 * parent directory.
 *
 * Returns null when the path is not a match at all — a matched path always
 * scores strictly above 0, so null is the ONLY "no match" signal. The result is
 * normalized to 0..1 by the per-character point ceiling, which keeps scores
 * comparable across paths of different lengths.
 *
 * Byte-for-byte the engine's implementation, deliberately — including the
 * code-point iteration (`for…of`) against a UTF-16 `needle.length` denominator.
 * That asymmetry only shows up for astral-plane characters and must NOT be
 * "fixed" here alone: a divergence would make the palette rank a query
 * differently than the server does for the identical input.
 */
export function scoreFuzzyName(path: string, query: string): number | null {
  const hay = path.toLowerCase();
  // Spaces are typing noise in a palette query ("api doc" should match
  // "api/doc.md"), not characters to find.
  const needle = query.toLowerCase().replace(/\s+/gu, "");
  if (needle === "" || hay === "") return null;

  const basenameStart = hay.lastIndexOf("/") + 1;
  let points = 0;
  let previous = -2;
  let from = 0;

  for (const ch of needle) {
    const at = hay.indexOf(ch, from);
    if (at === -1) return null;
    let earned = POINT_BASE;
    if (at === previous + 1) earned += POINT_CONSECUTIVE;
    if (at === 0 || SEGMENT_SEPARATORS.has(hay[at - 1] as string)) earned += POINT_SEGMENT_START;
    if (at >= basenameStart) earned += POINT_BASENAME;
    points += earned;
    previous = at;
    from = at + 1;
  }

  return points / (needle.length * POINT_MAX);
}

/**
 * Issue #770: a document is found by its TITLE as well as its path — the
 * palette and the phone search name documents by title, so a word you can see
 * must be a word you can type. Already in memory: `DocListItem.title` rides the
 * listing (present only when the host held a map entry), so this costs no
 * request.
 *
 * Deliberately stricter than the path match: every whitespace-separated query
 * word must appear in the title as a contiguous substring. A loose subsequence
 * over a long English title would match nearly any short query and bury the
 * real path hits. When the words are present, the score is the same fuzzy
 * scale as a path (so the two rank against each other), with the floor of one
 * matched character for words typed out of title order.
 *
 * A missing or blank title never matches — the path is then the only key.
 */
function scoreTitle(title: string | undefined, query: string): number | null {
  if (typeof title !== "string") return null;
  const hay = title.trim().toLowerCase();
  if (hay === "") return null;
  const words = query.toLowerCase().split(/\s+/u).filter((word) => word !== "");
  if (words.length === 0) return null;
  for (const word of words) {
    if (!hay.includes(word)) return null;
  }
  return scoreFuzzyName(hay, query) ?? POINT_BASE / POINT_MAX;
}

/**
 * Rank an already-drained document list against `query`, best-first, truncated
 * to `limit`.
 *
 * The sort comparator is the engine's (`searchDocs`): score descending, ties
 * broken by path ascending so the order is stable. A document's score is the
 * better of its path score (identical to the server's mode:"name") and its
 * title score (`scoreTitle`, client-only — issue #770); the server lane does
 * not match titles, so a title-only hit is a palette/phone addition.
 *
 * Hits carry `{ path, score }` ONLY. Per the `SearchHit` contract, name mode
 * never reads content, so it has no `snippet`, no `offset`, and no
 * `matchCount` — and must not invent them. A fabricated `offset: 0` would make
 * every name hit "reveal" at the top of the document through the palette's
 * pending-offset path, which is worse than not revealing at all.
 */
export function rankNameHits(
  docs: readonly DocListItem[],
  query: string,
  limit: number
): SearchHit[] {
  const trimmed = query.trim();
  if (trimmed === "" || limit < 1) return [];

  const hits: SearchHit[] = [];
  for (const doc of docs) {
    const pathScore = scoreFuzzyName(doc.path, trimmed);
    const titleScore = scoreTitle(doc.title, trimmed);
    const score =
      pathScore === null ? titleScore : titleScore === null ? pathScore : Math.max(pathScore, titleScore);
    if (score !== null) hits.push({ path: doc.path, score });
  }
  hits.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return hits.slice(0, limit);
}
