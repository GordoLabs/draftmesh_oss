import { useEffect, type Dispatch, type RefObject, type SetStateAction } from "react";
import { EditorView } from "@codemirror/view";
import { EditorSelection } from "@codemirror/state";
import type { Editor as PmEditorInstance } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Telemetry } from "../../connection/telemetry";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { MarkerOpStore } from "../../workspaces/marker-op-store";
import type { AnchorHint } from "../../workspaces/selection-anchor";
import { docString } from "../../editor/editor-state";
import type { PmEditorHandle } from "../../editor/pm/pm-editor";
import { hydratePendingRangeFor, type ParseResult } from "../../editor/pm/md-to-pm";
import {
  CODE_SUGGEST_MOVED_REASON,
  pmCodeSuggestRewrite,
  type CodeSuggestPayload,
} from "../../editor/pm/pm-selection-anchor";
import {
  islandCommentAnchor,
  islandSuggestTarget,
  pmTableSuggestTarget,
  type CellSuggestionOutcome,
  type IslandSuggestTarget,
} from "../../editor/pm/pm-island-anchor";
import { TABLE_MOVED_REASON } from "../../editor/pm/pm-table-cell-text";
import { tableRowSourceSpan, tableRowSuggestTarget } from "../../editor/pm/pm-table-row-suggest";
import type { TableRowInfo } from "../../editor/pm/pm-table-view";
import { anchorFromCurrentSelection } from "../../editor/annotation-controller";
import { anchorFromBlockRange, tableSafeCommentAnchor } from "../../editor/anchor-hints";
import { withTypeoverRefusal, type TypeoverSaveState } from "../typeover-save-status";
import type { DocMode } from "../doc-mode-memory";
import { READ_MENU_OFFSET_PX, hydratePmSelectionBlocks } from "./helpers";
import { unmappableSelectionNotice } from "./banners";
import type { pmAnchorReaders } from "./pm-anchor-readers";
import type { useComposerState } from "./use-panel-state";
import type { useProseInteraction } from "./use-prose-interaction";
import type { useHtmlFrameBridge } from "./use-html-frame-bridge";

/** ReadSelectionMenu's position for the live DOM selection — the same
 *  arithmetic as the `selectionchange` effect's `measure()`, but null (not the
 *  origin) when the host has no geometry, so a re-anchor is a no-op there. */
function measureSelectionMenuPos(
  container: HTMLElement | null
): { top: number; left: number } | null {
  if (container === null || typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (sel === null || sel.rangeCount === 0 || sel.isCollapsed) return null;
  try {
    const range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) return null;
    const rect = range.getClientRects().item(0) ?? range.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0) return null;
    const c = container.getBoundingClientRect();
    return { top: rect.top - c.top - READ_MENU_OFFSET_PX, left: Math.max(0, rect.left - c.left) };
  } catch {
    return null;
  }
}

/**
 * The selection composer entry points of `DocumentView` (Comment, Ask and
 * Suggest edit from a selection, the HTML-frame comment, the table-row
 * suggestion and the block-hover comment), the floating-anchor re-measure and
 * the island "Edit in code view" reveal, moved verbatim (#1407 Phase 3). Called
 * at the position `handleIslandDeepLink` held, so the island-reveal effect keeps
 * its order and stays a parent effect: it relies on `EditorSurface`'s `onReady`
 * child effect having set `viewRef`. The handlers are plain functions re-made on
 * every render, exactly as the declarations were; nothing is memoized.
 */
export function useSelectionComposer({
  switchMode,
  setPendingCodeReveal,
  pendingCodeReveal,
  mode,
  viewRef,
  readyView,
  state,
  telemetry,
  pmAnchorSurfaceActive,
  readyPmEditor,
  pmRef,
  currentPmIslandSelection,
  docText,
  currentPmAnchorResult,
  currentPmCommentFallbackAnchor,
  readSelPos,
  setReadSelPos,
  proseContainerRef,
  pmSelectionRange,
  setSelectionNotice,
  flushNow,
  composing,
  setComposing,
  setAnchorStale,
  markerOpStore,
  expandCommentsPanel,
  htmlFrameSelection,
  canEditByCapability,
  currentPmParse,
  pmSuggestActive,
  setTypeoverSave,
  flushPendingSuggestionsAndWait,
}: {
  switchMode: (next: DocMode, opts?: { confirmed?: boolean; then?: () => void }) => Promise<boolean>;
  setPendingCodeReveal: Dispatch<SetStateAction<{ sourceFrom: number; kind: string; rawText: string } | null>>;
  pendingCodeReveal: { sourceFrom: number; kind: string; rawText: string } | null;
  mode: DocMode;
  viewRef: RefObject<EditorView | null>;
  readyView: EditorView | null;
  state: DocReadState;
  telemetry: Telemetry | undefined;
  pmAnchorSurfaceActive: boolean;
  readyPmEditor: PmEditorInstance | null;
  pmRef: RefObject<PmEditorHandle | null>;
  currentPmIslandSelection: ReturnType<typeof pmAnchorReaders>["currentPmIslandSelection"];
  docText: () => string | null;
  currentPmAnchorResult: ReturnType<typeof pmAnchorReaders>["currentPmAnchorResult"];
  currentPmCommentFallbackAnchor: ReturnType<typeof pmAnchorReaders>["currentPmCommentFallbackAnchor"];
  readSelPos: ReturnType<typeof useProseInteraction>["readSelPos"];
  setReadSelPos: ReturnType<typeof useProseInteraction>["setReadSelPos"];
  proseContainerRef: RefObject<HTMLDivElement | null>;
  pmSelectionRange: ReturnType<typeof pmAnchorReaders>["pmSelectionRange"];
  setSelectionNotice: ReturnType<typeof useProseInteraction>["setSelectionNotice"];
  flushNow: () => Promise<{ ok: boolean }>;
  composing: ReturnType<typeof useComposerState>["composing"];
  setComposing: ReturnType<typeof useComposerState>["setComposing"];
  setAnchorStale: Dispatch<SetStateAction<boolean>>;
  markerOpStore: MarkerOpStore;
  expandCommentsPanel: () => void;
  htmlFrameSelection: ReturnType<typeof useHtmlFrameBridge>["htmlFrameSelection"];
  canEditByCapability: boolean;
  currentPmParse: ReturnType<typeof pmAnchorReaders>["currentPmParse"];
  pmSuggestActive: boolean;
  setTypeoverSave: Dispatch<SetStateAction<TypeoverSaveState>>;
  flushPendingSuggestionsAndWait: () => Promise<void>;
}) {
  /** STORY-007: an island's "Edit in code view" button was activated from
   *  inside the live PM editor. Flips to code mode — #1461 U5.3 (spec D6): a
   *  switch that saves first and mounts Code on the saved bytes — then, once
   *  that Code view is up (`pendingCodeReveal`, consumed by the effect
   *  below), locates the island's bytes in it by content: `sourceFrom` was a
   *  parse-time offset into the PRE-edit source and goes stale the moment any
   *  edit lands before it, so the nearest occurrence of the verbatim raw bytes
   *  is used instead, with `sourceFrom` itself only as a last-resort fallback
   *  if the bytes can no longer be found verbatim (e.g. a suggestion accepted
   *  mid-island). On a signed document the switch waits on the confirm; the
   *  positioning then runs only after it, never on Cancel. */
  function handleIslandDeepLink(sourceFrom: number, kind: string, rawText: string): void {
    void switchMode("code", { then: () => setPendingCodeReveal({ sourceFrom, kind, rawText }) });
  }

  // #1461 U5.3 (S40): place the island's caret once Code's view is mounted on
  // the saved bytes. EditorSurface's `onReady` (a child effect) has already
  // run by the time this parent effect does, so `viewRef` is the new view.
  useEffect(() => {
    if (pendingCodeReveal === null || mode !== "code" || viewRef.current === null) return;
    setPendingCodeReveal(null);
    positionIslandInCode(pendingCodeReveal.sourceFrom, pendingCodeReveal.kind, pendingCodeReveal.rawText);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- positionIslandInCode reads refs and the loaded state
  }, [pendingCodeReveal, mode, readyView]);

  function positionIslandInCode(sourceFrom: number, kind: string, rawText: string): void {
    const view = viewRef.current;
    if (view) {
      const doc = docString(view);
      let bestPos = -1;
      let bestDist = Infinity;
      if (rawText.length > 0) {
        let idx = doc.indexOf(rawText);
        while (idx !== -1) {
          const dist = Math.abs(idx - sourceFrom);
          if (dist < bestDist) {
            bestDist = dist;
            bestPos = idx;
          }
          idx = doc.indexOf(rawText, idx + 1);
        }
      }
      const pos = bestPos !== -1 ? bestPos : Math.max(0, Math.min(sourceFrom, doc.length));
      view.dispatch({
        selection: EditorSelection.cursor(pos),
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
    }
    if (state.status === "loaded") {
      telemetry?.emit("web.edit.island_deep_link", { ws: state.ws, kind });
    }
  }

  /** The anchor a Comment (or, #250, an Ask) would be written against, from
   *  whichever surface currently owns the selection. Extracted verbatim from
   *  `handleCommentClick` so the Ask entry point uses the SAME derivation —
   *  including the marker-span containing-block fallback — rather than a
   *  second, subtly-different one. `null` means "nothing to anchor to": the
   *  caller opens no composer. */
  function currentCommentAnchor(): AnchorHint | null {
    let anchor: AnchorHint | null;
    // Phase 2b: PM anchor path — live since suggest mode mounts PmEditor
    // (see `pmSuggestActive`'s doc comment), and since #605 in Editing too
    // (`pmAnchorSurfaceActive`).
    if (pmAnchorSurfaceActive) {
      // #1460 U4 (spec D11): event-time (Comment / Ask clicks, ⌘⌥M), so the
      // selection's pending blocks are projected before it is read.
      hydratePmSelectionBlocks(readyPmEditor, pmRef.current?.getParse().source ?? "");
      // #1187: a selection inside an island comments on the island itself.
      const island = currentPmIslandSelection();
      if (island !== null) return islandCommentAnchor(window.getSelection(), docText() ?? "", island);
      const result = currentPmAnchorResult();
      if (result === null) return null;
      if (result.ok) {
        // #1172 Unit 4: in an editable table a cell selection quotes text that
        // occurs once in it, as the code-view path below does.
        anchor = tableSafeCommentAnchor(docText() ?? "", result.hint);
      } else {
        // Comment (unlike Suggest below) may fall back to the containing
        // block's own anchor, mirroring the block-hover 💬 affordance —
        // touching a marker chip only rules out a fine-grained quote, not
        // commenting on the block at all; and (#1455) a selection in an
        // arm-3 block, which maps no fine quote, comments on that block.
        // Every other failure stays refused.
        anchor = currentPmCommentFallbackAnchor(result.reason);
        if (anchor === null) return null;
      }
    } else {
      const view = viewRef.current;
      if (!view) return null;
      const source = docString(view);
      anchor = anchorFromCurrentSelection(view, source);
      // #1172 Unit 2: a table selection quotes text that occurs once in it.
      if (anchor !== null) anchor = tableSafeCommentAnchor(source, anchor);
    }
    return anchor;
  }

  /** Place a selection composer beside its anchor when the popup has no
   * geometry (such as the Code-view bubble). Its textarea focuses on mount;
   * putting the fallback above the article can scroll the reader to the top. */
  function composerPositionForAnchor(anchor: AnchorHint): { top: number; left: number } | null {
    if (readSelPos !== null) return readSelPos;
    const container = proseContainerRef.current;
    if (container === null) return null;
    try {
      const view = viewRef.current;
      const rect = pmAnchorSurfaceActive && readyPmEditor !== null
        ? readyPmEditor.view.coordsAtPos((pmSelectionRange(readyPmEditor) ?? readyPmEditor.state.selection).from)
        : view?.coordsAtPos(
            Math.max(0, Math.min(anchor.spliceByteOffset, view.state.doc.length))
          );
      if (rect === null || rect === undefined) return null;
      const containerRect = container.getBoundingClientRect();
      return { top: rect.bottom - containerRect.top, left: Math.max(0, rect.left - containerRect.left) };
    } catch {
      return null;
    }
  }

  async function handleCommentClick(): Promise<void> {
    const anchor = currentCommentAnchor();
    if (anchor === null) {
      setSelectionNotice(unmappableSelectionNotice("comment"));
      return;
    }
    if (!(await flushNow()).ok) return;
    setSelectionNotice(null);
    setComposing({ kind: "comment", anchor, quote: anchor.quote, pos: composerPositionForAnchor(anchor) });
    setAnchorStale(false);
    markerOpStore.reset();
    expandCommentsPanel();
    if (state.status === "loaded") {
      telemetry?.emit("web.comment.start", { ws: state.ws, source: "selection" });
    }
  }

  /** #250 D1: "Ask" from the selection bubble / read-mode selection menu.
   *  Identical to `handleCommentClick` in every respect but the composer mode
   *  — same anchor derivation, same panel expansion, same store reset. The
   *  start telemetry stays `web.comment.start`: asking is a comment-scope
   *  authoring act, and a separate key buys nothing here. */
  async function handleAskClick(): Promise<void> {
    const anchor = currentCommentAnchor();
    if (anchor === null) {
      setSelectionNotice(unmappableSelectionNotice("question"));
      return;
    }
    if (!(await flushNow()).ok) return;
    setSelectionNotice(null);
    setComposing({ kind: "question", anchor, quote: anchor.quote, pos: composerPositionForAnchor(anchor) });
    setAnchorStale(false);
    markerOpStore.reset();
    expandCommentsPanel();
    if (state.status === "loaded") {
      telemetry?.emit("web.comment.start", { ws: state.ws, source: "selection" });
    }
  }

  /** "Comment" activated from the ReadSelectionMenu over the HTML doc-frame.
   *  The anchor was already mapped when the bridge message arrived (the host
   *  can never re-read the frame's selection on demand — opaque origin), so
   *  this only has to hand the stashed anchor to the same composer → marker-op
   *  pipeline `handleCommentClick` uses. An unlocatable (fallback) anchor is
   *  carried through deliberately: the comment is preserved as an orphaned
   *  marker rather than discarded. */
  async function handleHtmlFrameComment(): Promise<void> {
    if (htmlFrameSelection === null) return;
    const { anchor, fallback } = htmlFrameSelection;
    if (!(await flushNow()).ok) return;
    setComposing({
      kind: "comment",
      anchor,
      quote: anchor.quote,
      pos: readSelPos,
      ...(fallback ? { unverifiableAnchor: true as const } : {}),
    });
    setAnchorStale(false);
    markerOpStore.reset();
    expandCommentsPanel();
    if (state.status === "loaded") {
      telemetry?.emit("web.comment.start", { ws: state.ws, source: "selection" });
    }
  }

  /** P1-2: "Suggest edit" activated from the ReadSelectionMenu. Mirrors
   *  `handleCommentClick` exactly, but opens the SuggestionComposer instead
   *  of CommentComposer. */
  /** #1172 Unit 2: Suggest edit on a table island's cell, or why not. Null
   *  when the selection isn't inside an island on the Suggest surface. */
  function currentIslandSuggestTarget(): IslandSuggestTarget | null {
    // #1460 U4: Suggest edit from Read anchors through PM too (anchoring
    // only — no capture), so the island, table and code rules hold there.
    if (!pmAnchorSurfaceActive) return null;
    const island = currentPmIslandSelection();
    if (island === null) return null;
    return islandSuggestTarget(window.getSelection(), docText() ?? "", island, canEditByCapability);
  }

  async function handleSuggestClick(): Promise<void> {
    let anchor: AnchorHint | null;
    let tableCell: { text: string; toPayload: (typed: string) => CellSuggestionOutcome } | undefined;
    let code: { rewrite: (payload: CodeSuggestPayload) => { anchor: AnchorHint; payload: CodeSuggestPayload } | { refused: string } } | undefined;
    // Phase 2b: same PM anchor path as handleCommentClick above — but a
    // suggestion anchor must always be exact, so there's no containing-block
    // fallback for any failure reason.
    // #1460 U4: event-time, so the selection's pending blocks are projected first.
    if (pmAnchorSurfaceActive) hydratePmSelectionBlocks(readyPmEditor, pmRef.current?.getParse().source ?? "");
    const islandTarget = currentIslandSuggestTarget();
    if (islandTarget !== null) {
      if (!islandTarget.ok) return;
      anchor = islandTarget.anchor;
      tableCell = { text: islandTarget.cellText, toPayload: islandTarget.toPayload };
    } else if (pmAnchorSurfaceActive) {
      const result = currentPmAnchorResult();
      if (result === null || !result.ok) return;
      anchor = result.hint;
      // #1172 Unit 5: a cell of an editable table node takes the cell
      // composer, under the same rule as a table island's cell.
      const tableTarget = pmTableSuggestTarget(docText() ?? "", result.hint, canEditByCapability);
      if (tableTarget !== null) {
        if (!tableTarget.ok) return;
        anchor = tableTarget.anchor;
        tableCell = { text: tableTarget.cellText, toPayload: tableTarget.toPayload };
      }
      // #1458: a selection in a fenced code block submits through the code
      // rewrite (whole-block replace when the typed text would close the fence).
      const editor = readyPmEditor;
      if (tableTarget === null && editor !== null) {
        const hint = result.hint;
        // #1460 U4: the hint's own block was projected with the selection
        // (`currentCommentAnchor`'s twin below); the rewrite runs again at
        // submit time, by which point the parse may be complete.
        const parseNow = (): ParseResult => {
          const source = docText() ?? "";
          hydratePendingRangeFor(editor.schema, source, hint.spliceByteOffset, hint.spliceByteOffset + hint.quote.length);
          return currentPmParse(editor);
        };
        if (pmCodeSuggestRewrite(parseNow(), hint, { op: "delete" }) !== null) {
          // Never falls back to the fine anchor: a quote that left its code
          // block is refused, not sent as typed.
          code = {
            rewrite: (payload) => pmCodeSuggestRewrite(parseNow(), hint, payload) ?? { refused: CODE_SUGGEST_MOVED_REASON },
          };
        }
      }
    } else {
      const view = viewRef.current;
      if (!view) return;
      anchor = anchorFromCurrentSelection(view, docString(view));
    }
    if (anchor === null) return;
    if (!(await flushNow()).ok) return;
    setComposing({
      kind: "suggestion",
      anchor,
      quote: anchor.quote,
      pos: composerPositionForAnchor(anchor),
      ...(tableCell !== undefined ? { tableCell } : {}),
      ...(code !== undefined ? { code } : {}),
    });
    setAnchorStale(false);
    markerOpStore.reset();
    expandCommentsPanel();
    if (state.status === "loaded") {
      telemetry?.emit("web.suggest.start", { ws: state.ws, source: "selection" });
    }
  }

  /**
   * #1172 Unit 6 (spec D9, Suggest column): "insert row below" / "delete
   * row" from the row menu or its keys under suggest capture. Opens the row
   * composer, or shows why not on the type-over strip, where a refused cell
   * type-over is explained too.
   *
   * Pending type-overs are flushed first, so the table's bytes in the source
   * are the ones the doc shows; the row is then found again by its table's
   * ordinal and row index, since the flush may re-project the doc.
   */
  async function handleSuggestRow(kind: "insert" | "delete", info: TableRowInfo): Promise<void> {
    if (!pmSuggestActive || state.status !== "loaded") return;
    const ws = state.ws;
    const refuse = (reason: string): void => {
      // #1512: carried like a flush refusal (`withTypeoverRefusal`), so it
      // rides beside the save the flush above may just have made rather
      // than replacing "Suggestion saved" and its note.
      setTypeoverSave((prev) => withTypeoverRefusal(prev, reason));
      telemetry?.emit("web.suggest.table_row", { kind, outcome: "refused" });
    };
    const tableOrdinal = (doc: PMNode, pos: number): number => {
      let ordinal = -1;
      let seen = 0;
      doc.forEach((node, offset) => {
        if (node.type.name !== "table") return;
        if (offset === pos) ordinal = seen;
        seen++;
      });
      return ordinal;
    };
    const before = pmRef.current?.editor;
    if (before == null || before.isDestroyed) return;
    const ordinal = tableOrdinal(before.state.doc, info.tablePos);
    if (ordinal === -1) return refuse(TABLE_MOVED_REASON);
    await flushPendingSuggestionsAndWait();
    if (!(await flushNow()).ok) return;
    const editor = pmRef.current?.editor;
    if (editor == null || editor.isDestroyed) return;
    const doc = editor.state.doc;
    let tablePos = -1;
    let seen = 0;
    doc.forEach((node, offset) => {
      if (node.type.name === "table" && seen++ === ordinal) tablePos = offset;
    });
    const table = tablePos === -1 ? null : doc.nodeAt(tablePos);
    if (table === null || table.childCount !== info.bodyRows + 1) return refuse(TABLE_MOVED_REASON);
    const source = docText() ?? "";
    const span = tableRowSourceSpan(doc, source, { ...info, tablePos });
    if (span === null) return refuse(TABLE_MOVED_REASON);
    const target = tableRowSuggestTarget(source, span, kind);
    if (!target.ok) return refuse(target.reason);
    const { anchor } = target;
    setComposing({
      kind: "suggestion",
      anchor,
      quote: anchor.quote,
      pos: composerPositionForAnchor(anchor),
      tableRow:
        target.kind === "insert"
          ? { kind: "insert", header: target.header, cells: target.cells, toPayload: target.toPayload }
          : { kind: "delete", header: target.header, cells: target.cells },
    });
    setAnchorStale(false);
    markerOpStore.reset();
    expandCommentsPanel();
    telemetry?.emit("web.suggest.table_row", { kind, outcome: "composer" });
    telemetry?.emit("web.suggest.start", { ws, source: "selection" });
  }

  // SEAM (#250 D5, still to land): the Needs-deciding block above the marker
  // list and the header open-questions badge. Both are derived from the
  // markers already in hand — `markers.filter(m => m.type === "question" && m.status === "open")`
  // — plus the `GET …/docs/{path}/questions` route for the detected
  // candidates. Nothing in the Ask path above needs to change for them: this
  // half owns creation only.

  /** WEB-011: block-hover 💬 affordance activated (pm-block-affordances.ts's
   *  `BlockCommentHandler`). `from`/`to` are the hovered block's own source
   *  range — turned into an `AnchorHint` here (the
   *  editor stack itself stays display-only) and routed through the exact
   *  same composer → marker-op path as `handleCommentClick`. */
  async function handleBlockComment(from: number, to: number, buttonRect: DOMRect): Promise<void> {
    // #1460 U4: on the PM surface (View) `from`/`to` are offsets in the
    // projection's own source (pm-block-affordances.ts reads them from the
    // block map), which is the content it stands for (#1461 U5.2:
    // `docText()`); the CM buffer only in Code.
    const view = viewRef.current;
    const source = pmRef.current?.editor != null ? docText() : view !== null ? docString(view) : null;
    if (source === null) return;
    const anchor = anchorFromBlockRange(source, from, to);
    if (anchor === null) return;
    if (!(await flushNow()).ok) return;
    const container = proseContainerRef.current;
    const containerRect = container?.getBoundingClientRect();
    const pos = containerRect === undefined
      ? null
      : {
          top: buttonRect.bottom - containerRect.top,
          left: Math.max(0, buttonRect.left - containerRect.left),
        };
    setComposing({ kind: "comment", anchor, quote: anchor.quote, pos });
    setAnchorStale(false);
    markerOpStore.reset();
    expandCommentsPanel();
    if (state.status === "loaded") {
      telemetry?.emit("web.comment.start", { ws: state.ws, source: "block-hover" });
    }
  }
  /** The composer anchor's top within the prose — the CM6/PM geometry
   *  `composerPositionForAnchor` uses, without its `readSelPos` shortcut. Null
   *  where there is no geometry (jsdom), which makes the re-anchor a no-op. */
  function anchorTopInProse(anchor: AnchorHint): number | null {
    const container = proseContainerRef.current;
    if (container === null) return null;
    try {
      const view = viewRef.current;
      const rect =
        pmAnchorSurfaceActive && readyPmEditor !== null
          ? readyPmEditor.view.coordsAtPos((pmSelectionRange(readyPmEditor) ?? readyPmEditor.state.selection).from)
          : view?.coordsAtPos(Math.max(0, Math.min(anchor.spliceByteOffset, view.state.doc.length)));
      if (rect === null || rect === undefined) return null;
      if (rect.top === 0 && rect.bottom === 0 && rect.left === 0) return null;
      return rect.top - container.getBoundingClientRect().top;
    } catch {
      return null;
    }
  }
  /** Site 22: before a fold reflows the prose, note where the floating
   *  composer's anchor sits; after it, move the composer by exactly the
   *  distance its anchor moved (keeping whichever convention opened it), and
   *  re-measure ReadSelectionMenu from the live selection. */
  function captureFloatingAnchors(): (() => void) | null {
    const open = composing;
    const composerAnchor = open !== null && open.pos != null ? open.anchor : null;
    const composerTop0 = composerAnchor !== null ? anchorTopInProse(composerAnchor) : null;
    const hadMenu = readSelPos !== null;
    if (composerTop0 === null && !hadMenu) return null;
    return () => {
      if (hadMenu) {
        const next = measureSelectionMenuPos(proseContainerRef.current);
        if (next !== null) {
          setReadSelPos((cur) =>
            cur === null ||
            (Math.abs(cur.top - next.top) < 1 && Math.abs(cur.left - next.left) < 1)
              ? cur
              : next
          );
        }
      }
      if (composerAnchor !== null && composerTop0 !== null) {
        const top1 = anchorTopInProse(composerAnchor);
        if (top1 === null) return;
        const delta = top1 - composerTop0;
        if (Math.abs(delta) < 1) return;
        setComposing((cur) =>
          cur !== null && cur.anchor === composerAnchor && cur.pos != null
            ? { ...cur, pos: { top: cur.pos.top + delta, left: cur.pos.left } }
            : cur
        );
      }
    };
  }

  return {
    handleIslandDeepLink,
    handleCommentClick,
    handleAskClick,
    handleHtmlFrameComment,
    currentIslandSuggestTarget,
    handleSuggestClick,
    handleSuggestRow,
    handleBlockComment,
    captureFloatingAnchors,
  };
}
