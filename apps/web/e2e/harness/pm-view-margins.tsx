// Harness for e2e/pm-view-margins.spec.ts (#1460 U4; margins, chips, focused
// anchor, hydration — first written as an adversarial-verify repro). Imported by the spec through the
// harness's Vite server (`/@fs/…`), never registered as a `?mount=` case. It
// mounts what document-view mounts for a markdown doc on the PM surface: ONE
// PmEditor whose `mode` prop changes in place, the MarkerBodyLayer and the
// AnnotationMargin over `pmMarginGeometry`, and the focused-anchor cue.
import { createElement, useCallback, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import { createRoot } from "react-dom/client";
import type { Editor } from "@tiptap/core";
import { parseMarkers, serializeMarker, type Annotation } from "@draftmesh/contracts";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { pmMarginGeometry } from "../../src/editor/margin-geometry";
import { AnnotationMargin } from "../../src/editor/annotation-margin";
import { MarkerBodyLayer } from "../../src/editor/marker-body-layer";
import { setPmFocusedAnchor } from "../../src/editor/pm/pm-focused-anchor";

type Mode = "view" | "suggest" | "edit";

interface VerifyWindow {
  __V_DOC__?: string;
  __v?: {
    editor: () => Editor | null;
    handle: () => PmEditorHandle | null;
    setMode: (m: Mode) => void;
    focus: (markerId: string | null) => void;
  };
}

function App({ doc }: { doc: string }): JSX.Element {
  const markers = useMemo(() => parseMarkers(doc).annotations, [doc]);
  const ref = useRef<PmEditorHandle>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [mode, setMode] = useState<Mode>("view");
  const onReady = useCallback((e: Editor) => {
    if (!e.isDestroyed) setEditor(e);
  }, []);
  const geometry = useMemo(() => {
    const live = ref.current?.editor ?? null;
    const target = live !== null && !live.isDestroyed ? live : editor;
    if (target === null || target.isDestroyed) return null;
    return pmMarginGeometry(target, () => ref.current!.getParse(), { getSource: () => doc });
  }, [editor, doc]);

  const w = window as unknown as VerifyWindow;
  w.__v = {
    editor: () => ref.current?.editor ?? null,
    handle: () => ref.current,
    setMode,
    focus: (id) => {
      const e = ref.current?.editor;
      const h = ref.current;
      if (e == null || h == null) return;
      setPmFocusedAnchor(e, id === null ? null : (markers.find((m) => m.id === id) ?? null), doc, () => h.getParse());
    },
  };

  return createElement(
    "div",
    { style: { display: "flex", alignItems: "flex-start", position: "relative" } },
    createElement(
      "div",
      { "data-testid": "v-host", style: { flex: 1, position: "relative", minWidth: 0, marginLeft: 24 } },
      createElement(PmEditor, { ref, source: doc, mode, onReady }),
      geometry !== null ? createElement(MarkerBodyLayer, { geometry, markers, onMarkerClick: () => {} }) : null
    ),
    geometry !== null ? createElement(AnnotationMargin, { geometry, markers }) : null
  );
}

/** Build a doc from `blocks`, putting each marker's envelope right after its (unique) quote. */
export function buildDoc(blocks: string[], marks: Array<{ id: string; block: number; quote: string }>): string {
  const out = blocks.slice();
  for (const m of marks) {
    const ser = serializeMarker({
      type: "comment",
      id: m.id,
      author: null,
      status: "open",
      replies: [],
      payload: { text: `comment ${m.id}` },
      spliceByteOffset: 0,
      anchor: m.quote,
    } as unknown as Annotation);
    if (!ser.ok) throw new Error(ser.error);
    const text = out[m.block]!;
    const at = text.indexOf(m.quote);
    if (at < 0) throw new Error(`quote ${m.quote} not in block ${m.block}`);
    out[m.block] = text.slice(0, at + m.quote.length) + ser.marker + text.slice(at + m.quote.length);
  }
  return out.join("\n\n") + "\n";
}

export function mount(doc?: string): void {
  doc ??= (window as unknown as VerifyWindow).__V_DOC__ ?? "";
  const host = document.createElement("div");
  host.id = "pm-view-margins-root";
  document.body.appendChild(host);
  createRoot(host).render(createElement(App, { doc }));
}
