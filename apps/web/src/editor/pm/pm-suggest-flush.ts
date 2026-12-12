// Phase 2b: the suggest-capture flush pipeline. Bridges pm-suggest-regions.ts's
// flush TRIGGER (when a pending region should flush) and pm-suggest-payload
// .ts's PURE snapshot (what to POST) to the actual network submission —
// snapshot-all-before-first-POST, then sequential POSTs through the existing
// marker-op pipeline, with a re-projection guard so a whole-doc re-parse can
// never silently discard a pending region no snapshot ever captured.
//
// Worst concurrency outcome by design: a visible orphaned card, never silent
// loss. `handleFlush` snapshots EVERY region synchronously, before returning
// — that's what makes the pre-adopt trigger (pm-editor.tsx's source-change
// re-projection effect calls `requestFullFlush(view, "pre-adopt")` BEFORE
// dispatching the replaceWith that wipes every suggestIns/suggestDel mark)
// lossless: the descriptors already exist by the time the marks vanish, even
// though the POSTs themselves finish asynchronously afterward.
//
// Duplicate-marker fix (Phase 2b QA): dedupe against the QUEUE alone isn't
// enough — a redundant flush trigger firing AFTER a descriptor's own submit
// already succeeded, but BEFORE adoption re-projects the doc (the region's
// marks are still live in that gap), would re-snapshot the identical content
// and enqueue a second, indistinguishable descriptor once the queue no
// longer holds the first one to dedupe against. `createSuggestFlushController`
// now also retains a `submitted` memory of already-POSTed descriptors,
// invalidated per-entry the moment the projection it was captured against
// (`getParse().source`) changes — see its own doc comment for the full
// reasoning.
//
// Pure module: no EditorView import, no timers. The caller (document-view.tsx)
// owns `getParse`/`submit`/`onPostingChange` and the view-level
// `clearScheduledFlushes(view)` call on failure (see this file's own
// `handleFlush` doc comment for why that's not done here).
import type { Node as PMNode, Schema } from "@tiptap/pm/model";

import { safeEmit, type Telemetry } from "../../connection/telemetry";
import type { ParseResult } from "./md-to-pm";
import { snapshotRegion, type SuggestPayloadDescriptor } from "./pm-suggest-payload";
import { scanPendingRegions, type PendingRegion, type SuggestFlushCause } from "./pm-suggest-regions";

/**
 * Outcome of one descriptor's submit. `"adopted"` means the POST succeeded
 * server-side AND its adoption has actually landed (`baseRef` advanced to
 * the op's own returned versionId) before this resolves. `"adopt-timeout"`
 * means the POST still succeeded server-side — the marker EXISTS on the
 * daemon — but the bounded wait for adoption to land expired: the drain's
 * dedupe memory (`submitted`) must treat this exactly like `"adopted"` (the
 * descriptor must never be re-POSTed), but the base is now stale for any
 * FURTHER descriptor in this same drain, so the drain stops and retains the
 * rest for a later `resumeDrain()`/flush to re-attempt against a fresh base.
 * Rejection (this is a `Promise`, not a result type) is reserved for the
 * POST itself failing — see `SuggestFlushSubmit`'s own doc comment.
 */
export type SuggestSubmitOutcome = "adopted" | "adopt-timeout";

/**
 * POST one descriptor through the existing marker-op pipeline (document-view
 * .tsx binds this to `submitSuggestion(store, ws, path, {quote: d.anchor,
 * spliceByteOffset: d.spliceByteOffset}, payloadFromDescriptor(d), "",
 * baseVersionId, [], "typeover")`).
 *
 * The binding contract has TWO halves, both required:
 *
 * (1) Reject-on-POST-failure. `MarkerOpStore.submit()` itself NEVER rejects
 * (every failure branch — network error, 412, 400/404/413, malformed
 * response — resolves the promise after transitioning the store's own state;
 * see marker-op-store.ts's module doc comment and its `doSubmit`/`submit`
 * implementation). A `submitSuggestion(...)` call therefore cannot be handed
 * to this type AS-IS — the binding must await it and then inspect
 * `store.getState()`, throwing when the resulting status is anything other
 * than `"succeeded"`, so THIS controller's reject-on-failure contract (which
 * is what makes the drain stop and retain the remaining queue — see
 * `createSuggestFlushController`'s doc comment) is actually satisfied.
 *
 * (2) Resolve `"adopted"` ONLY after the op's adoption has actually landed
 * (or `"adopt-timeout"` after a bounded wait) — a binding that resolves the
 * instant the store reports success, before adoption advances the base,
 * reintroduces the exact batch-self-412 silent loss this pipeline exists to
 * prevent (the drain's NEXT descriptor would immediately POST against the
 * now-stale pre-adopt base). See `SuggestSubmitOutcome`'s own doc comment for
 * the two outcomes' distinct dedupe/drain implications.
 */
export interface SuggestFlushSubmit {
  (descriptor: SuggestPayloadDescriptor): Promise<SuggestSubmitOutcome>;
}

export interface SuggestFlushControllerOptions {
  /**
   * #1172 Unit 4: `schema` is the flushing doc's own. Edit and Suggest no
   * longer share one schema (Edit has table nodes), so a trailing flush must
   * parse against the editor its regions came from, never the one now live.
   */
  getParse(schema?: Schema): ParseResult;
  submit: SuggestFlushSubmit;
  telemetry?: Telemetry;
  /** Editor-lock signal for the mount story (true while POSTs are in flight). */
  onPostingChange?(posting: boolean): void;
  /**
   * #1172 Unit 5: called after every flush that saw at least one region —
   * with the reason the first refused region (a table cell no table-safe
   * quote can anchor, see `SuggestSnapshotRefusal`) was not submitted, or
   * null when nothing was refused. The refused region's marks stay in the
   * editor; the caller shows the reason so the person can comment instead.
   */
  onRefused?(reason: string | null): void;
}

export interface SuggestFlushController {
  /** The onSuggestFlush handler: snapshots ALL regions synchronously (before returning), then runs the sequential POSTs asynchronously. */
  handleFlush(regions: PendingRegion[], cause: SuggestFlushCause, doc: PMNode): void;
  /** True when `doc` still carries pending regions that were NOT captured by the most recent snapshot pass — the re-projection guard predicate. */
  hasUnsnapshotPending(doc: PMNode): boolean;
  /** In-flight/queued state for tests + the later lock wiring. */
  readonly posting: boolean;
  /**
   * Re-attempt a retained queue (left behind by a failed submit or an
   * `"adopt-timeout"` outcome) — a no-op when the queue is empty or a drain
   * is already running. Wired by document-view.tsx to adoption landings, so
   * a queue stranded after its own regions' marks were wiped by that same
   * adoption becomes reachable again (a flush trigger can't revive it — it
   * early-returns with nothing new to snapshot).
   */
  resumeDrain(): void;
  /**
   * Remove and return every queued descriptor that is NOT currently in
   * flight (when a drain is running, `queue[0]` is the in-flight head and is
   * left alone). Used for the doc-switch/unmount handoff to detached
   * completion (`suggest-detached-complete.ts`) — the descriptors this
   * returns are POSTed out-of-band against the document they came from,
   * since this controller's session (and the document it was bound to) is
   * ending.
   */
  takeRetained(): SuggestPayloadDescriptor[];
  /** Number of queued (not-yet-POSTed) descriptors. */
  readonly queuedCount: number;
  /**
   * #1172 Unit 5: true when `doc` carries a pending region the most recent
   * snapshot pass did NOT refuse — unsaved work a flush could still submit.
   * A refused region is not: it will never be POSTed as it stands, so it
   * must not hold a navigation or a tab close hostage (the person was told
   * why, and leaving simply drops it).
   */
  hasSubmittablePending(doc: PMNode): boolean;
}

/** Pure mapping from a `SuggestPayloadDescriptor`'s op to the wire-shaped suggestion payload `MarkerOpStore`'s `addSuggestion` op expects. */
export function payloadFromDescriptor(
  d: SuggestPayloadDescriptor
): { op: "replace"; replacement: string } | { op: "delete" } | { op: "insert"; replacement: string } {
  if (d.op === "delete") return { op: "delete" };
  return { op: d.op, replacement: d.replacement ?? "" };
}

/** Exact-value equality over the wire-relevant fields of two descriptors — used to dedupe a re-fired full-flush against entries still queued (not yet POSTed) or already submitted (see `submitted` memory below). */
function descriptorsEqual(a: SuggestPayloadDescriptor, b: SuggestPayloadDescriptor): boolean {
  return (
    a.op === b.op &&
    a.anchor === b.anchor &&
    a.replacement === b.replacement &&
    a.spliceByteOffset === b.spliceByteOffset
  );
}

/**
 * A descriptor that was successfully POSTed, tagged with `getParse().source`
 * as it stood at the moment its region was snapshotted — the projection this
 * descriptor is only valid to dedupe against. See `queue`/`submitted`'s doc
 * comment on `createSuggestFlushController` for why this pairing matters.
 */
interface SubmittedEntry {
  descriptor: SuggestPayloadDescriptor;
  source: string;
}

export function createSuggestFlushController(opts: SuggestFlushControllerOptions): SuggestFlushController {
  let lastSnapshotDoc: PMNode | null = null;
  // #1172 Unit 5: the regions the most recent snapshot pass refused, by
  // position in `lastSnapshotDoc`. Replaced wholesale on every flush, so a
  // region that becomes anchorable (the person shortened a repeated row,
  // say) is simply not refused next time.
  let refusedKeys = new Set<string>();
  const regionKey = (r: PendingRegion): string => `${r.blockIndex}:${r.from}:${r.to}`;
  // Entries not yet POSTed (or mid-POST — the head of this array). Paired
  // with the source they were snapshotted against, same rationale as
  // `submitted` below.
  const queue: { descriptor: SuggestPayloadDescriptor; source: string }[] = [];
  // Bug fix (Phase 2b QA — duplicate-marker race): descriptors that HAVE
  // already been successfully POSTed, retained here so a redundant flush
  // trigger firing in the gap between "submit succeeded" and "adoption
  // re-projects the doc" (both blur+cursor-leave firing, the unmount-time
  // flush, and the pre-adopt full flush are all plausible sources — see this
  // module's header comment) doesn't re-snapshot the SAME still-marked
  // region and re-enqueue an identical descriptor, which would produce a
  // second, duplicate POST for content nothing has changed about.
  //
  // This memory must NOT suppress a genuinely NEW identical edit made later:
  // each entry is tagged with `getParse().source` as it stood at snapshot
  // time, and `pruneSubmitted` drops every entry whose tagged source no
  // longer equals the CURRENT `getParse().source` before any dedupe check
  // runs. Adoption is exactly what changes `source` (it re-projects the
  // whole doc from the daemon's canonical content), and adoption is also
  // exactly when a submitted region's marks vanish from the live doc — so by
  // the time a source change invalidates an entry, re-snapshotting the
  // "same" content is impossible anyway (the marks are gone), and a later
  // user edit producing byte-identical wire content is legitimately a new,
  // distinct submission against the new projection.
  const submitted: SubmittedEntry[] = [];
  let draining = false;
  let posting = false;

  function setPosting(next: boolean): void {
    if (posting === next) return;
    posting = next;
    opts.onPostingChange?.(next);
  }

  /** Drop every `submitted` entry whose recorded source no longer matches `currentSource` — see `submitted`'s doc comment for why staleness is keyed on source, not time/count. */
  function pruneSubmitted(currentSource: string): void {
    for (let i = submitted.length - 1; i >= 0; i--) {
      if (submitted[i]!.source !== currentSource) submitted.splice(i, 1);
    }
  }

  function enqueue(descriptor: SuggestPayloadDescriptor, source: string): void {
    if (queue.some((existing) => descriptorsEqual(existing.descriptor, descriptor))) return;
    if (submitted.some((existing) => descriptorsEqual(existing.descriptor, descriptor))) return;
    queue.push({ descriptor, source });
  }

  // Sequential drain: awaits one `submit` at a time (never overlapping two
  // POSTs), so document-order is preserved and the store's own single-op-at-
  // a-time semantics (marker-op-store.ts's inflight dedup) are never
  // exercised concurrently by this controller. Re-entrant-safe: a
  // `handleFlush` firing WHILE this loop is running just appends to `queue`
  // (the `draining` guard below makes a nested call a no-op — the running
  // loop's own `while` picks up the new entries on its next iteration).
  async function drain(): Promise<void> {
    if (draining) return;
    draining = true;
    setPosting(true);
    while (queue.length > 0) {
      const next = queue[0]!;
      try {
        const outcome = await opts.submit(next.descriptor);
        // Success (both outcomes): this descriptor's marker landed
        // server-side — drop it from the queue and retain it in `submitted`
        // (tagged with the source it was snapshotted against) so a
        // redundant re-fire against the same still-marked projection can't
        // re-POST it (see `submitted`'s doc comment). This must run for
        // "adopt-timeout" too: the marker exists on the daemon regardless of
        // whether THIS drain ever observed its adoption land.
        queue.shift();
        submitted.push(next);
        if (outcome === "adopt-timeout") {
          // The base is stale for any further descriptor in this drain (no
          // adoption landed to advance it) — stop here and retain the rest.
          // `resumeDrain()` (wired to adoption landings) or a later flush
          // re-attempts once a fresh base is available.
          safeEmit(opts.telemetry, "web.suggest.flush_adopt_timeout");
          break;
        }
      } catch (err) {
        // Failure: drop ONLY the descriptor that actually failed. Every
        // OTHER queued descriptor is RETAINED — some may describe regions
        // whose marks a prior adoption earlier in THIS SAME drain already
        // wiped, and dropping them here would be silent loss (the whole
        // point of this pipeline is a visible orphaned card, never that).
        // The store's own failed-op state owns the failed op's own retry;
        // if no adoption happened its region's marks are still live, so a
        // later trigger re-snapshots it fresh. document-view.tsx is
        // responsible for calling `clearScheduledFlushes(view)` on failure
        // (this module has no view reference) so a later cursor-leave/blur
        // can re-fire the still-pending region.
        console.error("[pm-suggest-flush] submit failed — descriptor dropped, remaining queue retained", err);
        queue.shift();
        safeEmit(opts.telemetry, "web.suggest.flush_drain_failed", { retainedCount: queue.length });
        break;
      }
    }
    draining = false;
    setPosting(false);
  }

  return {
    handleFlush(regions, _cause, doc) {
      const parse = opts.getParse(doc.type.schema);
      // Drop any `submitted` memory captured against a projection that's no
      // longer current BEFORE the dedupe checks below run — see
      // `submitted`'s doc comment for why this is keyed on `parse.source`,
      // not on this call's `doc`/`regions`.
      pruneSubmitted(parse.source);
      // Synchronous phase: every region is snapshotted (and `lastSnapshotDoc`
      // recorded) BEFORE this function returns — this is what makes the
      // pre-adopt trigger lossless (see this file's header comment).
      const refused = new Set<string>();
      let firstRefusal: string | null = null;
      for (const region of regions) {
        const outcome = snapshotRegion(doc, region, parse, opts.telemetry);
        if (outcome === null) continue; // dissolved region (e.g. undo) — nothing to submit
        if ("refused" in outcome) {
          // #1172 Unit 5: a table cell no table-safe quote can anchor. Its
          // marks stay; the person is told why (below) and can comment.
          refused.add(regionKey(region));
          firstRefusal ??= outcome.reason;
          continue;
        }
        enqueue(outcome, parse.source);
      }
      lastSnapshotDoc = doc;
      refusedKeys = refused;
      if (regions.length > 0) opts.onRefused?.(firstRefusal);
      // Async phase: drain whatever is now queued (this call's new
      // descriptors plus anything retained from a prior failed drain).
      void drain();
    },
    hasUnsnapshotPending(doc) {
      return doc !== lastSnapshotDoc && scanPendingRegions(doc).length > 0;
    },
    get posting() {
      return posting;
    },
    resumeDrain() {
      if (queue.length > 0) void drain();
    },
    takeRetained() {
      return queue.splice(draining ? 1 : 0).map((e) => e.descriptor);
    },
    get queuedCount() {
      return queue.length;
    },
    hasSubmittablePending(doc) {
      const pending = scanPendingRegions(doc);
      if (doc !== lastSnapshotDoc) return pending.length > 0;
      return pending.some((r) => !refusedKeys.has(regionKey(r)));
    },
  };
}
