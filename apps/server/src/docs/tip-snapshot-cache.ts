import { isKnownDocPath } from "@draftmesh/contracts";
import type { FileContent, VersionBackend } from "@draftmesh/engine/version/backend";
import { contentBytes, contentEquals, toFileContent } from "@draftmesh/engine/version/file-content";
import { increment } from "@draftmesh/platform/obs/metrics";
// ---------------------------------------------------------------------------
// Process-scope tip-snapshot cache for the cloud doc surface.
//
// `backend.snapshot` on the encrypting backend AES-GCM-decrypts every blob it
// materializes. BackendDocStore is constructed PER REQUEST, so its
// request-scoped memo made every request pay one tree decrypt — and the web
// client drains one `list` page per ~100 documents, so opening a workspace
// cost ~N/100 of them.
//
// The cache is keyed by `${workspaceId}:${headOid}:${shape}`, and the HEAD
// OID IS ALWAYS RESOLVED LIVE (a cheap `git.resolveRef`) before the lookup.
// That is what makes it multi-server safe: a peer instance's write moves the
// ref, the next head resolve sees the new oid, and the old entry is
// unreachable by construction. Eviction below is therefore a MEMORY concern,
// never a correctness one — a stale entry can only waste bytes, never be
// served.
//
// THE SHAPE IS PART OF THE KEY (issue #235). Two trees are cached per tip:
//
//   "docs" — the DOC-SURFACE tree: every `isKnownDocPath` file and nothing
//            else. Image assets (`.png`, …) have no format descriptor, so they
//            are never in it — they are served one blob at a time through
//            `backend.readFile`. This is what the doc store, the guest
//            surface and every other document reader share, and it is what
//            makes a workspace's read cost scale with its DOCUMENTS: the
//            DraftMesh Docs tree is ~56 MB of plaintext of which ~5 MB is
//            documents, and only the 5 MB is ever decrypted or held here.
//   "wire" — the FULL wire tree the pull path's snapshot arm must serve.
//
// Without the shape in the key, whichever consumer loaded first would decide
// what the entry held — a docs-shaped entry served to the wire arm would
// silently drop every asset from a device's first pull.
//
// Memory is bounded by BYTES, not entry count: one entry is a whole decrypted
// tree, so "32 entries" is not a bound. Entries larger than the entry cap are
// never retained (counted — `docs.tip_snapshot.over_cap` — so the #197 class
// is visible rather than silent), and the total is trimmed LRU-first to the
// total cap. Both caps are the host's to size (issue #489): the cloud host
// reads DRAFTMESH_TIP_CACHE_ENTRY_BYTES / DRAFTMESH_TIP_CACHE_TOTAL_BYTES and
// applies them once at boot through `setTipSnapshotCacheLimits`. The entry
// cap is a CLIFF — a workspace whose document plaintext is above it is
// rebuilt on every read — so it must sit above the largest workspace the box
// serves, and the total above a few of those.
//
// The cached value is the decrypted file map (not just `list`'s metadata):
// `searchDocs(mode:"text")` and `sweepMarkers` pull every document's content
// out of the same snapshot through the doc store's pinned sweep reader, so a
// metadata-only entry would just move the decrypt onto the sweep. A
// single-document `read` is ONE blob at the live head and never fills or
// consults this cache (issue #1039): keyed by tip, it misses after every
// commit, and a miss is the whole tree.
//
// WRITES WRITE THROUGH (issue #497). Evicting on every commit made every write
// cost a second full-tree decrypt on the next read. The two places the sync
// ref advances in this process — BackendDocStore's commit funnel and the
// /sync send-delta accept — now call `writeThroughTipSnapshots`, which seeds
// the NEW oid's entry from the old one plus the commit's own change (overlay
// semantics, the contract `backend.commit` already carries). And a rebuild
// that does happen (no prior entry, a peer's write, an over-cap tree) goes
// through the engine's blob-oid plaintext cache, so it decrypts only the
// blobs that changed.
// ---------------------------------------------------------------------------

/** A resolved sync-ref tip and its decrypted tree (of the requested shape). */
export interface TipSnapshot {
  tip: string;
  files: Record<string, FileContent>;
}

/** Which tree an entry holds — see the header. */
export type TipSnapshotShape = "docs" | "wire";

/**
 * The doc-surface tree predicate: every registered document format, which by
 * construction excludes image assets. ONE definition, shared by every reader
 * that materializes the "docs" shape — cached or not (the doc store's write
 * slice reads the same tree uncached inside its mutex) — so the two can never
 * disagree about what a document tree contains.
 */
export function isDocSurfacePath(path: string): boolean {
  return isKnownDocPath(path);
}

/**
 * The "docs" shape of `tip`, loaded through the cache. The ONE way to read a
 * document tree at a tip on the cloud host: the filter is applied here, so a
 * caller cannot accidentally materialize assets by passing its own loader.
 */
export function readDocTipSnapshot(
  backend: VersionBackend,
  workspaceId: string,
  tip: string
): Promise<TipSnapshot> {
  return withTipSnapshot(workspaceId, tip, "docs", async () => ({
    tip,
    files: await SHAPE_LOADERS.docs(backend, tip),
  }));
}

interface Entry {
  snapshot: Promise<TipSnapshot>;
  /** utf8 bytes of the resolved tree; 0 until the promise settles. */
  bytes: number;
}

/**
 * Default per-entry retention cap — a tree above this is served but never
 * held. 32 MiB until issue #489, which put ~2,000 docs at the real 16 KB
 * average over the cliff.
 */
export const DEFAULT_TIP_CACHE_ENTRY_BYTES = 128 * 1024 * 1024;

/**
 * Default total retained plaintext across all workspaces (96 MiB until issue
 * #489). The low end of the audit's 256–512 MiB range on purpose: the same
 * default runs on the 2 GB dev droplet, whose derived heap is ~1 GB. A bigger
 * box raises it through DRAFTMESH_TIP_CACHE_TOTAL_BYTES.
 */
export const DEFAULT_TIP_CACHE_TOTAL_BYTES = 256 * 1024 * 1024;

let maxEntryBytes = DEFAULT_TIP_CACHE_ENTRY_BYTES;
let maxTotalBytes = DEFAULT_TIP_CACHE_TOTAL_BYTES;

/** Insertion-ordered, so the first key is the least recently used. */
const entries = new Map<string, Entry>();
let totalBytes = 0;

/** The two byte caps; an omitted field keeps its default. */
export interface TipSnapshotCacheLimits {
  entryBytes?: number;
  totalBytes?: number;
}

/**
 * Set the byte caps (omitted → defaults) — once at boot on the cloud host
 * (issue #489), or by a test, which calls it again with no argument to
 * restore the defaults. Throws on a non-positive or non-integer cap, and on an
 * entry cap above the total: an entry between the two would be admitted, then
 * `trim()` would evict every other entry before finally dropping it, so each
 * load of that workspace would flush the whole cache.
 *
 * Lowering a cap applies to entries already held — anything above the new
 * entry cap is dropped, then the total is trimmed — so the call never leaves
 * the cache holding more than it now allows.
 */
export function setTipSnapshotCacheLimits(limits?: TipSnapshotCacheLimits): void {
  const entryCap = limits?.entryBytes ?? DEFAULT_TIP_CACHE_ENTRY_BYTES;
  const totalCap = limits?.totalBytes ?? DEFAULT_TIP_CACHE_TOTAL_BYTES;
  for (const [name, value] of [
    ["entryBytes", entryCap],
    ["totalBytes", totalCap],
  ] as const) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`tip-snapshot cache: ${name} must be a positive integer, got ${value}`);
    }
  }
  if (entryCap > totalCap) {
    throw new Error(`tip-snapshot cache: entryBytes (${entryCap}) must not exceed totalBytes (${totalCap})`);
  }
  maxEntryBytes = entryCap;
  maxTotalBytes = totalCap;
  for (const [key, entry] of [...entries]) {
    if (entry.bytes > maxEntryBytes) drop(key);
  }
  trim();
}

/** The caps in force — what the boot log reports. */
export function tipSnapshotCacheLimits(): Required<TipSnapshotCacheLimits> {
  return { entryBytes: maxEntryBytes, totalBytes: maxTotalBytes };
}

function keyFor(workspaceId: string, headOid: string, shape: TipSnapshotShape): string {
  return `${workspaceId}:${headOid}:${shape}`;
}

function drop(key: string): void {
  const entry = entries.get(key);
  if (entry === undefined) return;
  entries.delete(key);
  totalBytes -= entry.bytes;
}

function trim(): void {
  for (const key of entries.keys()) {
    if (totalBytes <= maxTotalBytes) return;
    drop(key);
  }
}

function sizeOf(files: Record<string, FileContent>): number {
  let bytes = 0;
  for (const [path, content] of Object.entries(files)) {
    bytes +=
      Buffer.byteLength(path, "utf8") +
      (typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength);
  }
  return bytes;
}

/**
 * Return the cached snapshot for (workspace, head oid, shape), loading it with
 * `load` on a miss. `load` MUST produce the tree the shape names — for "docs"
 * go through `readDocTipSnapshot` rather than calling this directly.
 *
 * The PROMISE is cached, not the value, so concurrent readers (the web
 * client's page drain) share a single decrypt instead of racing several. A
 * rejected load is dropped so a transient failure is never cached.
 */
export function withTipSnapshot(
  workspaceId: string,
  headOid: string,
  shape: TipSnapshotShape,
  load: () => Promise<TipSnapshot>
): Promise<TipSnapshot> {
  const key = keyFor(workspaceId, headOid, shape);
  const hit = entries.get(key);
  if (hit !== undefined) {
    // Refresh LRU position.
    entries.delete(key);
    entries.set(key, hit);
    return hit.snapshot;
  }

  return insert(key, shape, load());
}

/**
 * Insert `snapshot` under `key` and account for it once it settles — the one
 * path both a load and a write-through seed take, so the byte cap, the
 * over-cap rule and the drop-on-reject rule cannot differ between them.
 */
function insert(key: string, shape: TipSnapshotShape, snapshot: Promise<TipSnapshot>): Promise<TipSnapshot> {
  const entry: Entry = { snapshot, bytes: 0 };
  entries.set(key, entry);

  void entry.snapshot.then(
    (value) => {
      // Only account for the entry if it is still the one we inserted — an
      // eviction between insert and resolve must not resurrect it.
      if (entries.get(key) !== entry) return;
      const bytes = sizeOf(value.files);
      if (bytes > maxEntryBytes) {
        // Served, never held: the next request at this tip decrypts again.
        // Counted so a workspace living above the cap shows up in the
        // metrics rather than only as latency (issue #197 / #235).
        // Shape in the NAME, not a tag: `increment`'s tag object is
        // last-write-wins per counter name, which would report only whichever
        // shape over-capped most recently.
        increment(`docs.tip_snapshot.over_cap.${shape}`);
        entries.delete(key);
        return;
      }
      entry.bytes = bytes;
      totalBytes += bytes;
      trim();
    },
    () => {
      if (entries.get(key) === entry) drop(key);
    }
  );

  return entry.snapshot;
}

/** Which files each shape holds — the predicate a write-through filters by. */
const SHAPE_INCLUDES: Record<TipSnapshotShape, (path: string) => boolean> = {
  docs: isDocSurfacePath,
  // The wire arm's loader is an UNFILTERED snapshot.
  wire: () => true,
};

/**
 * How each shape's tree is materialized from git — `readDocTipSnapshot` and
 * the /sync wire arm load exactly these, and a write-through whose seed fails
 * validation after a reader has already latched on falls back to them.
 */
const SHAPE_LOADERS: Record<
  TipSnapshotShape,
  (backend: VersionBackend, tip: string) => Promise<Record<string, FileContent>>
> = {
  // `plaintextCache` (issue #497): unchanged document blobs come out of the
  // engine's process-wide (key, blob oid) cache instead of being inflated
  // and decrypted again. Opt-in so the wire arm's assets never flush it.
  docs: (backend, tip) => backend.snapshot(tip, { include: isDocSurfacePath, plaintextCache: true }),
  wire: (backend, tip) => backend.snapshot(tip),
};

/** One commit's change, as the committer handed it to `backend.commit`. */
export interface TipAdvance {
  /** The tip read inside the critical section — the commit's intended parent. */
  fromTip: string | null;
  /** The commit `backend.commit` just returned. */
  toTip: string;
  /** `CommitInput.files`: every path written, with the content written. */
  written: Record<string, FileContent>;
  /** `CommitInput.deletePaths`. */
  deletePaths?: readonly string[];
}

/**
 * The sync ref just advanced `fromTip` → `toTip` in this process: seed
 * `toTip`'s entries from `fromTip`'s instead of throwing the tree away (issue
 * #497), then drop every other entry for the workspace (the memory role the
 * plain evict had — those oids are no longer head).
 *
 * The seed is `old − deletePaths + canonical(written ∩ shape)`, which is
 * byte-identical to a fresh snapshot of `toTip` because `backend.commit` is an
 * overlay (every other path carried forward untouched):
 *   - `canonical` is `toFileContent(contentBytes(v))`, the representation a
 *     fresh read yields — a string with a lone surrogate or bytes that happen
 *     to be valid UTF-8 are seeded exactly as a snapshot would return them;
 *   - `∩ shape`: an image written through the save door never enters "docs";
 *   - chained on the old entry's PROMISE, so an in-flight load is reused, and
 *     the old map is never mutated (concurrent readers may hold it).
 *
 * THE ENTRY EXISTS BEFORE THE FIRST AWAIT (issue #984). The ref has already
 * moved when this runs, so a reader that resolves `toTip` while the checks
 * below are in flight must find the entry, not miss and start a full rebuild
 * of its own. So `toTip`'s entry is inserted synchronously, and everything
 * this used to decide before inserting is decided INSIDE its promise: when the
 * checks pass it resolves to the seed; when they fail it resolves to a fresh
 * load from git at `toTip`. Either way the entry is `toTip`'s true tree — a
 * reader can never be served the seed of a commit the checks refused.
 *
 * PARENT GUARD: the seed is used only when `toTip`'s parent IS `fromTip`. If a
 * peer server moved the ref between our head resolve and our commit, the new
 * tree also carries the peer's change, which `fromTip`'s entry cannot know —
 * so that case loads fresh. (The in-process mutex makes it impossible on one
 * server; the guard is what keeps the header's multi-server claim true.) An
 * entry already cached under `toTip` — a concurrent reader loaded it — is
 * kept, never overwritten.
 *
 * GIT IS THE WITNESS, NOT THE INPUT (issue #497, round-1 S1/S2). `written`
 * and `deletePaths` are what the committer ASKED for; the commit git made can
 * differ — a caller's `notes\\x.md` is stored under `notes/x.md`, and a
 * persistent index left dirty by an earlier failed commit drops a path the
 * input never named. A seed built from the input would then serve a tree git
 * does not hold (a phantom doc, or one that 412s on every save) for as long as
 * the entry lives. So before seeding, `backend.diff(fromTip, toTip)` — a tree
 * walk, no blob decryption — must report exactly the paths the seed changes:
 *   - a git-changed path the input never named → no seed (a fresh load);
 *   - per shape, once the old tree is in hand, the set of shape paths whose
 *     content the seed changes must EQUAL git's changed shape paths (this
 *     catches a spelling git rewrote onto an unchanged path). On a mismatch
 *     the entry loads fresh from git instead.
 *
 * NEVER THROWS and never rejects for a reason of its own: the commit has
 * already landed, and a cache failure must not fail the write. A check that
 * throws (the diff included) degrades to the fresh load; a fresh load that
 * itself fails rejects the entry's promise, which drops it like any failed
 * load.
 */
export async function writeThroughTipSnapshots(
  backend: VersionBackend,
  workspaceId: string,
  advance: TipAdvance
): Promise<void> {
  const keep = new Set<string>();
  const { fromTip, toTip } = advance;
  try {
    const shapes = (Object.keys(SHAPE_INCLUDES) as TipSnapshotShape[]).filter(
      (shape) => fromTip !== null && entries.has(keyFor(workspaceId, fromTip, shape))
    );
    if (fromTip !== null && shapes.length > 0) {
      // Both shapes share one parent check and one diff, started only if a
      // shape actually seeds. Never rejects: any failure is "do not seed".
      let checks: Promise<Map<string, GitChange> | null> | null = null;
      const changedInGit = (): Promise<Map<string, GitChange> | null> =>
        (checks ??= (async () =>
          (await backend.parentOf(toTip)) === fromTip
            ? // Validation: every path git changed must be one the input
              // named. A dirty index's extra deletion fails here (S2).
              await gitChangedNamedOnly(backend, fromTip, toTip, advance)
            : null)().catch(() => null));
      const deletes = new Set(advance.deletePaths ?? []);
      const canonical: Record<string, FileContent> = {};
      for (const [path, content] of Object.entries(advance.written)) {
        canonical[path] = toFileContent(contentBytes(content));
      }
      const named = [...new Set([...Object.keys(canonical), ...deletes])];
      for (const shape of shapes) {
        const nextKey = keyFor(workspaceId, toTip, shape);
        keep.add(nextKey);
        if (entries.has(nextKey)) continue;
        const prev = entries.get(keyFor(workspaceId, fromTip, shape))!;
        const include = SHAPE_INCLUDES[shape];
        const fresh = async (): Promise<TipSnapshot> => ({
          tip: toTip,
          files: await SHAPE_LOADERS[shape](backend, toTip),
        });
        insert(
          nextKey,
          shape,
          (async (): Promise<TipSnapshot> => {
            const changed = await changedInGit();
            if (changed === null) return fresh();
            let old: TipSnapshot;
            try {
              old = await prev.snapshot;
            } catch {
              return fresh();
            }
            const files: Record<string, FileContent> = {};
            for (const [path, content] of Object.entries(old.files)) {
              if (!deletes.has(path)) files[path] = content;
            }
            for (const [path, content] of Object.entries(canonical)) {
              if (include(path)) files[path] = content;
            }
            // Only a named path can differ between `old` and the seed, and
            // every one the seed changes git must have changed too.
            const seedChanged = new Set(
              named.filter((path) => include(path) && !contentEquals(old.files[path], files[path]))
            );
            // The converse, with one allowance: the encrypting backend's
            // random IV makes a byte-identical rewrite a new blob oid, so git
            // reports "modified" for a named path whose plaintext the seed
            // (rightly) left alone — present on both sides, same bytes.
            const agrees =
              [...seedChanged].every((path) => changed.has(path)) &&
              [...changed.entries()].every(
                ([path, status]) =>
                  !include(path) ||
                  seedChanged.has(path) ||
                  (status === "modified" && Object.hasOwn(old.files, path) && Object.hasOwn(files, path))
              );
            if (!agrees) {
              // The seed is not the commit git made (e.g. a caller's
              // backslash spelling, round-1 S1): load the real tree.
              increment(`docs.tip_snapshot.write_through_mismatch.${shape}`);
              return fresh();
            }
            return { tip: toTip, files };
          })()
        );
        increment(`docs.tip_snapshot.write_through.${shape}`);
      }
    }
    // Entries a concurrent reader already loaded under the new head stay.
    for (const shape of Object.keys(SHAPE_INCLUDES) as TipSnapshotShape[]) {
      if (entries.has(keyFor(workspaceId, toTip, shape))) keep.add(keyFor(workspaceId, toTip, shape));
    }
  } catch {
    keep.clear();
  }
  const prefix = `${workspaceId}:`;
  for (const key of [...entries.keys()]) {
    if (key.startsWith(prefix) && !keep.has(key)) drop(key);
  }
}

type GitChange = "added" | "modified" | "deleted";

/**
 * The paths git changed between `fromTip` and `toTip` (`backend.diff` — a
 * tree walk, no decryption), or null when git changed a path the advance
 * never named (written or deleted): the input then does not describe the
 * commit, and the caller must not seed from it (issue #497, round-1 S2).
 */
async function gitChangedNamedOnly(
  backend: VersionBackend,
  fromTip: string,
  toTip: string,
  advance: TipAdvance
): Promise<Map<string, GitChange> | null> {
  const named = new Set([...Object.keys(advance.written), ...(advance.deletePaths ?? [])]);
  const changed = new Map<string, GitChange>();
  for (const row of await backend.diff(fromTip, toTip)) changed.set(row.path, row.status);
  for (const path of changed.keys()) {
    if (!named.has(path)) {
      increment("docs.tip_snapshot.write_through_mismatch");
      return null;
    }
  }
  return changed;
}

/**
 * Drop every cached snapshot for a workspace.
 *
 * The commit paths now write through instead (`writeThroughTipSnapshots`,
 * issue #497); this stays for a caller that cannot describe its change. The
 * entries it drops are unreachable once their oid is no longer head, so this
 * only ever releases memory.
 */
export function evictTipSnapshots(workspaceId: string): void {
  const prefix = `${workspaceId}:`;
  for (const key of [...entries.keys()]) {
    if (key.startsWith(prefix)) drop(key);
  }
}

/** Test-only: drop everything, so process-scope state cannot leak across cases. */
export function resetTipSnapshotCache(): void {
  entries.clear();
  totalBytes = 0;
}
