import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { JSX } from "react";
import { EditorCodeHarness } from "./editor-code";
import { PmViewHarness } from "./pm-view";
import { DeepLinkAppHarness } from "./deep-link-app";
import { SearchPaletteAppHarness } from "./search-palette-app";
import { OpaqueDocAppHarness } from "./opaque-doc-app";
import { EditorPerfHarness } from "./editor-perf";

// NOTE: the doc-connected-agents harness is deliberately NOT a `?mount=` case
// here. It needs the app's real stylesheet (a modal with no `position: fixed`
// is not a modal anyone can verify), and importing that from a module
// index.html also loads would restyle every existing spec on this page. It has
// its own entry instead: `agents.html` → `agents-main.tsx`.

// The harness dispatches on ?mount=… so each spec mounts exactly one component
// in isolation. Cases are registered here as Phase 1/2 add components.
//
// P1-1: `spike-er-01` was removed — its own synthetic widget documented a
// click-into-source decision (Task 2.x) that no longer exists, exercising a
// function (`selectionToSourceRange`) with no production callers left. See
// e2e/spike-er-01.spec.ts's removal note (git history) for the full account.
//
// #1460 U4: the CM6 rendered-surface mounts (`editor`, `editor-list`,
// `editor-with-marker`, `editor-shell`) went with that surface; `pm-view`
// mounts the ProseMirror View that replaced it.
function pickMount(): JSX.Element {
  const which = new URLSearchParams(window.location.search).get("mount");
  switch (which) {
    case "editor-code":
      return <EditorCodeHarness />;
    case "pm-view":
      return <PmViewHarness />;
    case "deep-link-app":
      return <DeepLinkAppHarness />;
    case "search-palette-app":
      return <SearchPaletteAppHarness />;
    case "opaque-doc-app":
      return <OpaqueDocAppHarness />;
    case "editor-perf":
      return <EditorPerfHarness />;
    default:
      return <div data-testid="harness-empty">no mount</div>;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>{pickMount()}</StrictMode>
);
