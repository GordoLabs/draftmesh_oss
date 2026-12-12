// jsdom-only test helper for driving the CM6 editor imperatively.
//
// SPIKE-ER-01 found that fireEvent-driven typing/selection against a real
// CM6 contentDOM is unreliable under jsdom — tests instead dispatch changes/
// selections directly against the live `EditorView` (see
// apps/web/test/editor/thesis-roundtrip.test.tsx for the established
// pattern). Tests that mount `EditorShell`/`EditorSurface` directly can get
// the view via an `onReady`/`onViewReady` prop; full-`<App/>` integration
// tests that render `DocumentView` several context layers down cannot thread
// such a prop, so they read the DOM-scoped `__cmView` back-reference that
// `editor/editor-view.tsx`'s `EditorSurface` attaches to its host element
// instead (never a module-level global — scoped to that exact DOM node).
//
// Not exported from test/helpers.ts: that file is documented DOM-free/safe
// for node-env tests; this one is jsdom-only by construction.

import type { EditorView } from "@codemirror/view";

interface CmHostElement extends HTMLElement {
  __cmView?: EditorView;
}

/** Locate the live CM6 `EditorView` mounted somewhere under `container`
 *  (defaults to the whole `document`). Throws if no editor is mounted, so a
 *  test that mis-times this call fails loudly rather than silently no-oping
 *  on `undefined`. */
export function getCmView(container: ParentNode = document): EditorView {
  const host = container.querySelector<CmHostElement>('[data-testid="cm-host"]');
  if (host?.__cmView == null) {
    throw new Error("getCmView: no live EditorView found — is the CM6 editor mounted?");
  }
  return host.__cmView;
}

/** Same as getCmView, but returns null instead of throwing (for call sites
 *  that need to poll via `waitFor`/`vi.waitFor` until the editor mounts). */
export function tryGetCmView(container: ParentNode = document): EditorView | null {
  const host = container.querySelector<CmHostElement>('[data-testid="cm-host"]');
  return host?.__cmView ?? null;
}

/**
 * Dispatch the events a COMPLETED selection gesture produces: the selection
 * change itself, then the pointer release that ends the gesture.
 *
 * The selection popups deliberately stay hidden until the gesture is over
 * (see `src/ui/selection-settle.ts` — a popup summoned on the first
 * intermediate selection of a drag would sit under the moving cursor), so a
 * bare `selectionchange` no longer summons them. Releasing the pointer is the
 * timer-free way to say "the drag finished", which keeps these tests off fake
 * timers entirely.
 */
export function fireSelectionGesture(): void {
  document.dispatchEvent(new Event("selectionchange"));
  endSelectionGesture();
}

/** The gesture-end half of `fireSelectionGesture`, for the CM6 surface: there
 *  the selection is driven imperatively through `view.dispatch` rather than
 *  the DOM Selection API, so there is no `selectionchange` to fire — only the
 *  pointer release that tells `SelectionBubble` the drag is over. */
export function endSelectionGesture(): void {
  document.dispatchEvent(new Event("pointerup"));
}
