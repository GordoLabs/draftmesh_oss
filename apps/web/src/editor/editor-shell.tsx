// EditorShell — the thin CM6 composition used by the Task 2.3 thesis
// regression suite (test/editor/thesis-roundtrip.test.tsx, e2e/thesis.spec.ts)
// and the standalone Playwright harness. Task 3.1 landed WITHOUT wiring this
// component into <App/> — document-view.tsx composes EditorSurface/
// AnnotationMargin/MarkerBodyLayer directly instead (see its own module doc
// comment). EditorShell is kept as a smaller, from-scratch composition of the
// same primitives for exercising the shared editor/store layer in isolation;
// it is never mounted by the shipping app.
//
// Composes: EditorSurface (CM6, single source of truth) + the save scheduler
// (real doc-save-store) + a Comment affordance (selection →
// annotation-controller → marker-op-store) + ENH-3e/3f's Edit/Done mode
// toggle and floating selection-bubble toolbar (Bold/Italic/code/link now
// live there, not as a standalone toolbar button — see selection-bubble.tsx).
//
// SINGLE SOURCE OF TRUTH: the CM `EditorView.state.doc` is the only mutable
// representation of the document text. `initialDoc` seeds it once at mount;
// every mutation after that — typing, bold, or adopting a marker op's
// canonical bytes — goes through a `view.dispatch` call, never through a
// parallel React string that gets written back into the editor.
//
// Comment flow (SPIKE-ER-01): selection is read CM-natively from
// `view.state.selection` (annotation-controller.ts), not from the DOM
// Selection API — this is what makes the flow drivable both in a real
// browser and (imperatively) under jsdom.
//
// Review iteration 1 (marker-byte divergence BLOCKING fix): a successful
// add/reply/resolve no longer fabricates its own marker bytes and splices
// them into the buffer locally — the daemon's response never fully
// determines the resulting bytes (re-anchoring + markdown-structural-safety +
// own-line relocation happen server-side; see annotation-controller.ts's
// module doc comment), so this component now requires a `docReadStore` prop
// and uses the SAME shared adopt-canonical-content machinery
// (`use-marker-op-adopt.ts`) that document-view.tsx uses: submit → dirty-gate
// + lock editing → adopt refresh → whole-buffer replace (addToHistory:false)
// → advance base. Callers MUST have the given `docReadStore` already in its
// `"loaded"` state for `ws`/`path` (matching `initialDoc`/`initialVersionId`)
// before mounting this component — it does not call `open()` itself.
//
// Review iteration 2: this component now renders the SAME
// `MarkerAdoptFailureBanner` + `retry()` affordance document-view.tsx does
// (silent-failure-hunter HIGH: it previously had none, so an adopt-refresh
// failure while driving this harness left `editingLocked` permanently `true`
// with zero diagnostic — full parity with document-view.tsx now holds for
// the failure-surfacing path too, not just the happy-path hook wiring).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JSX, MouseEvent } from "react";
import type { EditorView } from "@codemirror/view";
import { parseMarkers } from "@draftmesh/contracts";
import { EditorSurface } from "./editor-view";
import { AnnotationMargin } from "./annotation-margin";
import { cmCodeMarginGeometry } from "./margin-geometry";
import { docString } from "./editor-state";
import { createSaveScheduler, type SaveScheduler } from "./save-orchestration";
import { adoptCanonicalContent, anchorFromCurrentSelection } from "./annotation-controller";
import { anchorStillValid, submitComment } from "./anchor-hints";
import type { AnchorHint } from "../workspaces/selection-anchor";
import type { DocReadStore } from "../workspaces/doc-read-store";
import { useDocRead } from "../workspaces/use-doc-read";
import type { DocSaveStore } from "../workspaces/doc-save-store";
import { useDocSave } from "../workspaces/use-doc-save";
import type { MarkerOpStore } from "../workspaces/marker-op-store";
import { useMarkerOp } from "../workspaces/use-marker-op";
import { useMarkerOpAdopt } from "../workspaces/use-marker-op-adopt";
import { CommentComposer } from "../ui/comment-composer";
import { MarkerAdoptFailureBanner } from "../ui/document-view/banners";
import { SelectionBubble } from "../ui/selection-bubble";
import { useCmViewAccess } from "./cm-view-access";

export function EditorShell(props: {
  ws: string;
  path: string;
  initialDoc: string;
  initialVersionId: string;
  docReadStore: DocReadStore;
  docSaveStore: DocSaveStore;
  markerOpStore: MarkerOpStore;
  /** Test/harness hook — hands out the live EditorView (e.g. to expose
   *  `window.__cm` in the Playwright harness or to drive it imperatively in
   *  jsdom tests, per SPIKE-ER-01). Never used for production data flow. */
  onViewReady?: (view: EditorView) => void;
}): JSX.Element {
  const { ws, path, docReadStore, docSaveStore, markerOpStore } = props;

  const viewRef = useRef<EditorView | null>(null);
  const baseRef = useRef(props.initialVersionId);

  // Mirrors the CM doc as a string for the annotation margin and the dirty
  // check below. The CM `EditorView.state.doc` remains the single source of
  // truth — this is a read-only snapshot kept in sync via onDocChange, never
  // written back into the editor as a parallel model.
  const [doc, setDoc] = useState(props.initialDoc);
  // `lastSaved` MUST be React state, not just a ref: `dirty` is a value
  // derived at render time, and a plain ref mutation (inside a useEffect)
  // does not itself trigger the re-render needed for `dirty` to be
  // recomputed against the new value on the SAME render the mutation was
  // scheduled from (mirrors document-view.tsx's own lastSaved state).
  const [lastSaved, setLastSaved] = useState(props.initialDoc);
  const dirty = doc !== lastSaved;
  // Set once the EditorView mounts (see handleReady) so the margin can be
  // rendered. Kept separate from `viewRef` because a ref mutation alone
  // wouldn't trigger the re-render needed to mount AnnotationMargin.
  const [marginView, setMarginView] = useState<EditorView | null>(null);
  // Issue #409: both layers below take the view as an ACCESSOR — see
  // cm-view-access.ts. Gate on this, not on `marginView`, so TypeScript's
  // aliased-condition narrowing still reaches the JSX.
  const marginViewAccess = useCmViewAccess(marginView);
  // #1460 U4: the margin reads a memoized `MarginGeometry`, never the view.
  const marginGeometry = useMemo(() => (marginView === null ? null : cmCodeMarginGeometry(marginView)), [marginView]);

  const saveState = useDocSave(docSaveStore);
  useEffect(() => {
    if (saveState.status === "saved") {
      baseRef.current = saveState.versionId;
      setLastSaved(saveState.buffer);
    }
  }, [saveState]);

  const schedulerRef = useRef<SaveScheduler | null>(null);
  if (schedulerRef.current === null) {
    schedulerRef.current = createSaveScheduler({
      store: docSaveStore,
      ws,
      path,
      baseVersionId: () => baseRef.current,
    });
  }
  useEffect(() => {
    const scheduler = schedulerRef.current;
    return () => scheduler?.dispose();
  }, []);

  const markerOpState = useMarkerOp(markerOpStore);
  // Review iteration 1: same shared adopt-canonical-content state machine
  // document-view.tsx uses — see that file's usage for the full rationale.
  // Review iteration 2: this hook's own `trySilentRefresh()`-backed refresh
  // never flips `docReadStore`'s shared status to "failed" on a transient
  // failure (see use-marker-op-adopt.ts / doc-read-store.ts) — subscribing
  // here via `useDocRead` (below) lets this component react to the fresh
  // "loaded" content the SAME way document-view.tsx does, instead of only
  // ever reading `docReadStore.getState()` imperatively.
  const markerAdopt = useMarkerOpAdopt({
    docReadStore,
    markerOpState,
    // #1461 U5.2: this shell is CodeMirror only, so its adopter replaces the
    // CM buffer; no live view means the bytes did not land (a failed adopt).
    // It never defers: this shell has no dirty-surface refusal.
    adopt: (content) => {
      const view = viewRef.current;
      if (view === null) return "failed";
      adoptCanonicalContent(view, content);
      return "adopted";
    },
  });
  const docReadState = useDocRead(docReadStore);

  // Advance base/lastSaved once the daemon's canonical bytes actually land in
  // the buffer (mirrors document-view.tsx's identically-purposed effect,
  // including review iteration 2's versionId-keyed guard — see that file's
  // comment for why a boolean one-shot flag reset on a timer skips a second
  // same-kind op fired within the clear window).
  const adoptAdvancedVersionRef = useRef<string | null>(null);
  useEffect(() => {
    if (markerAdopt.justAdoptedOpKind === null) return;
    if (docReadState.status !== "loaded") return;
    if (adoptAdvancedVersionRef.current === docReadState.versionId) return;
    adoptAdvancedVersionRef.current = docReadState.versionId;
    schedulerRef.current?.dispose();
    setLastSaved(docReadState.content);
    baseRef.current = docReadState.versionId;
  }, [markerAdopt.justAdoptedOpKind, docReadState.status === "loaded" ? docReadState.versionId : null]); // eslint-disable-line react-hooks/exhaustive-deps

  const [composing, setComposing] = useState<{ anchor: AnchorHint; quote: string } | null>(null);
  const [anchorStale, setAnchorStale] = useState(false);

  // ENH-3a: read/comment-vs-edit mode, mirroring document-view.tsx's `mode`
  // state — this harness has no doc-mode-memory.ts session persistence (it's
  // a single-doc test/demo shell, not the multi-doc product surface), so a
  // fresh mount always starts in Read/Comment.
  const [mode, setMode] = useState<"read" | "edit">("read");
  // ENH-3e: the CM6 primary selection, fed by EditorSurface's
  // onSelectionChange — drives the SelectionBubble's visibility/position.
  const [cmSelection, setCmSelection] = useState<{ from: number; to: number } | null>(null);

  const handleDocChange = useCallback((nextDoc: string) => {
    schedulerRef.current?.onEdit(nextDoc);
    setDoc(nextDoc);
  }, []);

  const handleReady = useCallback(
    (view: EditorView) => {
      viewRef.current = view;
      setMarginView(view);
      props.onViewReady?.(view);
    },
    [props.onViewReady]
  );

  function handleCommentClick(): void {
    const view = viewRef.current;
    if (!view) return;
    const anchor = anchorFromCurrentSelection(view, docString(view));
    if (anchor === null) return;
    setComposing({ anchor, quote: anchor.quote });
    setAnchorStale(false);
  }

  // Review iteration 1: see document-view.tsx's handleSubmitComment doc
  // comment for the full rationale (dirty-gate + stale-anchor guard). The
  // daemon's canonical bytes are adopted by `markerAdopt`, not spliced here.
  async function handleSubmitComment(text: string): Promise<void> {
    if (composing === null) return;
    const { anchor } = composing;
    if (dirty || markerAdopt.editingLocked) return;
    const view = viewRef.current;
    if (view && !anchorStillValid(docString(view), anchor)) {
      setAnchorStale(true);
      return;
    }
    setAnchorStale(false);
    await submitComment(markerOpStore, ws, path, anchor, text, baseRef.current);
    setComposing(null);
  }

  async function handleReply(markerId: string, text: string): Promise<void> {
    if (dirty || markerAdopt.editingLocked) {
      return Promise.reject(new Error("cannot reply while the buffer is dirty or a marker op is in flight"));
    }
    await markerOpStore.submit(ws, path, { kind: "reply", markerId, text }, baseRef.current);
    if (markerOpStore.getState().status !== "succeeded") {
      return Promise.reject(new Error("marker op did not succeed"));
    }
  }

  function handleResolve(markerId: string): void {
    if (dirty || markerAdopt.editingLocked) return;
    void markerOpStore.submit(ws, path, { kind: "resolve", markerId }, baseRef.current);
  }

  // preventDefault on mousedown (not click) keeps focus — and therefore the
  // live CM selection — on the editor while a toolbar button is activated.
  // Without this, a real browser's default mousedown action shifts focus to
  // the button before the click handler runs, which (a) makes
  // `view.hasFocus` false, so `anchorFromCurrentSelection` can't read a
  // CM-native selection, and (b) can collapse the selection outright —
  // exactly the toolbar-vs-editor-selection problem every rich-text editor
  // toolbar has to work around.
  function preserveEditorFocus(e: MouseEvent): void {
    e.preventDefault();
  }

  return (
    <div className="dm-editor-shell">
      <div role="toolbar" aria-label="Editor actions">
        {/* ENH-3a/3b: Edit/Done control, mirroring document-view.tsx's
         *  toolbar shape — Bold/Italic/code/link moved to the SelectionBubble
         *  below (they only make sense over a selection, in edit mode). No
         *  `e`/Esc keyboard accelerator here: document-view.tsx owns those
         *  document-level shortcuts; this harness stays minimal and mode
         *  changes only ever happen via an explicit toolbar click (the
         *  product surface's read-selection popup lives in document-view.tsx
         *  only). */}
        {mode === "read" ? (
          <button type="button" aria-label="Edit document" onClick={() => setMode("edit")}>
            ✏️ Edit
          </button>
        ) : (
          <>
            <span data-dm-mode-indicator>Editing</span>
            <button type="button" aria-label="Done editing" onClick={() => setMode("read")}>
              Done
            </button>
          </>
        )}
        <button
          type="button"
          onMouseDown={preserveEditorFocus}
          onClick={handleCommentClick}
          disabled={dirty || markerAdopt.editingLocked}
          aria-disabled={dirty || markerAdopt.editingLocked}
        >
          Comment on selection
        </button>
      </div>
      <div style={{ display: "flex", alignItems: "flex-start", position: "relative" }}>
        <EditorSurface
          initialDoc={props.initialDoc}
          onDocChange={handleDocChange}
          onReady={handleReady}
          // This harness always shows the raw buffer (#1460 U4 deleted the
          // rendered CM surface; #1461 U5.5 the hidden one), relying on
          // `readOnly` to gate whether the buffer accepts edits.
          readOnly={markerAdopt.editingLocked || mode !== "edit"}
          onSelectionChange={setCmSelection}
        />
        {/* ENH-3e/3f: floating bubble toolbar — see document-view.tsx's own
         *  SelectionBubble usage for the full rationale behind each `visible`
         *  clause; this harness has no version-preview concept so that clause
         *  is simply omitted. */}
        <SelectionBubble
          view={marginViewAccess}
          selection={cmSelection}
          visible={mode === "edit" && !markerAdopt.editingLocked && composing === null}
          onComment={handleCommentClick}
          commentDisabled={dirty || markerAdopt.editingLocked}
        />
        {marginGeometry ? (
          <AnnotationMargin
            geometry={marginGeometry}
            markers={parseMarkers(doc).annotations}
            onReply={!(dirty || markerAdopt.editingLocked) ? handleReply : undefined}
            onResolve={!(dirty || markerAdopt.editingLocked) ? handleResolve : undefined}
          />
        ) : null}
      </div>
      {composing ? (
        <CommentComposer
          anchor={composing.anchor}
          quote={composing.quote}
          submitting={markerAdopt.editingLocked}
          // Standalone demo shell: no workspace participant sweep, so the
          // typeahead candidate list is empty (mentions still extract as
          // name-only refs at submit time).
          participants={[]}
          onSubmit={(text) => {
            void handleSubmitComment(text);
          }}
          onCancel={() => {
            setComposing(null);
            setAnchorStale(false);
          }}
        />
      ) : null}
      {composing && anchorStale ? (
        <p role="alert" data-dm-anchor-stale>
          The selected text changed since you started this comment — cancel and re-select to continue.
        </p>
      ) : null}
      {/* Review iteration 2: parity fix — this harness previously had no
       *  adopt-failure banner or retry() wiring at all (silent-failure-hunter
       *  HIGH finding), leaving `editingLocked` permanently `true` with no
       *  visible recovery if `trySilentRefresh()` ever failed while driving
       *  this component. Reuses the exact same banner document-view.tsx
       *  renders. */}
      {markerAdopt.adoptState.status === "failed" ? (
        <MarkerAdoptFailureBanner op={markerAdopt.adoptState.op} onRetry={markerAdopt.retry} />
      ) : null}
    </div>
  );
}
