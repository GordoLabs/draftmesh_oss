import { isDocumentDeletedStale } from "../../workspaces/doc-delete";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { DaemonRequest } from "../../connection/connection-store";
import { docReadPath, parseDocReadBody, type DocReadState } from "../../workspaces/doc-read-store";
import type { DocSaveState, DocSaveStore } from "../../workspaces/doc-save-store";
import { versionContentPath } from "../../workspaces/doc-history-store";
import type { DocMode } from "../doc-mode-memory";
import type { CompareLoad, CurrentRead } from "../signoff-compare";

/**
 * The version preview and compare state of `DocumentView`, moved verbatim
 * (#1407 Phase 3): the history and approved previews, their generation refs,
 * the stale-reconcile toggles, and the version-content loaders. Called at the
 * position the group held in the component. The seed effect bumps the
 * generation refs, so they are returned as the ref objects themselves.
 */
export function useVersionPreview({ request }: { request: DaemonRequest }) {
  // WEB-005: prior-version preview content set by HistoryPanel when a row is
  // selected; null clears the preview and returns to the live document. The
  // WEB-004 edit buffer (the CM6 EditorView) is never touched by a preview —
  // it stays mounted (hidden, not unmounted) so a dirty buffer survives the
  // preview round-trip.
  const [previewContent, setPreviewContent] = useState<string | null>(null);

  // Issue #45 T1: the "View approved version" fetch failed — inline status
  // next to the badge; cleared on the next attempt and on doc switch.
  const [viewApprovedFailed, setViewApprovedFailed] = useState(false);
  // True while the current previewContent came from a badge's "View approved
  // version" click (vs. a history-row selection) — that flow has no panel row
  // to deselect, so it renders its own way back to the live document.
  const [approvedPreviewOpen, setApprovedPreviewOpen] = useState(false);
  // Generation guard so a slow approved-version fetch can't apply after a
  // newer preview (history-row selection or another badge click) took over.
  const approvedPreviewGenRef = useRef(0);
  // #741: the sign-off compare's OWN generation counter. Bumped on a document
  // switch only — never by a history-row selection or a "View approved
  // version" click — so the preview and the compare never cancel each other,
  // while both drop a late response after a switch.
  const signoffCompareGenRef = useRef(0);
  // #741 D14: the comment card's **See what changed** — its own counter, bumped
  // on a document switch, so a late version read never lands on the next doc.
  const commentCompareGenRef = useRef(0);

  // Task 3.2: while a doc save is "stale" (412), whether the user has toggled
  // to viewing the read-only "latest" (server) content fetched by the
  // stale-follow-up effect below. Mirrors the pre-rebuild "View latest" /
  // "Back to my edits" toggle — the live CM6 buffer (the user's edits) is
  // never touched by this; it only controls which read-only pane is shown.
  const [viewingLatest, setViewingLatest] = useState(false);

  // storage#281: while a doc save is "stale" (412), whether the user opened the
  // compare-and-combine view. Like `viewingLatest` above this only chooses which
  // read-only stand-in is on screen; the live CM6 buffer is untouched until the
  // explicit "Apply combined version". Never persisted — it belongs to ONE stale
  // episode (see the resets below).
  const [combineOpen, setCombineOpen] = useState(false);

  // The `loaded` render's version-content loaders, bound to that render's
  // document (`ws` / `path` were render-scope names there).
  function versionLoaders(ws: string, path: string) {
    /**
     * ONE fetch path for a version's bytes (#741 D6), shared by "View
     * approved version" and the sign-off compare. The caller names the
     * generation counter it is guarded by — each flow has its own — and a
     * response that lands after that counter moved resolves `dropped`, which
     * the caller ignores (never a "Could not load…" on the next document).
     */
    const fetchVersionContent = async (
      genRef: { current: number },
      versionId: string
    ): Promise<CompareLoad<string>> => {
      const gen = genRef.current;
      try {
        const res = await request(versionContentPath(ws, path, versionId));
        if (genRef.current !== gen) return { status: "dropped" };
        const body = res.ok ? ((await res.json()) as Record<string, unknown>) : null;
        if (genRef.current !== gen) return { status: "dropped" };
        const content =
          body !== null && typeof body["content"] === "string" ? body["content"] : null;
        return content === null ? { status: "failed" } : { status: "ok", value: content };
      } catch {
        return genRef.current !== gen ? { status: "dropped" } : { status: "failed" };
      }
    };
    const loadSignoffVersionContent = (versionId: string): Promise<CompareLoad<string>> =>
      fetchVersionContent(signoffCompareGenRef, versionId);
    /**
     * The compare's frozen right side: content, versionId and contentHash
     * from ONE fresh read's single response — never assembled from
     * `lastSaved` / `savedContentHash` / the header hash, which advance at
     * different moments (#741 D6).
     */
    const loadSignoffCurrentRead = async (): Promise<CompareLoad<CurrentRead>> => {
      const gen = signoffCompareGenRef.current;
      try {
        const res = await request(docReadPath(ws, path), { cache: "no-store" });
        if (signoffCompareGenRef.current !== gen) return { status: "dropped" };
        if (!res.ok) return { status: "failed" };
        const parsed = parseDocReadBody(await res.json());
        if (signoffCompareGenRef.current !== gen) return { status: "dropped" };
        if (parsed === null) return { status: "failed" };
        return {
          status: "ok",
          value: { content: parsed.content, versionId: parsed.versionId, contentHash: parsed.contentHash },
        };
      } catch {
        return signoffCompareGenRef.current !== gen ? { status: "dropped" } : { status: "failed" };
      }
    };
    return { fetchVersionContent, loadSignoffVersionContent, loadSignoffCurrentRead };
  }

  return {
    previewContent,
    setPreviewContent,
    viewApprovedFailed,
    setViewApprovedFailed,
    approvedPreviewOpen,
    setApprovedPreviewOpen,
    approvedPreviewGenRef,
    signoffCompareGenRef,
    commentCompareGenRef,
    viewingLatest,
    setViewingLatest,
    combineOpen,
    setCombineOpen,
    versionLoaders,
  };
}

/**
 * The stale-save "View latest" / compare-and-combine state of `DocumentView`,
 * moved verbatim (#1407 Phase 3). Called at the position the group held in
 * the component, so its effects keep their place in the effect order.
 */
export function useLatestAndCombine({
  saveState,
  foreignChangeAtRef,
  clearAutoSaveTimers,
  state,
  request,
  viewingLatest,
  combineOpen,
  docText,
  lastSaved,
  liveDoc,
  pmDirty,
  previewContent,
  adoptIntoLiveSurface,
  pmMountedRef,
  mode,
  setPmDirty,
  lastSavedRef,
  liveDocRef,
  setLiveDoc,
  setCombineOpen,
  setViewingLatest,
  docSaveStore,
}: {
  saveState: DocSaveState;
  foreignChangeAtRef: { current: number | null };
  clearAutoSaveTimers: () => void;
  state: DocReadState;
  request: DaemonRequest;
  viewingLatest: boolean;
  combineOpen: boolean;
  docText: () => string | null;
  lastSaved: string;
  liveDoc: string;
  pmDirty: boolean;
  previewContent: string | null;
  adoptIntoLiveSurface: (content: string, opts?: { undoable?: boolean }) => boolean;
  pmMountedRef: { current: boolean };
  mode: DocMode;
  setPmDirty: (next: boolean) => void;
  lastSavedRef: { current: string };
  liveDocRef: { current: string };
  setLiveDoc: Dispatch<SetStateAction<string>>;
  setCombineOpen: Dispatch<SetStateAction<boolean>>;
  setViewingLatest: Dispatch<SetStateAction<boolean>>;
  docSaveStore: DocSaveStore;
}) {
  // Stale-save (412) follow-up: fetch the latest version for the "View
  // latest" / "Save my version" affordances. Task 3.2 owns the full reconcile
  // UI; this stage keeps the banner minimal and non-crashing.
  const [latest, setLatest] = useState<{ content: string; versionId: string } | null>(null);
  const [latestLoadFailed, setLatestLoadFailed] = useState(false);
  const [latestLoadRetry, setLatestLoadRetry] = useState(0);

  useEffect(() => {
    if (saveState.status === "saving") {
      setLatest(null);
      setLatestLoadFailed(false);
      setLatestLoadRetry(0);
    }
  }, [saveState.status]);

  useEffect(() => {
    if (saveState.status !== "stale") return;
    foreignChangeAtRef.current = Date.now();
    clearAutoSaveTimers();
    // Issue #1648: the write was refused because the document was DELETED.
    // There is no latest version to fetch (the read answers 404), so nothing
    // may be offered to compare with or save over: the view shows its
    // deleted banner instead, and no failed-load Retry that cannot succeed.
    if (isDocumentDeletedStale(saveState.failure)) return;
    if (latest !== null) return;
    if (state.status !== "loaded") return;
    const { ws, path } = saveState;
    void (async () => {
      try {
        const res = await request(docReadPath(ws, path));
        if (!res.ok) {
          setLatestLoadFailed(true);
          return;
        }
        const body = (await res.json()) as Record<string, unknown>;
        const content = typeof body["content"] === "string" ? body["content"] : null;
        const versionId = typeof body["versionId"] === "string" ? body["versionId"] : null;
        if (content !== null && versionId !== null) {
          setLatestLoadFailed(false);
          setLatest({ content, versionId });
        } else {
          setLatestLoadFailed(true);
        }
      } catch {
        setLatestLoadFailed(true);
      }
    })();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saveState.status, latest, state.status, latestLoadRetry]);

  // ---------------------------------------------------------------------
  // Editor callbacks
  // ---------------------------------------------------------------------

  // Task 3.2: hoisted out of the "loaded" render below (where it's still
  // used to hide the live buffer) so `canModify` can share this exact
  // expression rather than re-deriving it from the same three inputs a
  // second time with drift risk — both live here since previewContent,
  // saveState, viewingLatest, and latest are all in scope at this point in
  // the component body already.
  const showingLatestOverlay = saveState.status === "stale" && viewingLatest && latest !== null;

  // storage#281: the THIRD mutually-exclusive read-only stand-in — the
  // compare-and-combine view. Derived exactly like `showingLatestOverlay` above,
  // and folded into every gate that one feeds (`canModify`, the three rendered
  // views, the CM6 wrapper's `hidden`) so the editor is hidden-never-unmounted
  // and un-annotatable while the comparison stands in for it.
  const showingCombineView = saveState.status === "stale" && combineOpen && latest !== null;
  // #1461 U5.2 (spec §7.8): the combine view's "ours" — the live surface's
  // content, serialized once while the view stands (memoized; `liveDoc` is
  // Code's edit signal, `pmDirty` the PM modes'). A serialize failure falls
  // back to the saved bytes.
  const combineOurs = useMemo(
    () => (showingCombineView ? (docText() ?? lastSaved) : ""),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- docText reads refs; liveDoc/pmDirty/lastSaved are the change signals (the surface is read-only while the view stands)
    [showingCombineView, liveDoc, pmDirty, lastSaved]
  );

  // THE read-only gate for code-view editability and the selection popup's
  // visibility (renamed from ENH-3f's `canEnterEdit`): a document can't be
  // modified while a read-only overlay is standing in for the live buffer —
  // a version-history preview, or the stale-conflict "View latest" overlay.
  // A future doc-level read-only flag ANDs into this same expression; when
  // it's false, code view is forced read-only and the selection popup is
  // hidden entirely (an overlay stands in for the live buffer).
  // storage#281 adds `!showingCombineView`: the combine view is a read-only
  // stand-in like the two above it.
  const canModify = previewContent === null && !showingLatestOverlay && !showingCombineView;

  /**
   * storage#281: "Apply combined version". The ONLY point at which the combine
   * view touches the buffer — opening, browsing and closing it leave `liveDoc`
   * exactly as the user left it.
   *
   * Order matters. The adopt dispatch runs FIRST (the buffer is mutated only
   * through `view.dispatch`, never a parallel string), and `onDocChange` arms
   * the autosave debounce as it lands — so the timers are cleared AFTER it,
   * not before, or a stray autosave fires over the stale base a beat later.
   * `addToHistory: true` (the option `adoptCanonicalContent` gained for this
   * call site) makes the replacement a real undo step: the pre-combine buffer
   * comes back as ordinary dirty edits.
   *
   * That option alone only covers the CM6 surfaces. On the Editing surface ⌘Z
   * is ProseMirror's, and an adopt's re-projection stays out of PM's history
   * by design. #1461 U5.2: so in Edit the apply re-projects through
   * `handle.adopt(combined, { undoable: true })` (`adoptIntoLiveSurface`),
   * which makes that one replacement its own undo step; PM's undo is then an
   * ordinary edit (`onEdited`), and the save serializes the restored bytes. Undoable only in "edit". Suggesting is
   * excluded on capture semantics, NOT because undo is unavailable there (it
   * is ProseMirror's there too): an undone re-projection would resurrect marks
   * its pre-adopt flush already snapshotted, and suggest capture never writes
   * the buffer directly, so there are no unsaved edits to give back. Read is
   * not editable, so there is nothing to undo into.
   *
   * `lastSavedRef`/`baseRef` are deliberately NOT advanced here — the save
   * below advances them on its 200, exactly as "Save my version" does, and a
   * second 412 must still compare against the ORIGINAL base.
   */
  const handleCombineApply = useCallback(
    (combined: string) => {
      if (latest === null) return;
      if (state.status !== "loaded") return;
      // #1461 U5.2 (spec §7.8): PM modes re-project directly (one undo step in
      // Edit); Code and non-markdown formats take it into CodeMirror as a
      // real undo step, as before.
      if (!adoptIntoLiveSurface(combined, { undoable: pmMountedRef.current ? mode === "edit" : true })) return;
      clearAutoSaveTimers();
      // #1461 U5.3: the combined bytes are unsaved until the save below lands.
      if (pmMountedRef.current) {
        setPmDirty(combined !== lastSavedRef.current);
      } else {
        liveDocRef.current = combined;
        setLiveDoc(combined);
      }
      setCombineOpen(false);
      setViewingLatest(false);
      // The same call "Save my version" makes — only `content` differs. The
      // "combine" trigger lets telemetry tell the two reconcile actions apart.
      void docSaveStore.save(state.ws, state.path, combined, latest.versionId, "combine");
    },
    [latest, state, mode, clearAutoSaveTimers, docSaveStore, setPmDirty]
  );

  // storage#281: the combine view belongs to ONE stale episode. Any move out of
  // "stale" — the save landing, a retry starting, the store resetting on a doc
  // switch — closes it. (The save-success effect and the doc-rebind branch
  // below clear it too, next to their `setViewingLatest(false)`.)
  useEffect(() => {
    if (saveState.status !== "stale") setCombineOpen(false);
  }, [saveState.status]);

  return {
    latest,
    latestLoadFailed,
    setLatestLoadFailed,
    setLatestLoadRetry,
    showingLatestOverlay,
    showingCombineView,
    combineOurs,
    canModify,
    handleCombineApply,
  };
}
