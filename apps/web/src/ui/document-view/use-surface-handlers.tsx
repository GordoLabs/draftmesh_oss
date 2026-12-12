import { useEffect, useMemo, useRef, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { EditorView } from "@codemirror/view";
import type { Editor as PmEditorInstance } from "@tiptap/core";
import type { DocReadState } from "../../workspaces/doc-read-store";
import { useCmViewAccess } from "../../editor/cm-view-access";
import { cmCodeMarginGeometry, pmMarginGeometry } from "../../editor/margin-geometry";
import type { PmEditorHandle } from "../../editor/pm/pm-editor";
import { setPmFocusedAnchor } from "../../editor/pm/pm-focused-anchor";
import { tableSuggestionViews, type TableSuggestionView } from "../suggestion-table";
import { derivePanelMarkerSets } from "./helpers";

/**
 * The panel derivations of `DocumentView` (the panel's marker sets and the
 * suggestion tables), moved verbatim (#1407 Phase 3). Called at the position
 * the group held in the component.
 */
export function usePanelDerivations({ state }: { state: DocReadState }) {
  // #501: the panel's marker sets, derived once per `markers` array rather
  // than once per render. `validMarkers` reaches MarkerBodyLayer and the
  // margin, whose layout effects are keyed on it — a fresh array per keystroke
  // re-ran them (and re-painted every chip in code mode) for nothing.
  const panelMarkerSets = useMemo(
    () => (state.status === "loaded" ? derivePanelMarkerSets(state.markers) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a pure function of the markers array
    [state.status === "loaded" ? state.markers : null]
  );
  // #1172 Unit 3: the table view of each suggestion on a table's rows, keyed
  // by marker id, over the read the markers' offsets index. Keyed on that read
  // (never the live buffer), so typing does not re-render the memoized chips.
  const suggestionTables = useMemo(
    () =>
      state.status === "loaded"
        ? tableSuggestionViews(state.content, state.markers)
        : new Map<string, TableSuggestionView>(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a pure function of the read
    [state.status === "loaded" ? state.content : null, state.status === "loaded" ? state.markers : null]
  );

  return { panelMarkerSets, suggestionTables };
}

/**
 * The margin geometry of `DocumentView` (the CM view accessor, the CM and PM
 * margin geometries) and the focused-thread paint and selection-escape
 * effects, moved verbatim (#1407 Phase 3). Called at the position the group
 * held, after the `readyView` state and before `handleReady`, so the two
 * effects keep their order. `readyView` enters as a hook argument, never a
 * prop (#409).
 */
export function useMarginGeometry({
  readyView,
  state,
  pmRef,
  readyPmEditor,
  pmMounted,
  selectedMarkerId,
  setSelectedMarkerId,
  docText,
  lastSaved,
}: {
  readyView: EditorView | null;
  state: DocReadState;
  pmRef: RefObject<PmEditorHandle | null>;
  readyPmEditor: PmEditorInstance | null;
  pmMounted: boolean;
  selectedMarkerId: string | null;
  setSelectedMarkerId: Dispatch<SetStateAction<string | null>>;
  docText: () => string | null;
  lastSaved: string;
}) {
  // Issue #409: the three layers below take the view as an ACCESSOR, never as
  // the object itself — see editor/cm-view-access.ts. Gating on THIS value
  // rather than on `readyView` is what keeps TypeScript's aliased-condition
  // narrowing reaching the JSX that needs a non-null one.
  const readyViewAccess = useCmViewAccess(readyView);
  // #1460 U4: the margin layers read a `MarginGeometry`, never the view. A
  // plain object of closures (#409), memoized on the view so its identity keys
  // the layers' subscriptions.
  const cmMarginGeometry = useMemo(() => (readyView === null ? null : cmCodeMarginGeometry(readyView)), [readyView]);
  // #1460 U4 (spec D5, §7 item 9): the same layers over the PM surface, in
  // every PM mode. The projection baseline is the editor's own (`getParse`,
  // read through the handle captured with the ready editor — it reads the
  // editor's own ref, so it stays current). The markers' offsets are in the
  // loaded read's bytes, which an Edit stretch moves away from the baseline:
  // `getSource` tells the geometry so, and it then resolves over the whole
  // projected doc rather than the stale block map.
  const markerSourceRef = useRef<string | null>(null);
  markerSourceRef.current = state.status === "loaded" ? state.content : null;
  const pmGeometry = useMemo(() => {
    const handle = pmRef.current;
    if (readyPmEditor === null || handle === null) return null;
    return pmMarginGeometry(readyPmEditor, () => handle.getParse(), {
      getSource: () => markerSourceRef.current ?? handle.getParse().source,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the ready editor; the handle and source are read through refs.
  }, [readyPmEditor]);
  // Never the CM geometry while PM is mounted (#1461 U5.5: there is no
  // CodeMirror view then).
  const marginGeometry = pmMounted ? pmGeometry : cmMarginGeometry;

  /**
   * #406 Phase 2: light the focused thread's anchor in the prose, and put it
   * out again.
   *
   * #1460 U4: the ProseMirror surface is the reading surface in every mode but
   * Code, so the PM painter serves them all (the CodeMirror one is gone: Code
   * shows raw bytes, where a lit anchor has no meaning). Keyed on
   * `readyPmEditor`, so a comment deep-link into Read paints once the editor
   * arrives a commit after load. Depends on `markers` as well as the id so a
   * thread whose anchor moved (a silent refresh after someone else's edit) is
   * repainted where it now is rather than left lighting the old span.
   */
  useEffect(() => {
    const loadedMarkers = state.status === "loaded" ? state.markers : [];
    const marker =
      selectedMarkerId === null
        ? null
        : (loadedMarkers.find((m) => m.id === selectedMarkerId) ?? null);
    // THE THIRD ARGUMENT IS THE MARKDOWN THE MARKER'S OFFSETS ARE IN — not a
    // label: the painter resolves the anchor by slicing `source` at the
    // marker's offsets (`anchorRangeFor`), so a string that is not the
    // document resolves to null for every real offset. Hence the content the
    // mounted doc stands for right now (`docText()`, #1461 U5.2: an adopt
    // re-projects synchronously, so there is no in-flight lag to track).
    const pmHandle = pmRef.current;
    const pmEditor = pmHandle?.editor;
    if (pmHandle != null && pmEditor != null) {
      // #1460 U4 (spec D11): with the editor's baseline, only the marker's own
      // block is hydrated, never the whole document.
      setPmFocusedAnchor(pmEditor, marker, docText() ?? lastSaved, () => pmHandle.getParse());
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `state` is the
    // whole load result; only its marker list matters here.
  }, [selectedMarkerId, readyPmEditor, state]);

  /**
   * ONE WAY OUT OF THE SELECTION, in three shapes: Escape, a click on the
   * prose that is not a marker, and a doc change (handled by the seed guard).
   * A click INSIDE the rail is not "looking somewhere else" — that is where
   * the selected chip lives.
   */
  useEffect(() => {
    if (selectedMarkerId === null) return;
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") setSelectedMarkerId(null);
    }
    function onPointerDown(event: MouseEvent): void {
      const target = event.target instanceof Element ? event.target : null;
      if (target === null) return;
      if (target.closest("[data-dm-inspector]") !== null) return;
      if (target.closest("[data-dm-marker-id]") !== null) return;
      if (target.closest("[data-dm-doc-scroll]") === null) return;
      setSelectedMarkerId(null);
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown, true);
    };
  }, [selectedMarkerId]);

  return { readyViewAccess, marginGeometry };
}
