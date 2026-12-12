import type { DocResult, TextReadResult } from "@draftmesh/engine/docs/doc-store";
import { decorateWorkspaceSummary, type StoredWorkspaceMap, type WorkspaceMapStore } from "@draftmesh/engine/docs/workspace-map";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { increment } from "@draftmesh/platform/obs/metrics";
import { AGENT_SEARCH_DEFAULT_LIMIT, DOC_PAGE_LIMIT } from "./read-limits.js";

export { AGENT_SEARCH_DEFAULT_LIMIT, DOC_PAGE_LIMIT };

/** Leave room for the MCP result wrapper as well as the page metadata. */
export const DOC_PAGE_OUTPUT_BYTES = 24 * 1024;

export type PagedTextReadResult = TextReadResult & {
  offset: number;
  nextOffset: number | null;
  totalLength: number;
  pagingHint: string;
};

/** Offsets use the same UTF-16 coordinates as marker splice offsets. */
export function projectDocPage(read: TextReadResult, offset = 0, limit = DOC_PAGE_LIMIT): DocResult<PagedTextReadResult> {
  const content = read.content;
  const splitsPair = (at: number): boolean =>
    at > 0 && at < content.length &&
    content.charCodeAt(at - 1) >= 0xd800 && content.charCodeAt(at - 1) <= 0xdbff &&
    content.charCodeAt(at) >= 0xdc00 && content.charCodeAt(at) <= 0xdfff;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > content.length ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > DOC_PAGE_LIMIT || splitsPair(offset)) {
    return { ok: false, error: { code: "bad_request", detail: "Use a valid UTF-16 offset (0 through totalLength, outside surrogate pairs) and a limit from 1 to 24576." } };
  }
  let end = Math.min(content.length, offset + limit);
  // Prefer shortening the page. A one-unit page beginning with a pair must
  // include both units to make progress, so it can exceed its limit by one.
  if (splitsPair(end)) end = end - 1 === offset ? end + 1 : end - 1;
  const pageAt = (pageEnd: number): PagedTextReadResult => ({
    ...read,
    content: content.slice(offset, pageEnd),
    markers: read.markers
      .filter((marker) => marker.spliceByteOffset >= offset &&
        (marker.spliceByteOffset < pageEnd || (pageEnd === content.length && marker.spliceByteOffset === pageEnd)))
      .map((marker) => ({ ...marker, spliceByteOffset: marker.spliceByteOffset - offset })),
    offset,
    nextOffset: pageEnd < content.length ? pageEnd : null,
    totalLength: content.length,
    pagingHint: "Partial document: follow nextOffset with the same limit until null. Offsets are UTF-16 code units; a surrogate pair may exceed limit by one. Pages may end early to bound output bytes. Reassemble all content before save_doc; versionId/contentHash describe the whole document. Restart at offset 0 if versionId changes.",
  });
  const fits = (page: PagedTextReadResult): boolean =>
    Buffer.byteLength(JSON.stringify(page), "utf8") <= DOC_PAGE_OUTPUT_BYTES;
  // A UTF-16 limit alone is unsafe: newlines, controls, and non-ASCII text
  // can serialize to several times as many tool-output bytes.
  const minimumEnd = Math.min(content.length, offset + (splitsPair(offset + 1) ? 2 : 1));
  if (end > offset && !fits(pageAt(end))) {
    if (!fits(pageAt(minimumEnd))) {
      return { ok: false, error: { code: "bad_request", detail: "A single character or its marker metadata exceeds the page output budget; read a section instead." } };
    }
    let low = minimumEnd;
    let high = end;
    while (low < high) {
      let middle = Math.ceil((low + high) / 2);
      if (splitsPair(middle)) middle--;
      if (middle <= low) break;
      if (fits(pageAt(middle))) low = middle;
      else high = middle - 1;
    }
    end = low;
  }
  return {
    ok: true,
    value: pageAt(end),
  };
}

// ---------------------------------------------------------------------------
// Compact orientation payloads (issue #999).
//
// The three calls an agent makes first (list_workspaces, list_docs,
// search_docs) cost more than the document it came to read, and most of the
// bytes carry nothing an agent acts on: a render-only sentence repeated per
// row, per-row file metadata the map answers better, 16-digit scores. These
// projections are the AGENT door's defaults — both the MCP door and the CLI,
// which calls the same tools — and `verbose: true` restores the full rows.
// The /v1 routes the web app reads are untouched: it renders writesNotice and
// sorts by modifiedAt, so trimming lives here, not in the shared decorators.
// ---------------------------------------------------------------------------


type CompactWorkspaceRow<T> = Omit<T, "writesNotice" | "preexistingGitDetected" | "looksLike"> & {
  writesNotice?: string;
  preexistingGitDetected?: true;
};

/**
 * Drop `writesNotice` (a render-only sentence, identical on every row),
 * `preexistingGitDetected` when false, and `looksLike`. `links` and
 * `linkRequests` stay as the host supplied them: their contract makes an
 * empty array a real "none" and absence "this host does not resolve them".
 * Every other field reads exactly as before.
 */
export function compactWorkspaceRow<T extends object>(row: T): CompactWorkspaceRow<T> {
  const {
    writesNotice: _notice,
    looksLike: _looksLike,
    preexistingGitDetected,
    ...rest
  } = row as T & { writesNotice?: unknown; looksLike?: unknown; preexistingGitDetected?: unknown };
  return {
    ...(rest as Omit<T, "writesNotice" | "preexistingGitDetected" | "looksLike">),
    ...(preexistingGitDetected === true ? { preexistingGitDetected: true as const } : {}),
  };
}

/** list_docs rows: `path`, plus `title` and `knowledge` where the host has them. */
export function compactDocListPage<P extends { docs: readonly object[]; nextCursor: string | null }>(page: P): {
  docs: { path: string; title?: string; knowledge?: unknown }[];
  nextCursor: string | null;
} {
  return {
    docs: page.docs.map((doc) => {
      const item = doc as { path: string; title?: unknown; knowledge?: unknown };
      return {
        path: item.path,
        ...(typeof item.title === "string" ? { title: item.title } : {}),
        ...(item.knowledge !== undefined ? { knowledge: item.knowledge } : {}),
      };
    }),
    nextCursor: page.nextCursor,
  };
}

const roundScore = (score: unknown): unknown =>
  typeof score === "number" && Number.isFinite(score) ? Math.round(score * 1000) / 1000 : score;

/**
 * search_docs: scores to 3 decimals, `offset`/`matchCount` dropped, and
 * `truncated` only when hits were actually cut. Every other response field
 * (`mode`, `indexing`, `reason`, `partial`, `notSearched`, …) passes through.
 */
export function compactSearchPage<P extends { hits: readonly object[]; truncated?: boolean }>(page: P): Omit<P, "hits" | "truncated"> & {
  hits: object[];
  truncated?: true;
} {
  const { hits, truncated, ...rest } = page;
  return {
    ...(rest as Omit<P, "hits" | "truncated">),
    // Key order is preserved (path, score, snippet), only the values change.
    hits: hits.map((hit) =>
      Object.fromEntries(
        Object.entries(hit)
          .filter(([key]) => key !== "offset" && key !== "matchCount")
          .map(([key, value]) => (key === "score" ? [key, roundScore(value)] : [key, value]))
      )
    ),
    ...(truncated === true ? { truncated: true as const } : {}),
  };
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/i;
const usableName = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && !ULID.test(value.trim());

/** Presentation only: no document reads and no access to a grant-hidden map. */
export async function presentWorkspaceList(list: WorkspaceSummary[], store: WorkspaceMapStore | undefined): Promise<(WorkspaceSummary & { unnamed?: true })[]> {
  return Promise.all(list.map(async (summary) => {
    let map: StoredWorkspaceMap | null = null;
    if (store !== undefined) {
      try { map = await store.load(summary.ws); }
      catch { increment("docs.map.load_failed"); }
    }
    const row = decorateWorkspaceSummary(summary, map);
    if (usableName(row.path)) return row;
    // Hosts currently carry their display name in path. Accept an explicit
    // displayName/name too if a future host supplies one, without inventing it.
    const named = row as WorkspaceSummary & { displayName?: unknown; name?: unknown };
    const title = row.entryDoc === undefined ? undefined : map?.docs[row.entryDoc]?.title;
    const path = [named.displayName, named.name, title].find(usableName) ?? "Unnamed workspace";
    return { ...row, path, unnamed: true as const };
  }));
}
