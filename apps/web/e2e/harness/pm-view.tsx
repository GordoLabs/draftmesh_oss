import { useCallback, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import type { Editor } from "@tiptap/core";
import { parseMarkers, serializeMarker, type Annotation } from "@draftmesh/contracts";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { pmMarginGeometry } from "../../src/editor/margin-geometry";
import { AnnotationMargin } from "../../src/editor/annotation-margin";
import { MarkerBodyLayer } from "../../src/editor/marker-body-layer";
import { EditorSurface } from "../../src/editor/editor-view";

// #1460 U4 (spec D5): View (Read) is a mode of the one mounted ProseMirror
// view — `editable: false`, with the margin chips, gutter badges and the block
// 💬 drawn over it. This harness mounts exactly that, with none of the app's
// chrome, for the specs that need a REAL BROWSER (layout, native selection,
// clipboard): annotation-margin, copy-selection, read-mode-first-drag,
// block-comment-list-item and marker-chip. It replaces the CM6 rendered-surface
// harnesses (editor, editor-list, editor-with-marker, editor-shell) that U4
// deleted with that surface.
//
//   ?mount=pm-view                 "# Plan / The quick brown fox." (no marker)
//   ?mount=pm-view&seed=marker     the same, one open comment on "brown"
//   ?mount=pm-view&seed=list       a heading and a four-item list (#208 part B)
//   ?mount=pm-view&seed=tables     a paragraph, then a small, a locked, a wordy and an over-wide table
//
// A "Code" button swaps the PM surface for the CodeMirror buffer (surface
// "code", read-only) over the same bytes, as document-view does in Code mode.
//
// Recorded on window for the specs:
//   __blockComment     the source range the 💬 handed up, and its quote
//   __receivedMarkerOps  every resolve an annotation chip confirmed

const SEED_ANNOTATION: Annotation = {
  type: "comment",
  id: "seed-1",
  author: null,
  status: "open",
  replies: [],
  payload: { text: "seed comment" },
  spliceByteOffset: 0, // unused by serializeMarker; position is where it's embedded below
};
const seedMarker = serializeMarker(SEED_ANNOTATION);
if (!seedMarker.ok) throw new Error(`pm-view harness: failed to build seed marker: ${seedMarker.error}`);

const PLAIN_DOC = "# Plan\n\nThe quick brown fox.\n";
const MARKER_DOC = `# Plan\n\nThe quick ${seedMarker.marker}brown fox.\n`;
const LIST_DOC =
  "# Setup requirements\n\n" +
  "- **R1.** A new admin can complete setup\n" +
  "- **R2.** Every step is resumable\n" +
  "- **R3.** Invitations sent during setup are delivered\n" +
  "- **R4.** Setup is idempotent\n";
const WORDS = "A fairly long sentence that has to wrap inside its cell once the table runs out of room";
const row = (cells: string[]): string => `| ${cells.join(" | ")} |\n`;
// The second table's rows are uneven, so the projection locks it as an island.
const TABLES_DOC = [
  "A paragraph before the tables.\n",
  row(["A", "B"]) + row(["---", "---"]) + row(["1", "2"]),
  row(["A", "B"]) + row(["---", "---"]) + row(["1", "2", "3"]),
  row(["One", "Two", "Three"]) + row(["---", "---", "---"]) + row([WORDS, WORDS, WORDS]),
  row(Array.from({ length: 16 }, (_, i) => `Column header ${i}`)) + row(Array(16).fill("---")) + row(Array(16).fill("x")),
].join("\n");

declare global {
  interface Window {
    __blockComment?: { from: number; to: number; quote: string };
    __receivedMarkerOps?: Array<{ markerId: string; status: string }>;
  }
}

function seedDoc(): string {
  const seed = new URLSearchParams(window.location.search).get("seed");
  if (seed === "marker") return MARKER_DOC;
  if (seed === "list") return LIST_DOC;
  if (seed === "tables") return TABLES_DOC;
  return PLAIN_DOC;
}

export function PmViewHarness(): JSX.Element {
  const doc = useMemo(seedDoc, []);
  const markers = useMemo(() => parseMarkers(doc).annotations, [doc]);
  const ref = useRef<PmEditorHandle>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [code, setCode] = useState(false);

  // StrictMode (harness.tsx) builds a throwaway editor first: prefer the one
  // the handle holds now, and never measure a destroyed one. The handle is
  // read at call time for the parse: `onReady` can fire before the ref is set.
  const handleReady = useCallback((e: Editor) => {
    if (!e.isDestroyed) setEditor(e);
  }, []);
  const geometry = useMemo(() => {
    const live = ref.current?.editor ?? null;
    const target = live !== null && !live.isDestroyed ? live : editor;
    if (target === null || target.isDestroyed) return null;
    return pmMarginGeometry(target, () => ref.current!.getParse());
  }, [editor]);

  const onBlockComment = useCallback(
    (from: number, to: number) => {
      window.__blockComment = { from, to, quote: doc.slice(from, to) };
    },
    [doc]
  );
  const onResolve = useCallback((markerId: string) => {
    (window.__receivedMarkerOps ??= []).push({ markerId, status: "resolved" });
  }, []);

  return (
    <div>
      <button
        type="button"
        aria-pressed={code}
        onClick={() => {
          setEditor(null);
          setCode((c) => !c);
        }}
      >
        Code
      </button>
      <div style={{ display: "flex", alignItems: "flex-start", position: "relative" }}>
        <div data-testid="pm-host" style={{ flex: 1, position: "relative", minWidth: 0 }}>
          {code ? (
            <div data-testid="cm-code">
              <EditorSurface initialDoc={doc} onDocChange={() => {}} readOnly />
            </div>
          ) : (
            <PmEditor ref={ref} source={doc} mode="view" onReady={handleReady} onBlockComment={onBlockComment} />
          )}
          {geometry !== null && !code ? (
            <MarkerBodyLayer geometry={geometry} markers={markers} onMarkerClick={() => {}} />
          ) : null}
        </div>
        {geometry !== null && !code ? (
          <AnnotationMargin geometry={geometry} markers={markers} onResolve={onResolve} />
        ) : null}
      </div>
    </div>
  );
}
