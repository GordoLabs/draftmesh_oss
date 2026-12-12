import { useEffect, useRef } from "react";
import type { JSX } from "react";
import { EditorView } from "@codemirror/view";
import { createEditorState, loadEditorLanguage, setEditorLocked } from "./editor-state";
import type { DocFormat } from "@draftmesh/contracts";
import type { ImageUploader } from "../workspaces/asset-upload";

/** A DOM element carrying a test-only back-reference to its live `EditorView`
 *  (see the module doc comment below). */
interface CmHostElement extends HTMLDivElement {
  __cmView?: EditorView;
}

/** Thin React mount for the CM6 editor. #1461 U5.5: mounted only where
 *  CodeMirror is the document's model — markdown Code, every non-markdown
 *  document, and the editor-shell harness — and there its doc is the one
 *  source of truth; onDocChange is the ONLY outward data path.
 *  `onReady` (optional) hands the caller the live `EditorView` instance so it
 *  can drive further mutations via `view.dispatch` — the only sanctioned way
 *  to change the doc after mount (never a parallel string).
 *
 *  Test hook: the mounted host div also carries the live `EditorView` as a
 *  plain `__cmView` property (never a module-level global — scoped to this
 *  exact DOM node, so parallel tests/instances never collide). Full-`<App/>`
 *  integration tests that cannot thread an `onReady` prop down through
 *  DocumentView read `(host as CmHostElement).__cmView` to drive the editor
 *  imperatively, per SPIKE-ER-01 (fireEvent-driven typing/selection against a
 *  real CM6 contentDOM is unreliable under jsdom). */
export function EditorSurface(props: {
  initialDoc: string;
  onDocChange: (doc: string) => void;
  onReady?: (view: EditorView) => void;
  /** #1461 U5.5: the view is about to be destroyed (unmount or remount), so a
   *  caller holding it from `onReady` can let go of it. */
  onDestroy?: (view: EditorView) => void;
  readOnly?: boolean;
  onBlur?: () => void;
  /** The document's format (see `docFormatForPath`); defaults to "markdown".
   *  Unlike `readOnly` this has NO post-mount sync effect: format is
   *  a property of the document, and a different document always remounts this
   *  component (`key={seed.mountId}` at the document-view.tsx call site), so it
   *  can never change under a live view. */
  format?: DocFormat;
  onSelectionChange?: (range: { from: number; to: number }) => void;
  /** Issue #473: upload a pasted/dropped image in the markdown Code surface.
   *  The current function is read through a ref for every event because
   *  caller authority may change while this EditorView remains mounted. Only
   *  the Code surface carries the handler, and it also refuses read-only. */
  imageUpload?: ImageUploader;
  /** Issue #473: a failed image upload's user-facing message. */
  onImageUploadError?: (message: string) => void;
}): JSX.Element {
  const host = useRef<HTMLDivElement>(null);
  const viewInstanceRef = useRef<EditorView | null>(null);
  const onChange = useRef(props.onDocChange);
  onChange.current = props.onDocChange;
  const onReady = useRef(props.onReady);
  onReady.current = props.onReady;
  const onDestroy = useRef(props.onDestroy);
  onDestroy.current = props.onDestroy;
  const onBlur = useRef(props.onBlur);
  onBlur.current = props.onBlur;
  const onSelectionChange = useRef(props.onSelectionChange);
  onSelectionChange.current = props.onSelectionChange;
  const imageUpload = useRef(props.imageUpload);
  imageUpload.current = props.imageUpload;
  const onImageUploadError = useRef(props.onImageUploadError);
  onImageUploadError.current = props.onImageUploadError;
  // The readOnly value baked into the NEXT mount only — read imperatively so
  // mounting doesn't depend on (and therefore never remounts because of)
  // `props.readOnly` changing after mount. Kept in sync post-mount by the
  // dedicated effect below instead.
  const readOnlyAtMountRef = useRef(props.readOnly ?? false);
  readOnlyAtMountRef.current = props.readOnly ?? false;
  const formatAtMountRef = useRef<DocFormat>(props.format ?? "markdown");
  formatAtMountRef.current = props.format ?? "markdown";

  useEffect(() => {
    const view = new EditorView({
      state: createEditorState(props.initialDoc, (d) => onChange.current(d), {
        readOnly: readOnlyAtMountRef.current,
        onBlur: () => onBlur.current?.(),
        format: formatAtMountRef.current,
        onSelectionChange: (range) => onSelectionChange.current?.(range),
        // Keep one stable handler installed for markdown Code surfaces. Its
        // live getter makes a permission refresh effective without remounting
        // the view (and therefore without losing selection or undo history).
        imageUpload: {
          getUploader: () => imageUpload.current,
          onError: (message) => onImageUploadError.current?.(message),
        },
      }),
      parent: host.current!,
    });
    viewInstanceRef.current = view;
    (host.current as CmHostElement).__cmView = view;
    onReady.current?.(view);
    void loadEditorLanguage(view, formatAtMountRef.current);
    return () => {
      viewInstanceRef.current = null;
      onDestroy.current?.(view);
      delete (host.current as CmHostElement | null)?.__cmView;
      view.destroy();
    };
    // initialDoc identity change = a different document; remount. `readOnly`
    // is intentionally NOT a dependency here — review iteration 1 (marker-
    // byte divergence fix): document-view.tsx now toggles `readOnly` to lock
    // editing while a marker op is in flight / its canonical bytes are being
    // adopted, and remounting on every lock/unlock would destroy the live
    // EditorView's undo history and scroll position on every single comment.
    // See the readOnly-sync effect below and setEditorLocked's doc comment
    // (editor-state.ts) for the Compartment-based in-place toggle instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.initialDoc]);

  // Keep the mounted view's readOnly facet in sync with `props.readOnly`
  // WITHOUT remounting (see above). Guarded on an actual change so this
  // never fires a redundant no-op dispatch right after the mount effect
  // above already created the view with the same value.
  useEffect(() => {
    const view = viewInstanceRef.current;
    const readOnly = props.readOnly ?? false;
    if (view && view.state.readOnly !== readOnly) setEditorLocked(view, readOnly);
  }, [props.readOnly]);

  return <div data-testid="cm-host" ref={host} />;
}
