import type { Editor as PmEditorInstance } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { RefObject } from "react";
import type { AnchorHint } from "../../workspaces/selection-anchor";
import type { PmEditorHandle } from "../../editor/pm/pm-editor";
import type { ParseResult } from "../../editor/pm/md-to-pm";
import { domRangeToPm } from "../../editor/pm/pm-hydrate";
import {
  pmContainingBlockAnchor,
  pmReprojectedSelectionAnchor,
  pmSelectionToAnchor,
  type PmAnchorFailureReason,
  type PmAnchorResult,
} from "../../editor/pm/pm-selection-anchor";
import { pmPositionToSourceOffset } from "../../editor/pm/pm-suggest-payload";
import { alignEditSelection } from "../../editor/pm/pm-edit-anchor-align";
import { islandElementForSelection, islandNodeForElement, type IslandSelection } from "../../editor/pm/pm-island-anchor";
import type { DocMode } from "../doc-mode-memory";
import { currentPmParseFor, pmRangeTouchesPending } from "./helpers";

/**
 * The PM anchor readers of `DocumentView`, moved verbatim (#1407 Phase 3) into
 * a factory called on every render at the position the group held and
 * destructured to the same names. Never memoized: each render gets fresh
 * closures over that render's values, exactly as the declarations had.
 */
export function pmAnchorReaders({
  mode,
  pmMounted,
  readyPmEditor,
  pmRef,
  docText,
}: {
  mode: DocMode;
  pmMounted: boolean;
  readyPmEditor: PmEditorInstance | null;
  pmRef: RefObject<PmEditorHandle | null>;
  docText: () => string | null;
}) {
  /** True when the Suggesting surface is the live PM editor (Phase 2b flip).
   *  Suggest-only uses (the Suggest verb, the suggest-flush path) key off
   *  this; anchoring a comment keys off `pmAnchorSurfaceActive` below. */
  const pmSuggestActive = mode === "suggest" && readyPmEditor !== null;
  /** #605: true when the PM surface is live, so a Comment/Ask anchors through
   *  PM (#1461 U5.5: no CM6 stack is mounted then). #1460 U4: View (Read) included —
   *  every mode but Code. */
  const pmAnchorSurfaceActive = pmMounted && readyPmEditor !== null;

  /**
   * The (doc, from, to) a PM anchor is computed over. Suggesting maps the live
   * doc as-is. Editing (#605) first goes through `alignEditSelection`: the
   * live doc there can hold empty paragraphs or split lists that its own
   * serialization re-parses differently, and a raw top-level index would
   * quote the wrong block — so a live doc that no longer lines up with its
   * source fails CLOSED ("unmappable"), never guesses.
   */
  /**
   * #1460 U4 (S12/S16): the PM range a selection-driven action reads. An
   * editable view's state selection follows the DOM. A non-editable one — View
   * (Read), or a read-only grant — need not: the reader's drag is a native DOM
   * selection that ProseMirror's state may not have caught up with, so there
   * the live DOM range is mapped through `posAtDOM`; with no DOM selection
   * the state selection stands. Null when a non-collapsed DOM selection lies
   * (even partly) outside the view, or cannot be mapped: there is a selection,
   * and none of it is the document's — callers refuse it as unmappable rather
   * than fall back to a stale state selection. Never dispatches (some callers
   * run during render). Read it AFTER any parse-first call, so the positions
   * are against the hydrated doc.
   */
  function pmSelectionRange(editor: PmEditorInstance): { from: number; to: number } | null {
    const { from, to } = editor.state.selection;
    if (editor.view.editable) return { from, to };
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (sel === null || sel.rangeCount === 0) return { from, to };
    const range = sel.getRangeAt(0);
    const root = editor.view.dom;
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
      return sel.isCollapsed ? { from, to } : null;
    }
    // The same endpoint mapping as the hydration paths: an endpoint inside a
    // still-pending block covers that whole block, so `pmRangeTouchesPending`
    // refuses it until the block is projected rather than truncating there.
    const mapped = domRangeToPm(editor.view, range);
    return mapped === null ? null : { from: mapped.from, to: mapped.to };
  }

  /** #1460 U4: `currentPmParseFor` over this view's mounted editor and its
   *  current content (#1461 U5.2: `docText()`, memoized — and, untouched, the
   *  projection's own source, so a read-only view still gets its baseline). */
  function currentPmParse(editor: PmEditorInstance): ParseResult {
    return currentPmParseFor(editor, pmRef.current, docText() ?? "");
  }

  function pmAnchorInputs(
    editor: PmEditorInstance,
    from: number,
    to: number,
    parse: ParseResult
  ): { doc: PMNode; from: number; to: number } | null {
    if (mode !== "edit") return { doc: editor.state.doc, from, to };
    const aligned = alignEditSelection(editor.state.doc, from, to, parse);
    return aligned.ok ? { doc: aligned.doc, from: aligned.from, to: aligned.to } : null;
  }

  /**
   * PM-surface anchor for the popup. Returns null whenever
   * `pmAnchorSurfaceActive` is false. Not memoized: called from click
   * handlers and from render (for the per-selection disabled reasons below),
   * and a fresh parse per call is cheap enough at popup-click/render
   * frequency (see pm-selection-anchor.ts's header comment).
   */
  function currentPmAnchorResult(): PmAnchorResult | null {
    if (!pmAnchorSurfaceActive || readyPmEditor === null) return null;
    // Parse FIRST: in an editable view still hydrating (#1451 U1b) this call
    // projects the remaining blocks into the editor, which moves every
    // position below them — a position read before it would be stale. A
    // read-only view (#1460 U4) is never hydrated here (this runs during
    // render): its selection's blocks were projected when it settled
    // (`hydratePmSelectionBlocks`), and one still touching a pending block is
    // refused as unmappable.
    const parse = currentPmParse(readyPmEditor);
    const selected = pmSelectionRange(readyPmEditor);
    if (selected === null) return { ok: false, reason: "unmappable" };
    const { from, to } = selected;
    if (from === to) return { ok: false, reason: "empty" };
    if (pmRangeTouchesPending(readyPmEditor, from, to)) return { ok: false, reason: "unmappable" };
    const inputs = pmAnchorInputs(readyPmEditor, from, to, parse);
    if (inputs === null) return { ok: false, reason: "unmappable" };
    return pmSelectionToAnchor(inputs.doc, inputs.from, inputs.to, parse);
  }

  /** #1187: the island (a table, a code block) the live DOM selection sits
   *  wholly inside on a PM surface, or null. PM's own selection never follows
   *  a drag inside an island (its NodeView swallows the events), so this reads
   *  the native selection the menu itself was positioned from. */
  function currentPmIslandSelection(): IslandSelection | null {
    if (!pmAnchorSurfaceActive || readyPmEditor === null) return null;
    const root = readyPmEditor.view.dom;
    const el = islandElementForSelection(window.getSelection(), root);
    return el === null ? null : islandNodeForElement(readyPmEditor.state.doc, root, el);
  }

  /** The containing-block fallback a Comment takes when its selection touches
   *  a marker (see `currentCommentAnchor`), through the same Editing-mode
   *  alignment as `currentPmAnchorResult`. */
  function currentPmContainingBlockAnchor(): AnchorHint | null {
    if (!pmAnchorSurfaceActive || readyPmEditor === null) return null;
    // Parse first (#1451 U1b): see currentPmAnchorResult.
    const parse = currentPmParse(readyPmEditor);
    const selected = pmSelectionRange(readyPmEditor);
    if (selected === null) return null;
    const pos = selected.from;
    if (pmRangeTouchesPending(readyPmEditor, pos, pos)) return null;
    const inputs = pmAnchorInputs(readyPmEditor, pos, pos, parse);
    if (inputs === null) return null;
    return pmContainingBlockAnchor(inputs.doc, inputs.from, parse);
  }

  /** #1455: the whole-block anchor a Comment or Ask takes when its selection
   *  is `unmappable` because it sits in one arm-3 (`reprojected`) block (no
   *  position inside one maps to a source offset; on main such a block was an
   *  island, commented whole through `islandCommentAnchor`). Through the same
   *  Editing-mode alignment as `currentPmAnchorResult`: an unaligned doc stays
   *  refused. Null for any other unmappable selection. */
  function currentPmReprojectedBlockAnchor(): AnchorHint | null {
    if (!pmAnchorSurfaceActive || readyPmEditor === null) return null;
    // Parse first (#1451 U1b): see currentPmAnchorResult.
    const parse = currentPmParse(readyPmEditor);
    const selected = pmSelectionRange(readyPmEditor);
    if (selected === null || selected.from === selected.to) return null;
    const { from, to } = selected;
    if (pmRangeTouchesPending(readyPmEditor, from, to)) return null;
    const inputs = pmAnchorInputs(readyPmEditor, from, to, parse);
    if (inputs === null) return null;
    return pmReprojectedSelectionAnchor(inputs.doc, inputs.from, inputs.to, parse);
  }

  /** The block-level anchor a Comment or Ask falls back to when the fine PM
   *  anchor fails for `reason`, or null when that reason stays refused:
   *  `marker-span` takes the containing block (touching a marker chip rules
   *  out only a fine quote), `unmappable` in an arm-3 block takes that block
   *  (#1455). Shared by `currentCommentAnchor` and the popup's gating so the
   *  buttons are enabled exactly when the click would find an anchor. */
  function currentPmCommentFallbackAnchor(reason: PmAnchorFailureReason): AnchorHint | null {
    if (reason === "marker-span") return currentPmContainingBlockAnchor();
    if (reason === "unmappable") return currentPmReprojectedBlockAnchor();
    if (reason === "multi-block" && mode === "view") return currentPmMultiBlockAnchor();
    return null;
  }

  /** #1460 U4: Read has always taken a Comment or Ask across blocks — the
   *  rendered CodeMirror surface quoted the raw source between the two
   *  endpoints — and Read is now the PM surface, whose fine anchor refuses
   *  `multi-block`. So on Read a Comment/Ask takes that source slice, mapped
   *  from both endpoints. Never a Suggest (a suggestion's anchor is exact),
   *  never across a marker envelope, and Suggest/Edit keep their refusal. */
  function currentPmMultiBlockAnchor(): AnchorHint | null {
    if (!pmAnchorSurfaceActive || readyPmEditor === null) return null;
    // Parse first (#1451 U1b): see currentPmAnchorResult.
    const parse = currentPmParse(readyPmEditor);
    const selected = pmSelectionRange(readyPmEditor);
    if (selected === null || selected.from === selected.to) return null;
    const { from, to } = selected;
    if (pmRangeTouchesPending(readyPmEditor, from, to)) return null;
    const inputs = pmAnchorInputs(readyPmEditor, from, to, parse);
    if (inputs === null) return null;
    const start = pmPositionToSourceOffset(inputs.doc, inputs.from, parse);
    const end = pmPositionToSourceOffset(inputs.doc, inputs.to, parse);
    if (start === null || end === null || end.offset <= start.offset) return null;
    const quote = parse.source.slice(start.offset, end.offset);
    if (quote.trim() === "" || quote.includes("<!--")) return null;
    return { quote, spliceByteOffset: start.offset };
  }

  return {
    pmSuggestActive,
    pmAnchorSurfaceActive,
    pmSelectionRange,
    currentPmParse,
    pmAnchorInputs,
    currentPmAnchorResult,
    currentPmIslandSelection,
    currentPmCommentFallbackAnchor,
  };
}
