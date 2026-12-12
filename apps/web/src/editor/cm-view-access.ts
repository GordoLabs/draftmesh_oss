// How a live CodeMirror `EditorView` crosses a React prop boundary (issue #409).
//
// React 19's DEV build logs every commit onto the browser performance track,
// and for a component whose props changed it walks the props DIFF three
// levels deep (`logComponentRender` -> `addObjectDiffToProperties` ->
// `addValueToProperties`), reading `value.$$typeof` off every object it meets
// on the way. Handing an `EditorView` over as a prop puts a live CM6 object
// graph inside that walk, and CM6's DOMObserver holds the global window:
//
//     props.view  ->  .observer  ->  .win  ===  window
//
// Three levels is exactly the walker's budget, so it then enumerates
// `window`'s OWN enumerable keys — which include one numeric index per child
// browsing context. `window[0]` is the sandboxed HTML doc-frame's
// opaque-origin `contentWindow` (html-doc-frame.tsx never adds
// `allow-same-origin`, deliberately), and reading `$$typeof` off it throws
// `SecurityError`. The throw lands inside `commitPassiveMountOnFiber`, so
// React's commit is abandoned half-finished ("Should not already be working")
// and the iframe is left with no `src` at all: a blank white box that Refresh
// cannot fix. Dev builds only — `logComponentRender` does not exist in a
// production bundle — but it made opening any .html document a coin flip
// locally, and it made #408's runtime verification look broken.
//
// The fix keeps the view out of the walk entirely rather than severing the
// one path that happens to reach `window` today: props carry an ACCESSOR, and
// `typeof value === "function"` is a LEAF to the walker (it records the
// function's name and never looks inside). That holds at any depth, for
// whatever CM6's internals look like next, and for any other cross-origin
// frame this app grows.
//
// The rule this encodes, for any future prop: never put a live library object
// graph — a CM6 `EditorView`, a ProseMirror `EditorView`, anything that keeps
// a `window`, a `Document` or a frame on an own enumerable field — in a React
// prop. Hand over a function that returns it. (Plain DOM nodes are fine: their
// only own keys are React's own `__react*` expandos, which the walker skips.)

import { useMemo } from "react";
import type { EditorView } from "@codemirror/view";

/**
 * A live CM6 `EditorView`, carried across a prop boundary as a function so
 * React's DEV props walker treats it as a leaf. Call it to get the view.
 *
 * Identity is stable for as long as the underlying view is, so a consumer can
 * resolve it during render and use the RESOLVED view in effect deps exactly
 * as it used to use the prop itself.
 */
export type CmViewAccess = () => EditorView;

/** Wrap a view for a prop. Non-hook form, for tests and non-component code. */
export function cmViewAccess(view: EditorView): CmViewAccess {
  return () => view;
}

/**
 * The hook form: a `CmViewAccess` whose identity changes only when the view
 * does, so passing it as a prop causes no extra re-renders. `null` in (no
 * view mounted yet) is `null` out — callers that need a non-null view should
 * gate on THIS value rather than on the view, so TypeScript's aliased-
 * condition narrowing still reaches the JSX.
 */
export function useCmViewAccess(view: EditorView | null): CmViewAccess | null {
  return useMemo(() => (view === null ? null : () => view), [view]);
}
