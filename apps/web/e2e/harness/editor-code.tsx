import { useEffect, useRef } from "react";
import { EditorView } from "@codemirror/view";
import { createEditorState } from "../../src/editor/editor-state";

const DOC = "# Title\n\nAlpha paragraph.\n\nBeta paragraph.\n\nGamma paragraph.";

// The "code" surface (editor-state.ts) — a plain CM6 buffer, the raw
// markdown. This bare harness mounts that surface directly (no App chrome, no
// toolbar toggle), exercising createEditorState's code-view extension config
// on its own. Used by e2e/roundtrip.spec.ts.
export function EditorCodeHarness() {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const view = new EditorView({
      state: createEditorState(DOC, () => {}),
      parent: host.current!,
    });
    (window as any).__cm = view;
    return () => {
      view.destroy();
    };
  }, []);
  return <div ref={host} data-testid="cm-host" />;
}
