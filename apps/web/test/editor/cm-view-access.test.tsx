// @vitest-environment jsdom
//
// Issue #409: React 19's DEV render logger walks a component's props diff
// three levels deep and reads `$$typeof` off every object it meets. A live
// CM6 `EditorView` handed over as a prop puts `window` inside that budget
// (`view.observer.win`); the walker then ENTERS `window` and enumerates its
// own keys, one of which — `window[0]` — is the sandboxed HTML doc-frame's
// opaque-origin `contentWindow`. Reading `$$typeof` off that throws
// `SecurityError`, mid-`commitPassiveMountOnFiber`, which abandons the commit
// and leaves the frame with no `src`: a blank white box.
//
// `walkLikeReact` is a faithful port of react-dom's DEV walker
// (`addObjectToProperties` / `addValueToProperties`: own enumerable keys, `_`
// prefixes skipped, a value is read at every depth but only ENTERED while
// `indent < 3`), so these assertions are about the real hazard rather than a
// paraphrase of it. Entering `window` is the crash; merely reading it is not.

import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { cmViewAccess } from "../../src/editor/cm-view-access";

const hasOwn = Object.prototype.hasOwnProperty;

interface Walk {
  /** Every object the walker reads `$$typeof` off. */
  read: Set<unknown>;
  /** Every object it goes on to enumerate. A `window` here is the bug. */
  entered: Set<unknown>;
}

function walkLikeReact(props: object): Walk {
  const walk: Walk = { read: new Set(), entered: new Set() };
  const enter = (object: object, indent: number): void => {
    if (walk.entered.has(object)) return;
    walk.entered.add(object);
    for (const key in object) {
      if (!hasOwn.call(object, key) || key[0] === "_") continue;
      const value: unknown = (object as Record<string, unknown>)[key];
      if (value === null || typeof value !== "object") continue;
      walk.read.add(value);
      if (indent < 3) enter(value, indent + 1);
    }
  };
  enter(props, 0);
  return walk;
}

const views: EditorView[] = [];
function liveView(): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({ doc: "hello world", parent });
  views.push(view);
  return view;
}

afterEach(() => {
  while (views.length > 0) views.pop()?.destroy();
  document.body.innerHTML = "";
});

describe("the walker port", () => {
  it("enters a window three levels down, and stops one level short of four", () => {
    expect(walkLikeReact({ a: { b: { c: window } } }).entered).toContain(window);
    // One level deeper the walker still READS `$$typeof` off the window —
    // harmless, `window` is same-origin — but never enumerates it, so
    // `window[0]` is never touched. That level is the margin an accessor buys.
    const deep = walkLikeReact({ a: { b: { c: { d: window } } } });
    expect(deep.read).toContain(window);
    expect(deep.entered).not.toContain(window);
    expect(walkLikeReact({ a: { b: { c: { d: { e: window } } } } }).read).not.toContain(window);
  });

  it("never looks inside a function", () => {
    const access = (): object => ({ win: window });
    expect(walkLikeReact({ view: access }).read).not.toContain(window);
  });
});

describe("a CM6 EditorView across a prop boundary", () => {
  // Documents the hazard itself. If this ever fails, CodeMirror stopped
  // parking a `window` within reach of the walker — good news, and the cue to
  // re-read issue #409 before relaxing anything, NOT a broken app.
  it("makes the walker enter the global window when passed directly", () => {
    expect(walkLikeReact({ view: liveView() }).entered).toContain(window);
  });

  it("is opaque to the walker when passed as a CmViewAccess", () => {
    const walk = walkLikeReact({ view: cmViewAccess(liveView()) });
    expect(walk.read).not.toContain(window);
    expect(walk.entered).not.toContain(window);
  });
});
