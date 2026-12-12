import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { isDocSurfacePath } from "./tip-snapshot-cache.js";

// ---------------------------------------------------------------------------
// Process-scope (workspace, tip) -> document blob oids (issue #513).
//
// The workspace map's cloud sweep needs a per-document change token, and the
// cloud listing has no `modifiedAt` — so, before #513, every
// `read_workspace_map` read every document through `read` and compared its
// `contentHash`. The git tree walk already knows each document's BLOB oid,
// which moves exactly when the stored bytes do; `BackendDocStore.listAll`
// hands it to the sweep, and an unchanged document is never read.
//
// Keyed like tip-snapshot-cache.ts and safe for the same reason: the HEAD is
// resolved live by the caller and only the tree walk's answer for THAT oid is
// cached. A git tree at a commit oid is immutable, so an entry can never be
// stale — a peer's write moves the ref and the next resolve misses. Eviction
// is a memory concern only: a bounded LRU by entry count (an entry is one
// path->oid map, ~100 bytes a document).
//
// The walk is the doc-surface shape (`isDocSurfacePath`) — the same filter as
// the snapshot the listing's paths come from, so the two can never disagree
// about which paths exist.
// ---------------------------------------------------------------------------

const MAX_ENTRIES = 64;

/** Insertion-ordered, so the first key is the least recently used. */
const entries = new Map<string, Promise<ReadonlyMap<string, string> | null>>();

/**
 * The doc-surface blob oids at `tip`, or `null` when the backend has no tree
 * walk to offer (`blobOids` is optional — test doubles and the local
 * adapters). A failed walk is not cached and reads as `null`: the caller
 * lists without the token, and the sweep falls back to reading the document,
 * which is slower and never wrong.
 */
export function readDocTipOids(
  backend: VersionBackend,
  workspaceId: string,
  tip: string
): Promise<ReadonlyMap<string, string> | null> {
  if (backend.blobOids === undefined) return Promise.resolve(null);
  const key = `${workspaceId}:${tip}`;
  const hit = entries.get(key);
  if (hit !== undefined) {
    entries.delete(key);
    entries.set(key, hit);
    return hit;
  }
  const loaded: Promise<ReadonlyMap<string, string> | null> = backend
    .blobOids(tip, { include: isDocSurfacePath })
    .then(
      (oids) => oids,
      () => {
        if (entries.get(key) === loaded) entries.delete(key);
        return null;
      }
    );
  entries.set(key, loaded);
  for (const oldest of entries.keys()) {
    if (entries.size <= MAX_ENTRIES) break;
    entries.delete(oldest);
  }
  return loaded;
}

/**
 * Issue #1708 (specs/self-serve-purge-design.md §4.5, S14): drop every cached
 * path -> oid map of a workspace. An erasure calls it on every instance: an
 * entry cached at a tip from before the document was deleted still names the
 * erased document's blob addresses (content hashes), and nothing else ever
 * drops it but the LRU. Unreachable through any door once the rows are gone;
 * this is so the hashes do not sit in memory either.
 */
export function evictTipOids(workspaceId: string): void {
  const prefix = `${workspaceId}:`;
  for (const key of [...entries.keys()]) {
    if (key.startsWith(prefix)) entries.delete(key);
  }
}

/** Test-only: drop everything, so process-scope state cannot leak across cases. */
export function resetTipOidCache(): void {
  entries.clear();
}
