// Review iteration 1 (editor-rebuild BLOCKING fix — marker-byte divergence):
// the state machine that turns a successful marker op
// (`MarkerOpState.status === "succeeded"`) into the daemon's canonical bytes
// landing in the live surface (#1461 U5.2: ProseMirror in Read, Suggest and
// Edit; the CodeMirror buffer in Code).
//
// WHY THIS EXISTS: the daemon's marker-op response never fully determines the
// resulting document bytes — `addMarker`/`patchMarker`
// (apps/daemon/src/docs/markers.ts) re-anchor by quote and apply
// markdown-structural-safety / own-line normalization that is NOT
// reproducible client-side (that logic isn't part of the shared
// `@draftmesh/contracts` package, and must not be reimplemented here — see
// annotation-controller.ts's module doc comment). The only correct source of
// truth for "what did the daemon actually write" is a fresh read of the
// document.
//
// FLOW:
//   1. On a NEW `succeeded` marker-op state, transition to `pending`, record
//      the pre-op base versionId (whatever the read-store was already
//      showing before this refresh was even issued — see the "reflects at
//      least the op's write" gate below), and issue
//      `docReadStore.trySilentRefresh(ws, path)` — a loaded→loaded refetch
//      that never passes through "loading" AND never risks flipping the
//      shared store to "failed" (review iteration 2 — see that method's doc
//      comment in doc-read-store.ts for why: a transient failure on this
//      refresh must surface OUR OWN inline banner, not tear down the whole
//      document view via the shared store's primary status field).
//   2. Once the read-store's `loaded` state reflects that refresh — detected
//      by its `versionId` having moved past the pre-op base, not by an exact
//      match (review iteration 2, see below) — hand the fetched content to
//      the caller's `adopt` (which replaces the whole live document, tagged
//      `addToHistory:false` so an ordinary Cmd-Z never strips an
//      already-persisted marker back out — pr-test-analyzer Critical #2) and
//      report `justAdoptedOpKind` for one render (drives a one-shot aria-live
//      "Comment added"/"Reply added"/"Comment resolved" announcement —
//      silent-failure-hunter HIGH: the OLD code announced success
//      unconditionally on bare op-succeeded, independent of whether the
//      buffer actually reflected it).
//   3. If the refresh instead fails (or the "pending" state persists longer
//      than `pendingTimeoutMs` — a bounded backstop, review iteration 2), or
//      `adopt` reports `"failed"` (no live surface), transition to `failed`.
//      The caller is expected to render a banner + `retry()` and keep
//      `editingLocked` true — this hook does NOT release the lock on failure,
//      so a divergent buffer edit can never race a still-pending adopt.
//   4. #1461 U5: if `adopt` reports `"deferred"` — the surface holds unsaved
//      bytes the host's content would erase, so the caller did NOT apply it —
//      the op settles straight back to `idle`: no announcement, no banner, no
//      retry, and the lock is released. The caller keeps its version base at
//      the pre-op version, so the person's next save meets the host's 412 and
//      the stale flow, which carries their bytes. Retrying would only meet the
//      same unsaved bytes again, which is why this is not a failure.
//
// Shared by document-view.tsx and editor-shell.tsx so both marker-op call
// sites (WEB-006 add/reply/resolve) go through the exact same adopt
// machinery — a second, independently-maintained implementation is exactly
// the kind of divergence this fix exists to eliminate.

import { useEffect, useRef, useState } from "react";
import { useDocRead } from "./use-doc-read";
import type { DocReadStore } from "./doc-read-store";
import type { MarkerOp, MarkerOpState } from "./marker-op-store";

export type MarkerAdoptState =
  | { status: "idle" }
  | {
      status: "pending";
      ws: string;
      path: string;
      op: MarkerOp["kind"];
      versionId: string;
      /**
       * Review iteration 2: the read-store's own versionId as of the moment
       * THIS adopt started (before its `trySilentRefresh()` was even
       * issued) — NOT necessarily the op's pre-submit base. Used as the
       * "reflects at least the op's write" gate below: any subsequent
       * `loaded` snapshot whose versionId differs from this one has moved
       * forward (this codebase's versionId is the git tip — see
       * `ADR`/`apps/daemon/src/docs/write.ts` — an append-only, monotonically
       * advancing token), so it necessarily already contains the op's own
       * write, whether or not it exactly matches the op's own returned
       * versionId (a second write from elsewhere may have landed first).
       * `null` only in the edge case where the read-store wasn't "loaded" at
       * all when this adopt started (should not happen in practice — see
       * effect 1 below).
       */
      baseVersionId: string | null;
    }
  | {
      status: "failed";
      ws: string;
      path: string;
      op: MarkerOp["kind"];
      versionId: string;
      /**
       * Review iteration 3: the SAME pre-op `baseVersionId` this attempt was
       * originally armed with — carried forward from the "pending" state that
       * preceded this failure (never recomputed from the read-store's CURRENT
       * versionId). `retry()` reuses this value verbatim rather than
       * re-capturing it, because re-capturing from "whatever the store
       * currently shows" is exactly what caused the livelock this iteration
       * fixes: once a refresh has already advanced the shared store to the
       * op's own version (e.g. the refresh succeeded but `adopt()` found
       * no live surface, or a background refresh got there first), recapturing base
       * from the NOW-current versionId sets base equal to the very version
       * being waited for, so the "differs from base" gate could never fire
       * again on any future retry. Holding the ORIGINAL base — captured once,
       * before this op's own refresh was ever issued — preserves the gate's
       * ability to detect "the store has moved past where it stood pre-op."
       */
      baseVersionId: string | null;
    };

/**
 * #1461 U5: what `adopt` did with the host's canonical content.
 * - `"adopted"`: the bytes landed in the live surface.
 * - `"deferred"`: the surface holds unsaved bytes, so the content was NOT
 *   applied; the op settles without adopting (lock released, no retry) and the
 *   caller must not advance its version base to the op's version.
 * - `"failed"`: no live surface took the bytes — a failed adopt (banner +
 *   `retry()`, lock held).
 */
export type MarkerAdoptOutcome = "adopted" | "deferred" | "failed";

export interface MarkerOpAdoptResult {
  /** The adopt-in-flight/adopt-failed state — render a banner + `retry()`
   *  from `status === "failed"`. */
  adoptState: MarkerAdoptState;
  /**
   * True while a marker op is posting OR its canonical content hasn't yet
   * been adopted into the buffer — including a failed adopt; the lock is
   * deliberately NOT released on failure, since doing so would let the user
   * resume editing a buffer that still doesn't reflect the daemon's actual
   * bytes. `retry()` is the only way out of a failed adopt. A `"deferred"`
   * adopt (#1461 U5) is not a failure: it releases the lock. Feed this into
   * `EditorSurface`'s `readOnly` prop (OR'd with any other reason the editor
   * is read-only, e.g. import/read-only docs) via `setEditorLocked`'s
   * Compartment mechanism (editor-state.ts) — never a remount.
   */
  editingLocked: boolean;
  /** Non-null exactly once, for the render(s) right after a successful
   *  adopt — clears itself shortly after (mirrors document-view.tsx's
   *  existing `flashedMarkerId` one-shot pattern). Drive a one-shot aria-live
   *  success announcement from this instead of bare
   *  `markerOpState.status === "succeeded"`. */
  justAdoptedOpKind: MarkerOp["kind"] | null;
  /** Re-attempt the adopt fetch after a failure. No-op unless
   *  `adoptState.status === "failed"`. */
  retry: () => void;
}

export interface UseMarkerOpAdoptOpts {
  docReadStore: DocReadStore;
  markerOpState: MarkerOpState;
  /**
   * #1461 U5.2 (spec §7.4): put the host's canonical bytes into whichever
   * surface is live — DocumentView re-projects ProseMirror in Read, Suggest
   * and Edit and replaces the CodeMirror buffer in Code; the CM demo shell
   * adopts into its view. Read imperatively (through the opts object each
   * render) so the hook always reaches the current surface. Returns
   * `"adopted"` once the bytes landed; `"failed"` when no live surface
   * exists — the bytes did not land, which is a failed adopt (banner +
   * `retry()`), never a silent success; and (#1461 U5, DocumentView)
   * `"deferred"` when the surface holds unsaved bytes the host's content
   * would erase — never an overwrite: the op settles un-adopted, the lock
   * releases, and the caller's base stays at the pre-op version (see
   * `MarkerAdoptOutcome`). Only the exact `"adopted"` counts as success. The
   * adopter must not add an undo entry (an ordinary Cmd-Z must never strip an
   * already-persisted marker back out).
   */
  adopt: (content: string) => MarkerAdoptOutcome;
  /**
   * Review iteration 2: a hard bound on how long "pending" may last before
   * it surfaces the same failure banner/retry as a hard fetch failure, even
   * if `trySilentRefresh()` itself never resolves false (e.g. some future,
   * currently-unanticipated case where a "successful" refresh never actually
   * advances past the pre-op base). Should not fire on the ordinary path —
   * either a version-advance (effect 2) or the refresh's own internal
   * request timeout (doc-read-store's default 5000ms) resolves things well
   * before this. Default 8000ms.
   */
  pendingTimeoutMs?: number;
}

export function useMarkerOpAdopt(opts: UseMarkerOpAdoptOpts): MarkerOpAdoptResult {
  const { docReadStore, markerOpState, adopt } = opts;
  const pendingTimeoutMs = opts.pendingTimeoutMs ?? 8000;
  const docReadState = useDocRead(docReadStore);

  const [adoptState, setAdoptState] = useState<MarkerAdoptState>({ status: "idle" });
  const [justAdoptedOpKind, setJustAdoptedOpKind] = useState<MarkerOp["kind"] | null>(null);

  // Dedupe: only start a new adopt once per distinct succeeded op (identified
  // by the versionId the op returned — a fresh add/reply/resolve always
  // advances it).
  const handledRef = useRef<{ ws: string; path: string; versionId: string } | null>(null);

  /**
   * Issue the dedicated, isolated-failure refresh for one pending adopt
   * attempt and resolve it to `failed` if (and only if) it comes back false
   * AND we're still pending on the exact same attempt (ws/path/versionId) —
   * a doc-switch reset or an already-resolved (succeeded, or a later retry)
   * adopt must never be clobbered by a late-arriving failure signal from an
   * earlier attempt.
   */
  function runRefresh(ws: string, path: string, versionId: string): void {
    void docReadStore.trySilentRefresh(ws, path).then((ok) => {
      if (ok) return; // success (or superseded-by-newer-call) — effect 2 below detects the actual landing via docReadState.
      setAdoptState((prev) =>
        prev.status === "pending" && prev.ws === ws && prev.path === path && prev.versionId === versionId
          ? { status: "failed", ws, path, op: prev.op, versionId, baseVersionId: prev.baseVersionId }
          : prev
      );
    });
  }

  useEffect(() => {
    if (markerOpState.status !== "succeeded") {
      // reset() (doc-switch, composer cancel) drops the op store back to
      // "idle" — abandon any adopt that was in flight, so a stale pending/
      // failed state from a LEFT document never bleeds onto whatever is
      // rendered next.
      if (markerOpState.status === "idle" && adoptState.status !== "idle") {
        setAdoptState({ status: "idle" });
      }
      return;
    }
    const { ws, path, versionId, op } = markerOpState;
    const already =
      handledRef.current !== null &&
      handledRef.current.ws === ws &&
      handledRef.current.path === path &&
      handledRef.current.versionId === versionId;
    if (already) return;
    handledRef.current = { ws, path, versionId };
    // Snapshot the read-store's CURRENT versionId (i.e. before this refresh
    // is even issued) as the base for the "reflects at least the op's write"
    // gate in effect 2 below.
    const baseVersionId = docReadState.status === "loaded" ? docReadState.versionId : null;
    setAdoptState({ status: "pending", ws, path, op: op.kind, versionId, baseVersionId });
    runRefresh(ws, path, versionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markerOpState, docReadStore]);

  useEffect(() => {
    if (adoptState.status !== "pending") return;
    if (
      docReadState.status === "loaded" &&
      docReadState.ws === adoptState.ws &&
      docReadState.path === adoptState.path &&
      // Review iteration 2 (was: `docReadState.versionId === adoptState.versionId`,
      // an exact match): the read-store was very likely ALREADY "loaded"
      // (with PRE-op content) before this pending adopt's refresh was even
      // issued — it only reaches "loaded" state via a genuine open() at some
      // earlier point, not specifically because of THIS refresh. Matching on
      // status+ws+path alone would race: on the very same render this effect
      // first sees `adoptState.status === "pending"`, `docReadState` can
      // still be the STALE pre-op snapshot (the refresh's GET hasn't
      // resolved yet — it's an async fetch kicked off moments earlier), so
      // the stale content would be "adopted" immediately, and the REAL fresh
      // response would then arrive to a guard that's already back to "idle"
      // and silently drop it. Gating on `baseVersionId` (captured at the
      // moment THIS adopt started, before the refresh was issued) rather
      // than exact equality to the op's own versionId fixes a real
      // permanent-hang bug: if a concurrent write from elsewhere (another
      // client/tab, the sync daemon) lands between the op's own commit and
      // this refresh's GET, the GET returns a *newer*, perfectly valid,
      // already-adoptable snapshot (it's downstream of the op's own write in
      // this codebase's append-only-tip versionId model) under a versionId
      // that doesn't exactly equal what this adopt is "waiting for" — the
      // exact-match gate left `adoptState` stuck `"pending"` forever in that
      // case. Any versionId that differs from the pre-refresh base has moved
      // forward and necessarily reflects the op's own write, matching or not.
      //
      // Review iteration 3: widened with a second OR'd clause —
      // `docReadState.versionId === adoptState.versionId` (the op's OWN
      // returned versionId, always known exactly, unlike the opaque
      // `baseVersionId`). This covers the case the "differs from base" half
      // can't: `baseVersionId` was captured EQUAL to the op's own versionId
      // in the first place (a concurrent refresh — another tab, the sync
      // daemon's background `workspace.file.changed` handler — already landed
      // exactly this op's write into the shared store before effect 1 ever
      // ran), so no future snapshot will ever "differ from base" again
      // without an unrelated write from elsewhere. Since versionId is this
      // codebase's append-only git tip, an exact match against the op's own
      // returned versionId is a direct, unambiguous "yes, this reflects the
      // op" signal on its own, independent of base. Together the two clauses
      // adopt (a) immediately, on the very same render "pending" is entered,
      // when the store already sits at the op's version, and (b) as soon as
      // any subsequent refresh moves the store past its pre-op base — with no
      // remaining case where the gate can never fire again.
      (docReadState.versionId !== adoptState.baseVersionId || docReadState.versionId === adoptState.versionId)
    ) {
      const outcome = adopt(docReadState.content);
      if (outcome === "deferred") {
        // #1461 U5: the surface holds unsaved bytes, so the caller kept them
        // and did not apply the host's content. Settle without adopting: no
        // announcement (nothing landed), no failed state (a retry would meet
        // the same bytes), and the lock releases so their next save can meet
        // the host's 412 and the stale flow.
        setAdoptState({ status: "idle" });
        return;
      }
      if (outcome !== "adopted") {
        // Fail-closed: anything but "adopted"/"deferred" is a failed adopt.
        // Suggestion fix (code-reviewer): no live surface (remount/unmount
        // edge) must never report success without the bytes actually landing
        // in a live buffer — surface the same failure banner/retry as a hard
        // fetch failure instead of silently marking this "idle" (adopted).
        // Carry `baseVersionId` forward unchanged (review iteration 3) so a
        // subsequent retry() reuses the ORIGINAL pre-op base rather than
        // re-capturing from the store's now-already-advanced versionId (see
        // the "failed" variant's doc comment).
        setAdoptState({
          status: "failed",
          ws: adoptState.ws,
          path: adoptState.path,
          op: adoptState.op,
          versionId: adoptState.versionId,
          baseVersionId: adoptState.baseVersionId,
        });
        return;
      }
      setJustAdoptedOpKind(adoptState.op);
      setAdoptState({ status: "idle" });
    } else if (
      docReadState.status === "failed" &&
      docReadState.ws === adoptState.ws &&
      docReadState.path === adoptState.path
    ) {
      // Defensive: our own refresh (`trySilentRefresh`) never drives the
      // shared store to "failed" itself, but if some OTHER concurrent path
      // (e.g. a 412-stale reload's plain `silentRefresh()`, or the
      // workspace.file.changed background refresh) flips the shared store to
      // failed for this exact doc while we're pending, don't hang waiting
      // for a versionId that will now never arrive via this store.
      setAdoptState({
        status: "failed",
        ws: adoptState.ws,
        path: adoptState.path,
        op: adoptState.op,
        versionId: adoptState.versionId,
        baseVersionId: adoptState.baseVersionId,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docReadState, adoptState]);

  // Review iteration 2: bounded backstop on "pending" — see this hook's
  // module doc comment and `pendingTimeoutMs`'s own doc comment. Keyed on the
  // pending attempt's versionId so a NEW op (or a retry, which re-enters
  // "pending" with the same versionId but is handled by the ws/path/versionId
  // match in the timeout callback itself) restarts the clock correctly.
  useEffect(() => {
    if (adoptState.status !== "pending") return;
    const { ws, path, versionId } = adoptState;
    const t = setTimeout(() => {
      setAdoptState((prev) =>
        prev.status === "pending" && prev.ws === ws && prev.path === path && prev.versionId === versionId
          ? { status: "failed", ws, path, op: prev.op, versionId, baseVersionId: prev.baseVersionId }
          : prev
      );
    }, pendingTimeoutMs);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [adoptState, pendingTimeoutMs]);

  // One-shot: clear the "just adopted" flag shortly after so a second,
  // textually-identical announcement still re-triggers aria-live (mirrors
  // document-view.tsx's flashedMarkerId clear-after-one-beat pattern).
  useEffect(() => {
    if (justAdoptedOpKind === null) return;
    const t = setTimeout(() => setJustAdoptedOpKind(null), 1200);
    return () => clearTimeout(t);
  }, [justAdoptedOpKind]);

  function retry(): void {
    if (adoptState.status !== "failed") return;
    // Review iteration 3: reuse the ORIGINAL pre-op `baseVersionId` held on
    // the failed state verbatim — do NOT recompute it from the read-store's
    // current versionId. Recapturing here is exactly what produced the
    // livelock this iteration fixes: by the time a failure happens, the
    // store may already sit at the op's own version (e.g. the refresh
    // succeeded and only `adopt()` found no live surface), and recapturing base from
    // "whatever the store currently shows" would set base equal to the very
    // version this attempt needs to reach — making the differs-gate
    // unsatisfiable on every subsequent retry. `retry()` re-fetches only; it
    // never re-arms the gate's frame of reference.
    const { ws, path, op, versionId, baseVersionId } = adoptState;
    setAdoptState({ status: "pending", ws, path, op, versionId, baseVersionId });
    runRefresh(ws, path, versionId);
  }

  return {
    adoptState,
    editingLocked: markerOpState.status === "posting" || adoptState.status !== "idle",
    justAdoptedOpKind,
    retry,
  };
}
