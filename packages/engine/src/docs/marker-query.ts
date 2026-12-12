// ---------------------------------------------------------------------------
// Cross-doc marker query (threaded-replies spec 2026-07-04), lifted from the
// daemon's docs/query.ts (CWEB-004) so both DocStore implementations share
// one matcher + sweep — the daemon module delegates here.
//
// Scans every markdown document in the workspace and returns markers matching
// the given filters. No pagination pre-launch — full workspace scan is
// acceptable at current scale (revisit at launch planning).
//
// Matching is principalId-first. Name fallback applies ONLY when the filter is
// "me" (resolved to the calling principal) and the stored ref has no
// principalId — an explicit principalId filter cannot match a name-only ref.
// The name rule itself is `nameAddressesDisplayName` (./principal-match.ts); read it before
// changing either. Mentions match against the envelope AND all reply mentions.
// ---------------------------------------------------------------------------

import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import { formatDescriptorForPath } from "@draftmesh/contracts";
import { increment } from "@draftmesh/platform/obs/metrics";
import { enumerateAllDocs } from "./doc-store.js";
import type {
  DocSweepEnumeration,
  DocResult,
  MarkersQueryItem,
  MarkersQueryPage,
  MarkersQueryParams,
  ReadResult,
} from "./doc-store.js";
import { derivedFor, openSweepReads, sweepAborted, sweepYielder } from "./sweep-reads.js";
import type { SweepReadSeam } from "./sweep-reads.js";
import { refMatchesFilter } from "./principal-match.js";
import type { MatchPrincipal } from "./principal-match.js";

// The matching rule lives in ./principal-match.ts (browser-safe); re-exported
// so every server caller keeps importing it from here.
export {
  nameAddressesDisplayName,
  refMatchesFilter,
  refMatchesPrincipal,
  refMatchesStamp,
} from "./principal-match.js";
export type { MatchPrincipal } from "./principal-match.js";

/**
 * Issue #1176: per explicit filter, every OTHER id the host knows the person
 * or agent that filter NAMES by (a WorkOS id and a principal ROW id; an
 * agent's registry id and its principal id). Keyed on the named id, never the
 * caller. Filtering only — it narrows what the caller can already read.
 */
export interface MarkerFilterPeers {
  assignedTo?: readonly string[];
  mentions?: readonly string[];
}

/** Resolve one explicit filter id to its peers (the other ids of that principal). */
export type FilterPeerResolver = (id: string) => Promise<readonly string[]>;

export function markerMatches(
  m: Annotation,
  q: MarkersQueryParams,
  principal: MatchPrincipal,
  peers?: MarkerFilterPeers
): boolean {
  if (q.status !== undefined && m.status !== q.status) return false;
  if (q.type !== undefined && m.type !== q.type) return false;
  if (q.assignedTo !== undefined) {
    if (
      m.assignedTo === undefined ||
      !refMatchesFilter(m.assignedTo, q.assignedTo, principal, peers?.assignedTo)
    ) {
      return false;
    }
  }
  if (q.mentions !== undefined) {
    const filter = q.mentions;
    const allRefs: PrincipalRef[] = [
      ...(m.mentions ?? []),
      ...m.replies.flatMap((r) => r.mentions ?? []),
    ];
    const mentionPeers = peers?.mentions;
    if (!allRefs.some((ref) => refMatchesFilter(ref, filter, principal, mentionPeers))) return false;
  }
  return true;
}

/** The implementation's own list + doc read, which the sweep drives. */
export interface MarkerSweepSource extends DocSweepEnumeration {
  read(path: string): Promise<DocResult<ReadResult>>;
  /** Issue #506: the host's pinned-read seam, honored per ./sweep-reads.ts. */
  sweepReads?: SweepReadSeam;
}

export interface MarkerSweepOptions {
  /** The request closed (issue #506): stop at the next document. */
  signal?: AbortSignal;
  /** Issue #1176: peers of each explicit filter id (see `resolveFilterPeers`). */
  filterPeers?: MarkerFilterPeers;
  /** Name the workspace version the sweep read on the page (`MarkersQueryPage.versionId`). */
  withVersionId?: true;
  /**
   * The workspace HEAD the caller read BEFORE choosing what to enumerate (a
   * marker-index candidate query, a listing). The page's version for a sweep
   * whose reader pins no HEAD of its own — see `MarkersQueryPage.versionId`
   * for why it must never be newer than the enumeration.
   */
  seedVersionId?: string;
}

/**
 * Issue #1176: resolve the peers of each EXPLICIT filter id through the host's
 * resolver. "me" and absent filters are skipped ("me" already means the caller
 * under any of their ids). One id named by both filters is resolved once. A
 * resolver failure is counted and that key omitted, so the filter degrades to
 * the exact match it always was — this never throws. Empty results are
 * dropped; `undefined` when nothing survives.
 */
export async function resolveFilterPeers(
  q: MarkersQueryParams,
  resolve: FilterPeerResolver | undefined
): Promise<MarkerFilterPeers | undefined> {
  if (resolve === undefined) return undefined;
  const explicit = (f: string | undefined): f is string => f !== undefined && f !== "me";
  if (!explicit(q.assignedTo) && !explicit(q.mentions)) return undefined;
  const memo = new Map<string, Promise<readonly string[] | undefined>>();
  const lookup = (id: string): Promise<readonly string[] | undefined> => {
    let pending = memo.get(id);
    if (pending === undefined) {
      pending = (async () => {
        try {
          return await resolve(id);
        } catch {
          increment("markers.query.peer_lookup_error");
          return undefined;
        }
      })();
      memo.set(id, pending);
    }
    return pending;
  };
  const out: MarkerFilterPeers = {};
  if (explicit(q.assignedTo)) {
    const peers = await lookup(q.assignedTo);
    if (peers !== undefined && peers.length > 0) out.assignedTo = peers;
  }
  if (explicit(q.mentions)) {
    const peers = await lookup(q.mentions);
    if (peers !== undefined && peers.length > 0) out.mentions = peers;
  }
  return out.assignedTo !== undefined || out.mentions !== undefined ? out : undefined;
}

/** Retained-size estimate for one document's cached annotations. */
function markersBytes(markers: readonly Annotation[]): number {
  return markers.length === 0 ? 16 : JSON.stringify(markers).length * 2;
}

/**
 * Full-workspace marker sweep over an implementation's own list/read: page
 * through every document, parse each one's markers (via the shared read
 * path), and keep the ones matching the filters. An unreadable doc (e.g.
 * payload_too_large) is skipped, never a sweep failure.
 *
 * Issue #506: HEAD is resolved ONCE per sweep where the host offers the
 * pinned seam, and a document's parsed markers are cached by its content
 * address (`derivedFor`) — an unchanged document is never re-parsed. The
 * payload is identical either way: the cached annotations are what
 * `read().markers` answered for those exact bytes, and each matched marker is
 * handed out as a CLONE so no caller can edit the shared entry.
 */
export async function sweepMarkers(
  source: MarkerSweepSource,
  query: MarkersQueryParams,
  principal: MatchPrincipal,
  opts?: MarkerSweepOptions
): Promise<DocResult<MarkersQueryPage>> {
  // A function, not a narrowed property read: the flag flips across the
  // awaits below, which TypeScript's narrowing of `signal.aborted` cannot see.
  const aborted = (): boolean => opts?.signal?.aborted === true;
  if (aborted()) return sweepAborted();
  const items: MarkersQueryItem[] = [];
  const opened = await openSweepReads(source);
  const { reader } = opened;
  const all =
    opened.listAll !== undefined ? await opened.listAll() : await enumerateAllDocs(source, 500);
  if (!all.ok) return all;
  // #1642: a pinned `load` never leaves the microtask queue, and a cold
  // document's derivation can be a whole-document block parse — yield between
  // documents so the sweep stalls the loop for one document, not all of them.
  const yieldLoop = sweepYielder();
  // THE INVARIANT (`read_inbox`'s watermark): the version named on the page is
  // never newer than the state the sweep enumerated and read. A pinned reader
  // names the one HEAD its listing and every load come from; otherwise only a
  // HEAD the caller read BEFORE enumerating may be named. A per-document
  // read's version is never used: it is the head AFTER the enumeration, and a
  // document that gained a matching marker in between would sit behind the
  // watermark without ever having been read.
  const versionId: string | undefined = reader.versionId ?? opts?.seedVersionId;
  let skipped = 0;
  for (const doc of all.value) {
    await yieldLoop();
    // Checked per document (issue #506): a closed request stops paying for
    // reads nobody will see. Nothing partial escapes — the result is dropped.
    if (aborted()) return sweepAborted();
    // Binary-format docs never carry markers (issue #139) — skipped by
    // descriptor, before the read, so the sweep never pays for their bytes.
    if (formatDescriptorForPath(doc.path)?.encoding === "binary") continue;
    const loaded = await reader.load(doc.path);
    if (!loaded.ok) {
      // Unreadable doc (e.g. payload_too_large) — skip, don't fail the sweep.
      increment("markers.query.doc_skipped");
      skipped += 1;
      continue;
    }
    if (loaded.value.text === null) continue;
    const sweepDoc = loaded.value;
    // The earliest version read: a document changed since then is refused as
    // stale on a write based on it, never silently written over.
    const derived = derivedFor<{ markers: readonly Annotation[]; contentHash: string }>(
      "markers",
      reader.scope,
      doc.path,
      sweepDoc.key,
      () => {
        const read = sweepDoc.read();
        const parsed = read.encoding === "text" ? read.markers : [];
        const contentHash = read.contentHash;
        return {
          value: { markers: parsed, contentHash },
          bytes: markersBytes(parsed) + contentHash.length * 2,
        };
      }
    );
    const cached = sweepDoc.key !== undefined && reader.scope !== "";
    for (const marker of derived.markers) {
      if (markerMatches(marker, query, principal, opts?.filterPeers)) {
        const item: MarkersQueryItem = {
          docPath: doc.path,
          marker: cached ? structuredClone(marker) : marker,
        };
        const payload = marker.payload as unknown;
        if (marker.type === "approval" && payload !== null && typeof payload === "object") {
          const pinnedHash = (payload as Record<string, unknown>)["contentHash"];
          if (typeof pinnedHash === "string" && pinnedHash !== "") {
            item.stale = pinnedHash !== derived.contentHash;
          }
        }
        items.push(item);
      }
    }
  }

  increment("markers.query");
  return {
    ok: true,
    value: {
      items,
      ...(opts?.withVersionId === true && versionId !== undefined ? { versionId } : {}),
      ...(opts?.withVersionId === true && skipped > 0 ? { skippedDocs: skipped } : {}),
    },
  };
}
