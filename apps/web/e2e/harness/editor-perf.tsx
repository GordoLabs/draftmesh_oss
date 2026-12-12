import { useCallback, useEffect, useRef, useState } from "react";
import type { JSX } from "react";
import type { Editor } from "@tiptap/core";
import { PmEditor } from "../../src/editor/pm/pm-editor";

// #1451 U1 (spec specs/one-model-editor-design.md, phone performance gate):
// mounts ONE editor surface over a large markdown document so
// e2e/perf-large-doc.spec.ts can time first paint, scrolling and typing.
//
//   ?mount=editor-perf&surface=pm-view   PmEditor in View mode (the Read surface)
//   ?mount=editor-perf&surface=pm-edit   PmEditor, editable (the Edit surface)
//
// #1460 U4 deleted the CM6 rendered View, so its `cm-view` baseline surface is
// gone; the spec gates first paint on an absolute ceiling derived from the
// last recorded cm-view baseline instead (see perf-large-doc.spec.ts).
//
// The document is never bundled: the spec injects it as
// `window.__DM_PERF_DOC__` (an init script) from a path outside the repo,
// because the real large documents are product content.
//
// Timing contract: `performance.mark("perf-mount-start")` is taken once,
// before the editor is constructed (PmEditor parses its source during render,
// so the mark precedes that render); after the editor reports ready, the
// SECOND requestAnimationFrame callback — i.e. after the first frame that
// contains the editor has been painted — sets `window.__DM_PERF_READY__` to
// the elapsed ms and flips `data-testid="perf-ready"` on.

type Surface = "pm-view" | "pm-edit";

interface PerfWindow {
  __DM_PERF_DOC__?: unknown;
  __DM_PERF_READY__?: number;
  __pm?: Editor;
}

const MOUNT_MARK = "perf-mount-start";
// Module-level so StrictMode's double render/effect cannot re-take the mark
// or report readiness twice.
let markTaken = false;
let readyReported = false;

function perfWindow(): PerfWindow {
  return window as unknown as PerfWindow;
}

function takeMountMark(): void {
  if (markTaken) return;
  markTaken = true;
  performance.mark(MOUNT_MARK);
}

/** Reports ready on the second animation frame; returns a canceller. */
function reportReadyAfterPaint(onReady: () => void): () => void {
  let second = 0;
  const first = requestAnimationFrame(() => {
    second = requestAnimationFrame(() => {
      if (readyReported) return;
      readyReported = true;
      const mark = performance.getEntriesByName(MOUNT_MARK)[0];
      perfWindow().__DM_PERF_READY__ = performance.now() - (mark?.startTime ?? 0);
      onReady();
    });
  });
  return () => {
    cancelAnimationFrame(first);
    if (second) cancelAnimationFrame(second);
  };
}

function readSurface(): Surface | null {
  const s = new URLSearchParams(window.location.search).get("surface");
  return s === "pm-view" || s === "pm-edit" ? s : null;
}

function PmPerf({ doc, view, onReady }: { doc: string; view: boolean; onReady: () => void }): JSX.Element {
  // The mark must precede the render that parses `doc` (useEditor builds the
  // ProseMirror doc during PmEditor's first render).
  takeMountMark();
  const cancelRef = useRef<(() => void) | null>(null);
  const handleReady = useCallback(
    (editor: Editor) => {
      cancelRef.current?.();
      cancelRef.current = reportReadyAfterPaint(() => {
        // StrictMode builds a throwaway editor first; expose the one that is
        // actually mounted (PmEditor's own `__pmEditor` DOM back-reference).
        const dom = document.querySelector(".ProseMirror") as (HTMLElement & { __pmEditor?: Editor }) | null;
        perfWindow().__pm = dom?.__pmEditor ?? editor;
        onReady();
      });
    },
    [onReady]
  );
  useEffect(() => () => cancelRef.current?.(), []);
  return (
    <div data-testid="pm-host">
      <PmEditor source={doc} mode={view ? "view" : "edit"} onReady={handleReady} />
    </div>
  );
}

export function EditorPerfHarness(): JSX.Element {
  const [ready, setReady] = useState(false);
  const onReady = useCallback(() => setReady(true), []);
  const raw = perfWindow().__DM_PERF_DOC__;
  const surface = readSurface();
  if (typeof raw !== "string") return <div data-testid="perf-no-doc">no __DM_PERF_DOC__</div>;
  if (surface === null) return <div data-testid="perf-no-surface">unknown ?surface=</div>;
  return (
    <div data-surface={surface}>
      <PmPerf doc={raw} view={surface === "pm-view"} onReady={onReady} />
      {ready ? <div data-testid="perf-ready" hidden /> : null}
    </div>
  );
}
