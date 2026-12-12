// PmEditor — Phase 2a ProseMirror projection seam. Projects markdown source
// into a live Tiptap/ProseMirror doc (editable prose + locked opaqueBlock
// islands) and serializes it back to markdown on demand, preferring verbatim
// original bytes for every block the user hasn't touched. Still not mounted
// by any user-reachable flow — a later edit-mode story wires it into
// document-view.tsx and the mode-switching machinery behind onEditInCodeView.

import { forwardRef, memo, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AnyExtension, Editor } from "@tiptap/core";
import { Extension, getSchema } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorState, Plugin, Transaction } from "@tiptap/pm/state";
import { EditorContent, useEditor } from "@tiptap/react";
import type { Annotation } from "@draftmesh/contracts";

import { safeEmit, type Telemetry } from "../../connection/telemetry";
import { parseMarkdownToPm, parseMarkdownToPmProgressive, rememberPmParse, type ParseResult } from "./md-to-pm";
import { hasPendingBlocks, hydrationInputGuardPlugin, PM_HYDRATE_META, startProgressiveHydration, type Hydration } from "./pm-hydrate";
import { imageExtensions, type PmImageAssets } from "./pm-image";
import { ImageUploadExtension } from "./pm-image-upload";
import { PlainMarkdownPasteExtension } from "./pm-paste";
import type { ImageUploader } from "../../workspaces/asset-upload";
import { createIslandCodeEditGate, islandExtensions, ISLAND_GUARD_BYPASS } from "./pm-islands";
import { markerChipExtensions } from "./pm-marker-chips";
import { adoptVerifiedTables } from "./pm-block-serialize";
import { serializeDocument } from "./pm-serialize";
import { mapSelectionAcrossReprojection } from "./pm-reprojection-selection";
import { carrySoftWrapRecords } from "./pm-soft-wrap-join";
import { SuggestDel, SuggestIns } from "./pm-suggest-marks";
import { pmExtensions } from "./pm-schema";
import { SuggestCaptureExtension } from "./pm-suggest-capture";
import { TableEditingExtension } from "./pm-table-view";
import { TaskItemsExtension } from "./pm-task-items";
import { SectionHighlightExtension } from "./pm-section-highlight";
import { SlashMenuExtension, type SlashMenuSnapshot } from "./pm-slash-menu";
import { CodeBlockInputRuleExtension } from "./pm-code-block-create";
import { SlashMenu } from "./slash-menu";
import { TableRowMenuExtension, type TableRowMenuSnapshot, type TableRowSuggestKind } from "./pm-table-row-menu";
import { TableRowMenu } from "./table-row-menu";
import type { TableRowInfo } from "./pm-table-view";
import { requestFullFlush, scanPendingRegions, type PendingRegion, type SuggestFlushCause } from "./pm-suggest-regions";
import { stripPendingSuggestions, stripPendingSuggestionsInto } from "./pm-suggest-strip";
import { suggestionDecorExtensions } from "./pm-suggestion-decor";
import { pmDocRefExtension, refreshPmDocRefs } from "./pm-dm-references";
import { pmModeKey, type PmMode } from "./pm-mode";
import { BlockAffordancesExtension, type PmBlockCommentHandler, type PmHeadingLinkHandler } from "./pm-block-affordances";
import { ClipboardTextExtension } from "./pm-clipboard-text";
import type { DocRefResolver } from "../../workspaces/doc-ref-resolver";

const PENDING_SUGGEST_MARK_NAMES: readonly string[] = [SuggestIns.name, SuggestDel.name];

/**
 * #1460 U4: meta on `leaveSuggest`'s strip transaction. The strip only takes
 * back what was never written (pending marks), so its serialization equals the
 * source: it is not a user edit (`onEdited` does not fire for it).
 */
const PM_SUGGEST_STRIP_META = "pmSuggestStrip";

/**
 * #1461 U5.1: meta on the re-projection's whole-document replacement
 * (`handle.adopt`). It, and only it, marks that
 * replacement: ISLAND_GUARD_BYPASS is not enough, since a user's own table op
 * under Suggest capture carries that meta too (pm-table-view.ts). A
 * re-projection is not a user edit, so it neither sets `isEdited()` nor fires
 * `onEdited`.
 */
export const PM_REPROJECT_META = "pmReproject";

/** #1461 U5.1: one memo slot for `serialize()` — keyed on the parse, the doc and whether pending marks were stripped. */
interface SerializeMemo {
  readonly parse: ParseResult;
  readonly doc: PMNode;
  readonly stripped: boolean;
  /** `null` when serialization threw (reported once, for this key). */
  readonly markdown: string | null;
}

/**
 * #1460 U4: a fresh, empty undo history in `tr`. prosemirror-history takes a
 * transaction carrying its own plugin meta (`{ historyState }`) as the new
 * history state outright, and its `init` builds the empty one — both through
 * the plugin found in `state`, since neither the key nor the state class is
 * exported. No history plugin installed → nothing to reset.
 */
function resetHistory(state: EditorState, tr: Transaction): void {
  const plugin = state.plugins.find((candidate) => (candidate as Plugin & { key: string }).key === "history$");
  const init = plugin?.spec.state?.init;
  if (plugin === undefined || init === undefined) return;
  tr.setMeta(plugin, { historyState: init.call(plugin, {}, state) });
}
// #498: hoisted so `useEditor`'s per-render option comparison (identity, per
// key) never sees a fresh object — an inline `{ attributes: … }` literal made
// every render call `editor.setOptions`, which re-applies the view's props.
// All markdown typography in styles.css is .prose-dm-scoped (LAYOUT-006);
// without it the PM surface renders as Tailwind-preflight plain text and
// Editing/Suggesting look nothing like the Viewing render surface.
//
// scrollThreshold / scrollMargin are ProseMirror's own defaults, spelled out
// because a mode switch re-applies editorProps by MERGING (EditorView.setProps):
// leaving Edit must overwrite PM_EDIT_EDITOR_PROPS's values, not keep them.
const PM_EDITOR_PROPS = {
  attributes: { class: "prose-dm" },
  scrollThreshold: 0,
  scrollMargin: 5,
};
// Edit only: when the caret moves (typing, arrows) ProseMirror scrolls it into
// view, but by default only once it has left the scroll region's top edge, and
// then to 5px below it. In Edit that edge sits under the 48px sticky doc
// header AND the pinned formatting toolbar (one row ≈ 40px, two on a narrow
// pane), so a caret there was hidden and never scrolled. 128px treats that
// band as out of view. View and Suggest have no toolbar and keep the default.
// Hoisted like PM_EDITOR_PROPS: the identity changes only on a mode switch.
const PM_EDIT_EDITOR_PROPS = {
  ...PM_EDITOR_PROPS,
  scrollThreshold: { top: 128, right: 0, bottom: 0, left: 0 },
  scrollMargin: { top: 128, right: 5, bottom: 5, left: 5 },
};

/** First index at which `a` and `b` differ, or the shared length if one is a prefix of the other. */
function firstDivergentIndex(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return i;
  }
  return len;
}

export interface PmEditorHandle {
  /** The live Tiptap editor instance, or null before mount / after destroy. */
  readonly editor: Editor | null;
  /**
   * #1461 U5.1 (spec D1/D9): the markdown the doc stands for. Untouched
   * top-level blocks emit their original bytes verbatim. Memoized in one slot
   * keyed on (projection, doc, stripped), so two calls over one doc serialize
   * once, and a doc no user edit has touched since the last projection
   * returns that projection's source without serializing at all.
   *
   * In Suggest it returns `committedSource()` — the bytes with nothing
   * pending — never a serialization of pending marks. In DEV and test builds,
   * when the doc was edited, it also serializes the stripped doc once
   * (memoized) to run the leak backstop against it; a production build skips
   * that here and checks once in `leaveSuggest()`, which always does
   * (#1461 U5.4).
   *
   * A successful serialization outside Suggest becomes the committed source.
   * Returns `null` if serialization failed (reported via `onSerializeError`
   * once per doc) — the caller must treat `null` as "nothing to adopt", never
   * as an empty document.
   */
  serialize(): string | null;
  /** #1461 U5.1: whether a user edit (a doc-changing transaction that is not a projection, hydration, strip or mode change) has landed since the last projection. */
  isEdited(): boolean;
  /**
   * #1461 U5.1: the markdown the doc stands for with nothing pending — the
   * projected source, then each successful `serialize()` outside Suggest;
   * snapshotted when the mode enters Suggest.
   */
  committedSource(): string;
  /**
   * #1461 U5.1: re-project `content` into the mounted editor, always — even
   * when it equals the last projected source (an adopt after local edits
   * must land). #1461 U5.5: the only way content changes after mount;
   * `source` is read at mount only. Runs the pre-adopt
   * suggest flush and loss guard, maps the selection across the replacement,
   * and fires `onReprojected(content)`. `undoable: true` makes the
   * replacement one undo step (storage#281's combine apply in Edit: the
   * user's own edit, which ⌘Z must undo); otherwise it stays out of the
   * history, because an adopt carries bytes the host already owns (a marker
   * op, an external file change, a suggest flush landing) that "undo my last
   * keystroke" must never strip back out. Never undoable in Suggest: the
   * replacement runs the pre-adopt flush first, so undoing it would resurrect
   * pending marks that were already snapshotted and posted.
   */
  adopt(content: string, opts?: { undoable?: boolean }): void;
  /**
   * imperatively flush every current pending suggest-capture
   * region (`requestFullFlush(editor.view, "imperative")`). No-op outside
   * `mode: "suggest"`, before the editor exists, or when there are simply no
   * pending regions right now.
   */
  flushPendingSuggestions(): void;
  /**
   * #1460 U4: call before switching away from Suggest without unmounting
   * (to Edit, or View). Flushes every pending region (cause "imperative"),
   * then strips every pending suggestIns/suggestDel mark from the live doc in
   * one transaction that bypasses the island, table and capture guards, stays
   * out of the undo history, and is not a user edit (`onEdited` stays quiet; the stripped doc
   * serializes to the source). No-op before the editor exists or with nothing
   * pending.
   */
  leaveSuggest(): void;
  /**
   * #1460 U4: the projection baseline the serializer aligns against — its
   * blocks describe its source, and its top-level children are the editor's
   * own nodes wherever no edit has replaced them (hydration keeps them in
   * lock-step). What `pmMarginGeometry` reads; never hydrates.
   */
  getParse(): ParseResult;
}

export interface PmEditorProps {
  /** Markdown source to project — at MOUNT only (#1461 U5.5). A later change of this prop does nothing; re-project through `handle.adopt`, or remount (`key`). */
  source?: string;
  /** Island deep-link callback — reports the island's source offset, kind, and verbatim raw bytes (STORY-007: the caller re-locates the island in the CM6 buffer by content, since parse-time offsets go stale after edits). */
  onEditInCodeView?: (sourceFrom: number, kind: string, rawText: string) => void;
  /** #1187: whether the viewer can save in code view. False hides the islands' "Edit in code view" button and shows why the block is locked instead. Reactive; defaults to true. */
  codeViewEditable?: boolean;
  /** Marker chip click callback — keys the existing margin-card/list flows on marker id. */
  onMarkerClick?: (markerId: string) => void;
  /** Daemon-computed annotation state (orphaned/payloadInvalid) for rendering chips; response-only, not derivable from source bytes. */
  annotations?: Annotation[];
  /**
   * Issue #170: how the `image` NodeView resolves a document-relative image
   * target — the same `{ currentDocPath, fetchAsset }` pair the read surfaces
   * take (`DocAssetContextValue`, `AssetHydrationConfig`). Reactive, routed
   * through a ref below: document-view.tsx's `docAssets` is memoized on the
   * resolved doc path and the request closure, both of which legitimately
   * change while this editor stays mounted. Omitted/null means this surface
   * cannot fetch assets, and relative images render as alt text + filename —
   * never a bare relative `<img src>`.
   */
  assets?: PmImageAssets | null;
  /** STORY-007: mirrors EditorSurface's readOnly semantics — blocks user input only; programmatic dispatches (e.g. `handle.adopt`'s re-projection) are unaffected. Defaults to editable so existing scaffold/test call sites (pre-dating this prop) keep working. */
  readOnly?: boolean;
  /**
   * #1461 U5.1 (spec §7.2): fires, with no payload and no serialization,
   * after each user doc-changing transaction — not a projection, a
   * hydration, `leaveSuggest`'s strip or a mode change. Read through a ref.
   *
   * #1461 U5.4: the only per-transaction signal. The old `onDocChanged`
   * (fresh markdown after every doc change) is gone with its
   * whole-document serialize per keystroke; a caller that wants the bytes
   * asks `handle.serialize()` once, when it needs them.
   */
  onEdited?: () => void;
  /** #1461 U5.1: fires with the projected source after each re-projection (`handle.adopt`). Read through a ref. */
  onReprojected?: (source: string) => void;
  /**
   * STORY-009: fires with the live `Editor` instance as soon as `useEditor`
   * below returns one (the same point `ref.current.editor` starts reporting
   * it) — mirrors editor-shell.tsx's `onReady`/`handleReady` pattern for CM6
   * (document-view.tsx's `readyView` state). Deliberately wired via a
   * `useEffect` on the `editor` value itself, NOT Tiptap's own `onCreate`
   * option: `onCreate` fires from the Editor's `create` event, which Tiptap
   * core defers via `window.setTimeout(..., 0)` (see @tiptap/core's
   * `Editor.mount`) — a whole macrotask after `useEditor` already has a
   * non-null instance. Callers needing this to line up with `ref.current
   * .editor`'s own readiness (e.g. mounting a sibling toolbar component) would
   * otherwise see it lag behind by a tick for no benefit.
   */
  onReady?: (editor: Editor) => void;
  /**
   * Fires when `serializeDocument` throws a `PmSerializeError` inside
   * `serialize()` (a caller-initiated read — a save, a mode switch, a
   * compare), at most once per doc (#1461 U5.1's memo). This is a defensive
   * contract, not an expected path: pm-schema.ts's `pmExtensions()` is
   * curated to only expose types pm-block-serialize.ts handles, so this
   * should never actually fire — but nothing enforces that sync, so callers
   * must handle it rather than let a serialize failure silently diverge the
   * saved buffer from what's on screen.
   */
  onSerializeError?: (error: unknown) => void;
  /**
   * #1460 U4 (spec D5): the live mode of this one mounted editor. Reactive —
   * a change reconfigures in place and never remounts. Defaults to "edit".
   *
   *  - "edit": plain editing.
   *  - "suggest" (Phase 2b's capture): every doc-changing input becomes
   *    pending suggestIns/suggestDel marks instead of a direct edit.
   *  - "view": not editable (`editable: false`, the root kept focusable).
   *
   * Every extension is installed once; the mode-specific ones read it through
   * a getter (`modeRef` below) and stand aside outside their mode. On change
   * the editor dispatches a doc-unchanged `pmModeKey` meta transaction so
   * mode-dependent decorations and plugin views recompute. Undo never crosses
   * the Suggest boundary: that transaction also resets the history whenever it
   * enters or leaves "suggest" (see the mode effect below). A caller leaving
   * Suggest calls `leaveSuggest()` first, so nothing pending survives into
   * another mode.
   */
  mode?: PmMode;
  /** Telemetry sink for suggest-capture's `web.suggest.capture_blocked` event. Construction-time only. */
  telemetry?: Telemetry;
  /**
   * fires whenever the suggest-capture flush-trigger decides one
   * or more pending regions should flush — cursor-leave (typing/selection
   * moving off a pending span), blur, destroy (unmount), a pre-adopt full
   * flush (`reproject` below, BEFORE it wipes pending marks), or an imperative call via the handle's
   * `flushPendingSuggestions()`. This is an interface only: what `onFlush`
   * actually DOES with a flushed region (e.g. POSTing it) is a later story's
   * job. Suggest mode only; ignored otherwise. Routed through a ref (like
   * `onEdited`/`onReady` above) so the extension always calls the CURRENT
   * callback without needing to be reconstructed.
   */
  onSuggestFlush?: (regions: PendingRegion[], cause: SuggestFlushCause, doc: PMNode) => void;
  /**
   * #1172 Unit 6: a row suggestion asked for from the table row menu or its
   * Suggest keys (Mod-Alt-Enter insert below, Mod-Alt-Backspace remove).
   * Capture mode only: without it the Suggest row menu is not drawn and the
   * keys fall through. Routed through a ref (like `onSuggestFlush`).
   */
  onSuggestRow?: (kind: TableRowSuggestKind, info: TableRowInfo) => void;
  /**
   * Phase 2b: the re-projection's loss guard. When present,
   * `hasUnsnapshotPending` is consulted (capture mode only) right after the
   * pre-adopt full flush and right before the doc-wiping `replaceWith` — see
   * `reproject` below for the full rationale. Routed
   * through a ref (like `onSuggestFlush`) so it's always read fresh.
   */
  suggestGuard?: { hasUnsnapshotPending(doc: PMNode): boolean };
  /**
   * Issue #451: flush every pending suggest-capture region after this many
   * ms without a doc change (the idle trigger — see pm-suggest-regions.ts's
   * `SuggestFlushTriggerOptions.idleFlushMs`), so a type-over saves while the
   * caret is still inside it. Suggest mode only, construction-time-only;
   * omitted = no idle trigger.
   */
  suggestIdleFlushMs?: number;
  /**
   * Issue #473: upload a pasted/dropped image FILE and insert it as an image
   * node (see pm-image-upload.ts). Reactive (read through a ref at event
   * time); omitted/null means paste and drop behave exactly as before. Edit
   * mode only — Suggesting keeps its own drop block.
   */
  imageUpload?: ImageUploader | null;
  /** Issue #473: a failed image upload's user-facing message. Read through a ref. */
  onImageUploadError?: (message: string) => void;
  /**
   * Issue #883 (spec D5): resolves autodetected document references against
   * the workspace list, for the display-only `dm-autolink` decorations
   * (pm-dm-references.ts). Reactive: a new value (the list finished loading,
   * or changed) recomputes the decorations in place — never a remount, never
   * a doc change. Omitted/null → only GitHub references decorate.
   */
  docRefResolver?: DocRefResolver | null;
  /** Issue #883: the current document's workspace path, which relative
   *  references resolve against. Reactive, like `docRefResolver`. */
  docRefFromPath?: string | null;
  /**
   * Issue #883 (G2): follow a reference's or an explicit link's href —
   * View and Suggest on a plain click, Edit on ⌘-click (Ctrl-click off a Mac).
   * Returning `false` means "not handled": the click then places the caret
   * as usual. Read through a ref, so pass a stable function to keep this
   * component's memo across keystrokes.
   */
  onFollowLink?: (href: string) => boolean | void;
  /**
   * #1460 U4: the View mode's block-hover 💬 (pm-block-affordances.ts) —
   * called with the hovered block's, or list item's, SOURCE range. Absent → no
   * 💬 (the viewer cannot comment). Read through a ref; View only.
   */
  onBlockComment?: PmBlockCommentHandler;
  /** #1460 U4: the View mode's heading-hover 🔗, with the heading's source start. Read through a ref; View only. */
  onHeadingLink?: PmHeadingLinkHandler;
}

// #498: memoized — DocumentView re-renders for many reasons (#1461 U5: no
// longer per keystroke), and none of that concerns this editor unless one of
// its own props changed. Every
// callback prop is read through a freshness ref below, so skipping a render
// never leaves the editor calling a stale one: a changed callback identity is
// itself a prop change and re-renders.
export const PmEditor = memo(forwardRef<PmEditorHandle, PmEditorProps>(function PmEditor(
  {
    source,
    onEditInCodeView,
    codeViewEditable = true,
    onMarkerClick,
    annotations,
    assets,
    readOnly,
    onEdited,
    onReprojected,
    onReady,
    onSerializeError,
    mode = "edit",
    telemetry,
    onSuggestFlush,
    onSuggestRow,
    suggestGuard,
    suggestIdleFlushMs,
    imageUpload,
    onImageUploadError,
    docRefResolver,
    docRefFromPath,
    onFollowLink,
    onBlockComment,
    onHeadingLink,
  },
  ref
) {
  // Always up to date, read from a stable wrapper below — this lets the
  // editor (created once; see the empty deps on useEditor) keep calling the
  // CURRENT onEditInCodeView prop without ever needing to be torn down and
  // recreated just because the caller passed a new function identity.
  const onEditInCodeViewRef = useRef(onEditInCodeView);
  onEditInCodeViewRef.current = onEditInCodeView;

  // #1460 U4: the live mode every mode-specific extension reads. Assigned by
  // the mode effect below (together with editability and the mode meta), not
  // during render, so the plugins and the view never disagree about it.
  const modeRef = useRef<PmMode>(mode);
  const capture = (): "suggest" | undefined => (modeRef.current === "suggest" ? "suggest" : undefined);
  const suggesting = (): boolean => modeRef.current === "suggest";

  // #1187: the islands read this live gate rather than a construction-time
  // option, since the viewer's grant can resolve after the editor is built.
  const codeEditGateRef = useRef<ReturnType<typeof createIslandCodeEditGate> | null>(null);
  codeEditGateRef.current ??= createIslandCodeEditGate(codeViewEditable);
  const codeEditGate = codeEditGateRef.current;
  useEffect(() => {
    codeEditGate.set(codeViewEditable);
  }, [codeEditGate, codeViewEditable]);
  // #1460 U4 (P9): the islands drop their editing chrome in View. Moved by the
  // mode effect below, with `modeRef`.
  const readingGateRef = useRef<ReturnType<typeof createIslandCodeEditGate> | null>(null);
  readingGateRef.current ??= createIslandCodeEditGate(mode === "view");
  const readingGate = readingGateRef.current;

  // Same freshness pattern for the marker-chip callback/lookup — the editor
  // (and its NodeViews) are built once, but these must always see the latest
  // props without forcing a teardown/recreate.
  const onMarkerClickRef = useRef(onMarkerClick);
  onMarkerClickRef.current = onMarkerClick;
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;

  // Issue #170: same freshness pattern for the image NodeView's asset config.
  // The NodeView reads it once per node construction, so a config that arrives
  // (or changes) after mount is picked up by every image mounted from then on.
  const assetsRef = useRef(assets);
  assetsRef.current = assets;

  // #1461 U5.1: the edit and re-projection events — read from `onTransaction`
  // and `reproject` below (configured once, same as the rest of `useEditor`'s
  // options) via these refs so they always call the CURRENT callbacks.
  const onEditedRef = useRef(onEdited);
  onEditedRef.current = onEdited;
  const onReprojectedRef = useRef(onReprojected);
  onReprojectedRef.current = onReprojected;

  // Same freshness pattern for STORY-009's onReady — read from the effect
  // below (keyed on `editor` itself, not on this ref) via this ref so a
  // caller passing a fresh function identity each render never re-fires it.
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;

  // Same freshness pattern for onSerializeError — read from `serialize()`
  // below via this ref so it always calls the CURRENT caller-supplied
  // callback.
  const onSerializeErrorRef = useRef(onSerializeError);
  onSerializeErrorRef.current = onSerializeError;

  // Same freshness pattern for the suggest-flush flush callback — construction-time
  // wiring (the extension below is built once) must still call the CURRENT
  // `onSuggestFlush` prop, never a stale closure from mount time.
  const onSuggestFlushRef = useRef(onSuggestFlush);
  onSuggestFlushRef.current = onSuggestFlush;

  // #1172 Unit 6: same freshness pattern for the row-suggestion callback.
  const onSuggestRowRef = useRef(onSuggestRow);
  onSuggestRowRef.current = onSuggestRow;

  // Same freshness pattern for the re-projection loss guard.
  const suggestGuardRef = useRef(suggestGuard);
  suggestGuardRef.current = suggestGuard;

  // Issue #473: same freshness pattern for the image uploader and its error sink.
  const imageUploadRef = useRef(imageUpload);
  imageUploadRef.current = imageUpload;
  const onImageUploadErrorRef = useRef(onImageUploadError);
  onImageUploadErrorRef.current = onImageUploadError;

  // Issue #883: same freshness pattern for the reference decorations' inputs
  // and the link-follow callback. A changed resolver/path also dispatches a
  // refresh (the effect further down) so the decorations recompute in place.
  const docRefResolverRef = useRef(docRefResolver ?? null);
  docRefResolverRef.current = docRefResolver ?? null;
  const docRefFromPathRef = useRef(docRefFromPath ?? null);
  docRefFromPathRef.current = docRefFromPath ?? null;
  const onFollowLinkRef = useRef(onFollowLink);
  onFollowLinkRef.current = onFollowLink;
  // #1460 U4: same freshness pattern for the View hover affordances.
  const onBlockCommentRef = useRef(onBlockComment);
  onBlockCommentRef.current = onBlockComment;
  const onHeadingLinkRef = useRef(onHeadingLink);
  onHeadingLinkRef.current = onHeadingLink;

  // STORY-017 hardening: always holds the CURRENT live editor instance (or
  // null before mount), read by the unmount-time flush effect below. That
  // effect's own cleanup has empty deps (it must run exactly once, at REACT
  // unmount), so it can't close over `editor` directly — it would only ever
  // see the null it captured on the FIRST render. Declared here (refs must be
  // declared unconditionally, in the same order, every render); assigned
  // further down once `editor` itself exists.
  const currentEditorRef = useRef<Editor | null>(null);

  // Issue #605: the "/" Insert block menu's current state, reported by the
  // slash-menu plugin's view update hook (never from inside apply). Editing
  // only — the extension stands aside in the other modes.
  const [slashMenu, setSlashMenu] = useState<SlashMenuSnapshot | null>(null);

  // #1172 Unit 6: the row holding the selection, for the table row menu
  // (reported by pm-table-row-menu.ts's plugin view, both modes).
  const [tableRow, setTableRow] = useState<TableRowMenuSnapshot | null>(null);

  // Built once per mount (useEditor's default deps === [] means it never
  // re-reads this after the first render anyway). Swaps pm-schema.ts's plain,
  // headless OpaqueBlock for the NodeView-bearing OpaqueBlockWithView and adds
  // the island-preservation guard — pm-schema.ts itself is untouched, so
  // buildPmSchema() stays headless for the parser/serializer tests.
  const extensions = useMemo((): AnyExtension[] => {
    // #1172 Units 4 and 5: both PM modes project GFM tables as table nodes.
    // In Suggesting a type-over in a cell is anchored to that cell or its row
    // by pm-suggest-payload.ts (spec D10).
    const base = pmExtensions().filter(
      (extension) =>
        extension.name !== "opaqueBlock" &&
        extension.name !== "markerChip" &&
        extension.name !== "image"
    );
    return [
      ...base,
      ...islandExtensions({
        onEditInCodeView: (sourceFrom, kind, rawText) =>
          onEditInCodeViewRef.current?.(sourceFrom, kind, rawText),
        codeEditGate,
        readingGate,
        // #1460 U4 (#883): document references inside islands hydrate too.
        getDocRefResolver: () => docRefResolverRef.current,
        getDocRefFromPath: () => docRefFromPathRef.current,
      }),
      ...markerChipExtensions({
        onMarkerClick: (markerId) => onMarkerClickRef.current?.(markerId),
        getAnnotationState: (markerId) => {
          const found = annotationsRef.current?.find((annotation) => annotation.id === markerId);
          return found === undefined
            ? undefined
            : { orphaned: found.orphaned, payloadInvalid: found.payloadInvalid };
        },
      }),
      // Issue #170: the asset-resolving `image` NodeView, replacing
      // pm-schema.ts's headless one (filtered out of `base` above).
      ...imageExtensions({ getAssets: () => assetsRef.current ?? null }),
      // `parseRef` is declared further down (it needs `bootstrapSchema`,
      // which needs THIS extensions list — circular), but this closure isn't
      // actually invoked until the plugin initializes/updates, which only
      // happens once `useEditor` runs below, by which point `parseRef` is
      // already assigned. Same forward-reference-via-closure trick as the
      // ref pattern above, just unavoidable here because of the dependency
      // order.
      ...suggestionDecorExtensions({ getSource: () => parseRef.current.source }),
      // #1451 U1b (spec D11): hydrate every still-pending block before the
      // first input in an editable view; #1460 U4: in a read-only one, only
      // the block a press lands in and the blocks a copy or drag out spans.
      // `hydrationRef` is a forward reference like `parseRef` above.
      Extension.create({
        name: "progressiveHydrationInputGuard",
        addProseMirrorPlugins: () => [hydrationInputGuardPlugin(() => hydrationRef.current)],
      }),
      // Issue #160: section deep-link landing highlight (display-only
      // decoration; both PM modes — a deep link can arrive into either).
      SectionHighlightExtension,
      // Issue #883 (spec D5, G2): autodetected references as display-only
      // decorations, plus link following — View and Suggest on a plain click,
      // Edit on ⌘/Ctrl-click. #1460 U4: the mode is read live.
      pmDocRefExtension({
        getResolver: () => docRefResolverRef.current,
        getFromDocPath: () => docRefFromPathRef.current,
        getSource: () => parseRef.current.source,
        getMode: () => modeRef.current,
        onFollowLink: (href) => (onFollowLinkRef.current === undefined ? false : onFollowLinkRef.current(href)),
      }),
      // #1460 U4: View's hover affordances (block 💬, heading 🔗), drawn
      // outside the contenteditable and only in View.
      BlockAffordancesExtension.configure({
        getParse: () => parseRef.current,
        isActive: () => modeRef.current === "view",
        getOnBlockComment: () => onBlockCommentRef.current,
        getOnHeadingLink: () => onHeadingLinkRef.current,
      }),
      // #1460 U4: View's plain-text copy is the visible text (no chip glyphs,
      // no inline HTML); the editing modes keep Tiptap's.
      ClipboardTextExtension.configure({ getMode: () => modeRef.current }),
      // Issue #649: plain-text markdown pastes as structure, never as literal
      // `#`/`-`/`>` text the serializer would then have to escape. It sits
      // BEFORE the suggest capture in this list on purpose: Tiptap reverses
      // the list when it collects plugins, so this one's paste hook runs
      // after the capture's own flattening hook (pm-paste.ts). #1459: a paste
      // never makes frontmatter in Suggesting mode, whose capture flattens it.
      PlainMarkdownPasteExtension.configure({ frontmatterAtStart: () => !suggesting() }),
      // Issue #473: image paste/drop upload — Editing only. Suggest capture
      // blocks drops and re-types pastes as suggestions; an upload there
      // would write a file the suggestion never proposed.
      ImageUploadExtension.configure({
        getUploader: () => (modeRef.current === "edit" ? (imageUploadRef.current ?? null) : null),
        onError: (message) => onImageUploadErrorRef.current?.(message),
      }),
      // #1172 Unit 4: cell keys, cell paste and the table guard. Unit 5: under
      // suggest capture the keys only (see pm-table-view.ts's file comment).
      TableEditingExtension.configure({ getCapture: capture }),
      // #1457 U3.2: the task-item checkbox, Enter in a task item, and the
      // lead reset on Tab / Shift-Tab. Under capture its keys stand aside and
      // the box is disabled.
      TaskItemsExtension.configure({ getCapture: capture }),
      // Issue #605: the "/" Insert block menu — Editing only, for the same
      // reason: in Suggesting a block insert would bypass the capture marks.
      SlashMenuExtension.configure({ onChange: setSlashMenu, isEnabled: () => modeRef.current === "edit" }),
      // #1485: ``` (or ~~~) alone in a paragraph, then Enter, makes a code
      // block — Editing only, for the same reason.
      CodeBlockInputRuleExtension.configure({ isEnabled: () => modeRef.current === "edit" }),
      // #1172 Unit 6: the table row menu's state and keys, both editable
      // modes (its Suggest keys only under capture; Edit's are
      // TableEditingExtension's).
      TableRowMenuExtension.configure({
        onChange: setTableRow,
        getCapture: capture,
        canOpenMenu: () => !suggesting() || onSuggestRowRef.current !== undefined,
        onSuggestRow: (kind, info) => {
          const current = onSuggestRowRef.current;
          if (current === undefined) return false;
          current(kind, info);
          return true;
        },
      }),
      // Phase 2b, #1460 U4: installed in every mode and inert outside Suggest
      // (`isActive`). `telemetry` and `idleFlushMs` are construction-time;
      // `onFlush` is routed through a ref so it always calls the CURRENT
      // `onSuggestFlush` prop.
      SuggestCaptureExtension.configure({
        telemetry,
        onFlush: (regions, cause, doc) => onSuggestFlushRef.current?.(regions, cause, doc),
        idleFlushMs: suggestIdleFlushMs,
        isActive: suggesting,
      }),
    ];
    // eslint-disable-next-line react-hooks/exhaustive-deps -- built once; every callback and the mode are read through refs above; telemetry/suggestIdleFlushMs are construction-time-only by contract.
  }, []);

  // Only used to produce the FIRST content payload as plain JSON (which
  // carries no node-identity information) before the editor exists. The real
  // ParseResult used for later serialize() calls is built from the editor's
  // own schema in onCreate below, because pm-serialize.ts's alignment matches
  // nodes with `.eq()`, which requires the exact same NodeType instances —
  // i.e. the ParseResult's doc and the editor's doc must share one schema.
  const bootstrapSchema = useMemo(() => getSchema(extensions), [extensions]);

  // #498: parsed ONCE per mount. This used to be `useRef(parseMarkdownToPm(…))`,
  // whose argument JavaScript evaluates on EVERY render — a whole-document
  // parse per keystroke (200 KB = 171 ms), thrown away. The initial content
  // JSON is built here too, once, so `useEditor` sees one stable `content`
  // object (a fresh `toJSON()` per render would re-trigger `setOptions` just
  // like an inline `editorProps`).
  //
  // #1451 U1b (spec D11): progressively — a large document's blocks after the
  // first ~16 KB start as `pendingBlock` atoms, hydrated after first paint by
  // the effect below. A small document gets the full parse, as before.
  const [seed] = useState(() => {
    const parse = parseMarkdownToPmProgressive(source ?? "", bootstrapSchema);
    return { parse, content: parse.doc.toJSON() };
  });
  // Re-based onto the live editor's own seeded doc right after `useEditor`
  // below (schema-correct and node-identical — see there); until then this
  // value only needs a valid `.source` for the "editor not ready yet" branch
  // of serialize(), which never reaches serializeDocument.
  const parseRef = useRef<ParseResult>(seed.parse);
  // #1451 U1b: the running progressive hydration, if any (effect below).
  const hydrationRef = useRef<Hydration | null>(null);
  // #498: set by the first doc-changing transaction the editor dispatches, so
  // the re-base below can PROVE the editor's doc is still exactly the one it
  // was seeded with rather than assume nothing dispatched in between.
  const seedDocTouchedRef = useRef(false);
  // #1460 U4: the markdown the doc stands for with nothing pending — the
  // projected source, then every serialization emitted outside Suggest. What
  // Suggest's leak backstop checks a stripped serialization against.
  //
  // #1461 U5.1: no longer moved per keystroke — by each successful
  // `serialize()` outside Suggest, by a re-projection, and snapshotted on
  // entering Suggest.
  const committedSourceRef = useRef(source ?? "");
  // #1461 U5.1: set by any doc-changing transaction that is not a
  // re-projection, a hydration, `leaveSuggest`'s strip or a mode change;
  // cleared by a re-projection. While clear, the doc is the projection's own
  // and `serialize()` returns its source without serializing.
  const userEditedRef = useRef(false);
  // #1461 U5.1: `serialize()`'s single memo slot (see `SerializeMemo`).
  const serializeMemoRef = useRef<SerializeMemo | null>(null);

  // Phase 2b leak backstop: suggest mode's whole guarantee is that a
  // stripped serialization is byte-identical to the source it started from
  // (nothing pending can ever survive a strip). If it isn't, that's not a
  // "cannot serialize" failure (the doc itself is perfectly valid) — it means
  // some edit slipped past the capture pipeline's own guards, so this is
  // reported as its own signal rather than folded into onSerializeError's
  // failure-banner path. `telemetry` is read directly (not via a ref) — it is
  // construction-time-only.
  //
  // #1460 U4: compared against `committedSourceRef`, not `parseRef`'s source.
  // One editor now spans Edit and Suggest, and Edit's own keystrokes never
  // move `parseRef` (only a re-projection does) — so entering Suggest after
  // an Edit stretch, the doc's committed bytes are the last Edit
  // serialization, not the projected source.
  //
  // #1461 U5.4 (perf §4.2): runs at exactly two sites, never per keystroke —
  // `serialize()` while in Suggest over an edited doc, in DEV and test builds
  // only (memoized, so once per doc however often it is asked), and
  // `leaveSuggest()`, in every build. Both report the
  // telemetry contract's `site: "getMarkdown"` (the caller-initiated site;
  // the per-keystroke `"onUpdate"` site no longer exists); the console line
  // and the DEV throw name which of the two it was.
  const reportSuggestLeak = (caller: "serialize" | "leaveSuggest", strippedMarkdown: string): void => {
    const currentSource = committedSourceRef.current;
    if (strippedMarkdown === currentSource) return;
    safeEmit(telemetry, "web.suggest.pending_leak", { site: "getMarkdown" });
    const divergedAt = firstDivergentIndex(currentSource, strippedMarkdown);
    console.error(
      `[pm-editor] suggest-capture leak at ${caller}: stripped serialization diverged from source ` +
        `(source length ${currentSource.length}, stripped length ${strippedMarkdown.length}, first divergent index ${divergedAt})`
    );
    if (import.meta.env.DEV) {
      throw new Error(`[pm-editor] suggest-capture leak at ${caller} — stripped serialization diverged from source`);
    }
  };

  // #1461 U5.1: `serializeDocument` behind the single memo slot. A throw
  // (the expected-unreachable PmSerializeError, or anything else) is logged
  // unconditionally — so the raw error/stack survives a caller that omits
  // onSerializeError, and a real bug stays distinguishable after the fact
  // (selection-bubble.tsx's convention) — reported through onSerializeError,
  // and memoized as `null`, so one doc reports once however often it is asked.
  const serializeMemoized = (doc: PMNode, stripped: boolean, site: string): string | null => {
    const parse = parseRef.current;
    const memo = serializeMemoRef.current;
    if (memo !== null && memo.parse === parse && memo.doc === doc && memo.stripped === stripped) return memo.markdown;
    let markdown: string | null;
    try {
      // Phase 2b: pending suggestIns/suggestDel marks never reach the
      // serializer — stripped first.
      markdown = serializeDocument(parse, stripped ? stripPendingSuggestions(doc) : doc);
    } catch (err) {
      console.error(`[pm-editor] serializeDocument threw in ${site}`, err);
      onSerializeErrorRef.current?.(err);
      markdown = null;
    }
    serializeMemoRef.current = { parse, doc, stripped, markdown };
    return markdown;
  };

  // #1461 U5.1: the body of `handle.serialize()`. See the handle's doc
  // comment.
  const serializeWith = (target: Editor): string | null => {
    if (suggesting()) {
      // #1461 U5.4: DEV/test only — a production Suggest `serialize()` is the
      // committed source with no serialize at all; `leaveSuggest()` checks.
      if (userEditedRef.current && import.meta.env.DEV) {
        const stripped = serializeMemoized(target.state.doc, true, "serialize");
        if (stripped === null) return null;
        // Outside the serializer's catch: a stripped serialization diverging
        // from the committed bytes is a different failure entirely (see
        // reportSuggestLeak), never folded into onSerializeError.
        reportSuggestLeak("serialize", stripped);
      }
      return committedSourceRef.current;
    }
    if (!userEditedRef.current) {
      committedSourceRef.current = parseRef.current.source;
      return parseRef.current.source;
    }
    const markdown = serializeMemoized(target.state.doc, false, "serialize");
    if (markdown !== null) committedSourceRef.current = markdown;
    return markdown;
  };

  const editor = useEditor({
    // Avoid the SSR-hydration-mismatch render pass; this app is client-only
    // but this keeps the editor's own null-before-ready state explicit.
    immediatelyRender: false,
    editorProps: mode === "edit" ? PM_EDIT_EDITOR_PROPS : PM_EDITOR_PROPS,
    extensions,
    content: seed.content,
    // STORY-007: pass the initial editable state at creation (rather than
    // only via the effect below) so there is no editable-then-locked flash
    // when a caller mounts this already readOnly (e.g. a locked marker op in
    // flight at the moment edit mode is entered). #1460 U4: View is never
    // editable.
    editable: mode !== "view" && !readOnly,
    onTransaction: ({ transaction, appendedTransactions }) => {
      // A hydration (#1451 U1b) replaces pending atoms with the parse's own
      // nodes and moves parseRef with them; it is not a touch of the seed.
      if (transaction.docChanged && transaction.getMeta(PM_HYDRATE_META) !== true) seedDocTouchedRef.current = true;
      // #1461 U5.1: a user edit. Decided on the ROOT transaction's metas;
      // the doc counts as touched when the root or anything appended to it
      // changed it, and `onEdited` fires only when the root itself did (#1486).
      // Everything not excluded here counts, so the untouched fast path in
      // `serialize()` stays sound. #1461 U5.4: this is the editor's whole
      // per-transaction work for the caller — nothing is serialized here.
      //
      // What a plugin appends to one of OUR transactions is treated as ours
      // too, not as an edit: the guards stand down for them
      // (ISLAND_GUARD_BYPASS), and the append seen in practice is StarterKit's
      // TrailingNode adding an empty paragraph after a final list, quote or
      // table — which serializes to nothing, so the doc still stands for the
      // projection's source (pm-editor-handle.test.tsx pins that case).
      const docChanged = transaction.docChanged || appendedTransactions.some((appended) => appended.docChanged);
      if (!docChanged) return;
      if (
        transaction.getMeta(PM_HYDRATE_META) === true ||
        transaction.getMeta(PM_SUGGEST_STRIP_META) === true ||
        transaction.getMeta(PM_REPROJECT_META) === true ||
        transaction.getMeta(pmModeKey) !== undefined
      ) {
        return;
      }
      userEditedRef.current = true;
      // #1486: only a root that itself changed the doc is a user edit. A
      // root that only moved the selection or carried a plugin's meta (the
      // focused-anchor sync, a click) can have a normalization appended to
      // it — TrailingNode's empty paragraph after a final list or quote, the
      // first transaction after a mount — and that is not the person typing:
      // `onEdited` would mark the surface dirty over bytes that equal the
      // saved ones, and the header would read "Edited" until the next
      // autosave (a minute after a save) found nothing to save. The doc did
      // change, so `userEditedRef` is still set above and `serialize()`
      // reads the real doc; an exact gate (`isDirtyNow()`) still sees any
      // bytes such a normalization did change.
      if (!transaction.docChanged) return;
      onEditedRef.current?.();
    },
    onCreate: ({ editor: createdEditor }) => {
      // Backstop only (#498): the render right after creation already
      // re-based parseRef onto this editor's own doc (see below), so this is
      // a no-op unless parseRef still holds a doc of some other schema — then
      // re-parse against the editor's OWN schema so parseRef's doc and the
      // editor's doc are eq()-comparable from this point on.
      if (parseRef.current.doc.type.schema !== createdEditor.schema) {
        parseRef.current = parseMarkdownToPm(source ?? "", createdEditor.schema);
      }
    },
    // #1461 U5.4: no `onUpdate`. The per-transaction serialize (and, in
    // Suggest, the per-keystroke leak backstop) it ran was the typing p95;
    // `serialize()` does that work once, when a caller asks.
  });
  currentEditorRef.current = editor ?? null;

  // #498/#499: adopt the live editor's own seeded doc as the serializer's
  // baseline instead of parsing the source a second time against
  // `editor.schema` (the old `onCreate` re-parse). The editor's doc was built
  // from `seed.content` — the bootstrap parse, block for block — so pairing it
  // with that parse's `blocks`/`source` is exactly the ParseResult a fresh
  // parse would give, with one difference that matters: its top-level
  // children ARE the nodes the editor holds, and ProseMirror keeps an
  // untouched child's identity across transactions, so pm-serialize.ts's
  // prefix/suffix trim short-circuits on `===` instead of a deep `.eq` per
  // block. Only while no doc-changing transaction has run
  // (`seedDocTouchedRef`) — in practice always true on the first render that
  // sees a non-null `editor`, since nothing outside Tiptap holds the instance
  // yet (onReady and the `__pmEditor` hook fire from effects after this
  // commit); otherwise onCreate's backstop parse applies. Remembered in
  // md-to-pm's parse memo so document-view.tsx's `parseMarkdownToPm(
  // pmSourceRef.current, editor.schema)` helpers share this very result.
  if (editor && !editor.isDestroyed && parseRef.current === seed.parse && !seedDocTouchedRef.current) {
    // #1451 U1b: a partial (progressive) parse is never put in the memo —
    // `parseMarkdownToPm` returns only complete parses. The hydration effect
    // below remembers the complete one when the last block lands.
    const rebased = { ...seed.parse, doc: editor.state.doc };
    parseRef.current = hasPendingBlocks(rebased) ? Object.freeze(rebased) : rememberPmParse(editor.schema, rebased);
    // #1172 Unit 4: the seeded tables' rows are the probed ones, so their
    // verified serializations carry over (a keystroke re-guards one row).
    adoptVerifiedTables(editor.state.doc, seed.parse.doc);
  }

  // #1451 U1b (spec D11): hydrate the pending blocks after first paint, in
  // idle slices. Restartable (StrictMode runs setup, cleanup, setup): a
  // restart picks up whatever parseRef still has pending. `reproject` below
  // cancels it before re-projecting.
  useEffect(() => {
    if (!editor || editor.isDestroyed || !hasPendingBlocks(parseRef.current)) return;
    const hydration = startProgressiveHydration({
      view: editor.view,
      getParse: () => parseRef.current,
      setParse: (parse) => {
        parseRef.current = parse;
      },
    });
    hydrationRef.current = hydration;
    return () => {
      hydration.cancel();
      if (hydrationRef.current === hydration) hydrationRef.current = null;
    };
  }, [editor]);

  // STORY-007: keep the live editor's editability in sync with the `readOnly`
  // prop after creation. `setEditable` only gates USER input (keyboard/mouse
  // commands) — it does not touch the ProseMirror view's dispatch path, so
  // programmatic transactions (`reproject` below, island-preservation reinsertion, etc.) keep working while readOnly, same
  // as EditorSurface's CM6 readOnly facet.
  //
  // #1460 U4 (spec D5): the same effect applies the mode — the one place
  // `modeRef` moves, so editability, the mode-specific plugins and the
  // `pmModeKey` meta all switch together, on the same editor. View is
  // `editable: false` with the root kept focusable, exactly as readOnly.
  //
  // Undo across modes: crossing the Suggest boundary (into or out of it)
  // resets the undo history in the mode transaction itself. A Suggest-era
  // step is a capture transaction over marks `leaveSuggest` has since
  // stripped, and an Edit-era step is a direct edit the capture backstop would
  // refuse — replaying either in the other mode corrupts the doc or silently
  // does nothing. Closing the history (`closeHistory`) would only stop
  // grouping, not replay, so it is a reset. A View visit between two Edit
  // stretches keeps the history: nothing is edited in View.
  const appliedModeRef = useRef<PmMode>(mode);
  useLayoutEffect(() => {
    const previous = appliedModeRef.current;
    // #1461 U5.1 (spec §7.11): entering Suggest snapshots the committed
    // source while `modeRef` still says the old mode, before any pending mark
    // can exist — an Edit stretch no longer moves it per keystroke. A failed
    // serialize (reported) keeps the previous committed source.
    if (previous !== mode && mode === "suggest" && previous !== "suggest" && editor && !editor.isDestroyed) {
      serializeWith(editor);
    }
    appliedModeRef.current = mode;
    modeRef.current = mode;
    readingGate.set(mode === "view");
    if (previous === mode || !editor || editor.isDestroyed) return;
    const tr = editor.state.tr.setMeta(pmModeKey, mode).setMeta("addToHistory", false);
    if ((previous === "suggest") !== (mode === "suggest")) resetHistory(editor.state, tr);
    editor.view.dispatch(tr);
  }, [editor, mode, readingGate]);

  useEffect(() => {
    editor?.setEditable(mode !== "view" && !readOnly);
    // Issue #179: while read-only, prosemirror-view's own focus() never moves
    // DOM focus (it only calls focus on the dom when `editable`), so a section
    // deep-link's focus cue needs the reveal path to focus the contenteditable
    // ROOT directly — the exact element PM's focus() targets when editable,
    // and the one place a foreign attribute is safe: the DOM observer ignores
    // attribute mutations whose nearestDesc is the docView itself, unlike
    // inner nodes (whose stamps it reverts — see #160's review history).
    // No cleanup branch, deliberately: Tiptap's core Tabindex extension owns
    // this attribute while EDITABLE (it contributes `tabindex="0"` to the doc
    // deco, and nothing while read-only), so the `setEditable(true)` call
    // above already re-runs its attribute patching and overwrites this "-1"
    // with its own "0" — whereas a removeAttribute here would durably delete
    // Tiptap's value instead (adversarial-verify finding on #179's first cut).
    if (editor && !editor.isDestroyed && (readOnly || mode === "view")) {
      editor.view.dom.setAttribute("tabindex", "-1");
    }
  }, [editor, readOnly, mode]);

  // Issue #883: a new resolver or document path recomputes the reference
  // decorations in place (a doc-unchanged meta transaction). The plugin read
  // the values current at creation, so only a later CHANGE dispatches.
  const appliedDocRefRef = useRef({ resolver: docRefResolver ?? null, path: docRefFromPath ?? null });
  useEffect(() => {
    const resolver = docRefResolver ?? null;
    const path = docRefFromPath ?? null;
    const applied = appliedDocRefRef.current;
    if (applied.resolver === resolver && applied.path === path) return;
    if (!editor || editor.isDestroyed) return;
    appliedDocRefRef.current = { resolver, path };
    refreshPmDocRefs(editor.view);
  }, [editor, docRefResolver, docRefFromPath]);

  // STORY-009: notify the caller as soon as `editor` itself becomes non-null
  // (see the `onReady` prop doc comment for why this is NOT wired through
  // Tiptap's `onCreate` option instead).
  useEffect(() => {
    if (editor) onReadyRef.current?.(editor);
  }, [editor]);

  // STORY-017 hardening: React's OWN unmount cleanup runs SYNCHRONOUSLY, well
  // before @tiptap/react's deferred `Editor.destroy()` (a 1ms `setTimeout` —
  // see pm-suggest-regions.ts's `suggestFlushTriggerPlugin`'s `destroy()` hook
  // doc comment). A caller that resets its own doc-session state on unmount
  // (e.g. document-view.tsx switching documents) does so as part of the SAME
  // synchronous unmount/re-render pass — meaning that deferred destroy-cause
  // flush can fire AFTER the caller's refs already point at a different
  // document, either throwing (a stale schema/parse cache genuinely gone) or
  // silently snapshotting garbage against the NEW doc. Flushing HERE instead
  // — synchronously, at React unmount, via the exact same `requestFullFlush`
  // path `flushPendingSuggestions()` uses above — snapshots every pending
  // region while the caller's session state is still valid for THIS editor.
  // The plugin's own later destroy-cause flush then finds nothing new to do:
  // a harmless duplicate (descriptor dedupe upstream, or an already-queued/
  // adopted region's re-snapshot legitimately returning null). Reads
  // `currentEditorRef` (not `editor`) and has empty deps deliberately — this
  // must run exactly once, at unmount, not on every `editor`/`mode` change;
  // the live mode is read through `modeRef`. Never let an unmount cleanup
  // throw.
  useEffect(() => {
    return () => {
      if (!suggesting()) return;
      const currentEditor = currentEditorRef.current;
      if (!currentEditor || currentEditor.isDestroyed) return;
      try {
        requestFullFlush(currentEditor.view, "destroy");
      } catch (err) {
        console.error("[pm-editor] unmount-time suggest flush failed", err);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- unmount-only by design; reads currentEditorRef (always fresh, see its own doc comment) and modeRef, never `editor` itself.
  }, []);

  // #1461 U5.1 (spec §7.3/7.4): re-project `nextSource` into the mounted
  // editor — re-parse it and replace the whole doc. The body of the old
  // source-change effect; #1461 U5.5 deleted that `source` prop path, so
  // `handle.adopt` is its only caller and never skips bytes equal to the last
  // projection. `undoable` makes the replacement one undo step.
  const reproject = (target: Editor, nextSource: string, undoable: boolean): void => {
    // #1451 U1b: a re-projection replaces the whole doc with a full parse;
    // the hydration of the old one stops here (its pending atoms are gone).
    hydrationRef.current?.cancel();
    hydrationRef.current = null;
    const parse = parseMarkdownToPm(nextSource, target.schema);
    const editor = target;

    // this replaceWith is about to wipe every suggestIns/
    // suggestDel mark in the doc — flush every pending region BEFORE that
    // happens (synchronously; requestFullFlush's onFlush call is NOT
    // deferred), so a downstream snapshot consumer sees the pending content
    // one last time instead of it silently vanishing. No-op when not in
    // suggest mode or when there's simply nothing pending
    // (requestFullFlush's own empty-regions no-op). #1460 U4: the live mode;
    // a mode switch never re-projects, so it never lands here.
    if (suggesting()) {
      requestFullFlush(editor.view, "pre-adopt");

      // Phase 2b loss guard: after the full flush above, has ANY pending
      // region survived un-snapshotted? With a properly wired
      // `suggestGuard` (the flush controller), this is unreachable — its
      // pre-adopt flush synchronously snapshots every region before
      // returning. Without one (or with one whose snapshot pass somehow
      // missed something), the doc-wipe below would silently discard
      // pending marks no snapshot ever captured — so this is reported as
      // its own signal (never folded into the leak guard above, which
      // checks a DIFFERENT invariant: stripped-vs-source byte equality).
      const currentDoc = editor.state.doc;
      const currentGuard = suggestGuardRef.current;
      const stillUnsnapshotted =
        currentGuard !== undefined
          ? currentGuard.hasUnsnapshotPending(currentDoc)
          : scanPendingRegions(currentDoc).length > 0;
      if (stillUnsnapshotted) {
        safeEmit(telemetry, "web.suggest.pending_dropped", { site: "reprojection" });
        console.error(
          "[pm-editor] suggest-capture re-projection is about to wipe pending marks that no snapshot captured " +
            "— this must be unreachable when the flush controller is wired; indicates a regression"
        );
        if (import.meta.env.DEV) {
          throw new Error(
            "[pm-editor] suggest-capture re-projection would drop unsnapshotted pending marks"
          );
        }
      }
    }

    // #1461 U5.2: the projection moves only now, AFTER the pre-adopt flush.
    // That flush describes the OLD doc, and its consumer (DocumentView's flush
    // controller) parses `committedSource()` to map it: advancing that to the
    // new bytes first would mis-map the old regions, and `pruneSubmitted`
    // would evict a just-submitted descriptor as stale and re-post it (a
    // duplicate suggestion).
    parseRef.current = parse;
    committedSourceRef.current = nextSource;

    // A plain `editor.commands.setContent(...)` here would dispatch an
    // ordinary transaction that replaces the whole doc — indistinguishable,
    // from the island-preservation guard's point of view, from a user
    // deleting every island in one destructive edit. That guard would then
    // "helpfully" resurrect the OLD doc's islands into the freshly parsed
    // content whenever the new source dropped or changed one. This is a
    // programmatic whole-doc replacement, not a user edit, so the
    // replacement transaction carries ISLAND_GUARD_BYPASS to tell the guard
    // to stand down; addToHistory is off by default since this mirrors
    // setContent's own history behavior for a full re-projection.
    //
    // storage#281: `undoable` is the ONE exception — a combine apply in edit
    // mode (`adopt(content, { undoable: true })`; no other adopt is),
    // because that replacement is the user's own edit and ⌘Z must undo it. `closeHistory` goes with it: a real user pauses between their
    // last keystroke and the Apply click, but nothing guarantees that pause,
    // and without it prosemirror-history's `newGroupDelay` would fold the
    // combine replacement into the preceding typing — making one ⌘Z undo both.
    const undoableAdopt = undoable;

    const { state } = editor.view;
    const tr = state.tr.replaceWith(0, state.doc.content.size, parse.doc.content);
    // Issue #1589: the fresh parse carries no split's recorded soft wrap
    // (`mdSoftWrapBefore`, session-only), so a rejoin after this adopt glued
    // the words. Carry each record whose paragraph and rejoin partner came
    // through unchanged (pm-soft-wrap-join.ts); on this same transaction, so
    // it shares the re-projection's metas and history setting. Never written
    // into `parse`'s nodes: parses are memoized and shared.
    carrySoftWrapRecords(state.doc, tr);
    // storage#305: a whole-document ReplaceStep has no unchanged span for
    // ProseMirror's own selection mapping to carry the caret through — every
    // position inside it maps to the END of the replacement, so the caret
    // jumped to the last block and the human's next keystroke (an AT-35
    // silent refresh landing a beat before they type) went somewhere they
    // never put it. Re-derive the selection from a character-level diff of
    // the two docs instead, the way CM6 maps it through
    // `adoptCanonicalContent`'s minimal change, so both surfaces agree. Set
    // on the SAME transaction: prosemirror-view re-syncs the DOM caret from
    // the new state on every doc update, so the browser's own caret — which
    // the in-place text-node mutation leaves at a stale offset — follows.
    // In suggest capture the mounted doc still carries its pending
    // suggestIns/suggestDel marks here (the pre-adopt flush above snapshots
    // regions, it does not unmark them) and the fresh parse never does, so
    // those marks must not read as edits.
    tr.setSelection(
      mapSelectionAcrossReprojection(state.doc, tr.doc, state.selection, {
        ignoreMarkNames: suggesting() ? PENDING_SUGGEST_MARK_NAMES : undefined,
      })
    );
    tr.setMeta(ISLAND_GUARD_BYPASS, true);
    // #1461 U5.1: marks the replacement as a projection, not a user edit.
    tr.setMeta(PM_REPROJECT_META, true);
    tr.setMeta("addToHistory", undoableAdopt);
    if (undoableAdopt) closeHistory(tr);
    // Cleared before the dispatch, so nothing observing it (onTransaction
    // excludes PM_REPROJECT_META) can see a stale "edited".
    userEditedRef.current = false;
    editor.view.dispatch(tr);
    onReprojectedRef.current?.(nextSource);
  };

  // #1461 U5.1: see the handle's doc comment.
  const serialize = (): string | null => {
    const target = currentEditorRef.current;
    if (!target || target.isDestroyed) {
      return suggesting() ? committedSourceRef.current : parseRef.current.source;
    }
    return serializeWith(target);
  };

  // #1461 U5.1: see the handle's doc comment.
  const adopt = (content: string, opts?: { undoable?: boolean }): void => {
    const target = currentEditorRef.current;
    if (!target || target.isDestroyed) return;
    reproject(target, content, opts?.undoable === true);
  };

  // no-op outside suggest mode or before the editor exists;
  // otherwise delegates straight to requestFullFlush (see its own doc
  // comment for the "no pending regions" no-op case).
  const flushPendingSuggestions = (): void => {
    if (!suggesting() || !editor) return;
    requestFullFlush(editor.view, "imperative");
  };

  // #1460 U4: see the handle's doc comment. Runs whatever the mode says, so a
  // caller may call it before or after flipping `mode`.
  const leaveSuggest = (): void => {
    if (!editor || editor.isDestroyed) return;
    requestFullFlush(editor.view, "imperative");
    const tr = editor.view.state.tr;
    if (stripPendingSuggestionsInto(tr)) {
      tr.setMeta(ISLAND_GUARD_BYPASS, true);
      tr.setMeta(PM_SUGGEST_STRIP_META, true);
      tr.setMeta("addToHistory", false);
      editor.view.dispatch(tr);
    }
    // #1461 U5.1 (perf §4.2): the leak backstop that used to run per Suggest
    // keystroke runs here, once. Nothing pending is left, so the doc's plain
    // serialization is the stripped one — memoized unstripped, so the next
    // Edit `serialize()` over this doc is free. Untouched → nothing to check.
    if (!userEditedRef.current) return;
    const markdown = serializeMemoized(editor.state.doc, false, "leaveSuggest");
    if (markdown !== null) reportSuggestLeak("leaveSuggest", markdown);
  };

  // `useEditor` owns the editor's lifecycle: it creates one instance per
  // mounted component (no module-level state) and destroys it when this
  // component unmounts, so no manual destroy call is needed here.
  const handle = useMemo(
    (): PmEditorHandle => ({
      editor: editor ?? null,
      serialize,
      isEdited: () => userEditedRef.current,
      committedSource: () => committedSourceRef.current,
      adopt,
      flushPendingSuggestions,
      leaveSuggest,
      getParse: () => parseRef.current,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the methods read refs (and the live editor) only.
    [editor]
  );
  useImperativeHandle(ref, () => handle, [handle]);

  // Test hook mirroring editor-view.tsx's `__cmView` convention: the live
  // Tiptap `Editor` instance is attached to its own contenteditable DOM node
  // as a plain `__pmEditor` property (never a module-level global — scoped to
  // this exact DOM node, so parallel instances never collide). Full-`<App/>`
  // integration tests that render DocumentView several context layers down
  // and cannot thread a ref to PmEditor read this back-reference to drive the
  // editor imperatively (setTextSelection/insertContentAt/etc.), same
  // rationale as SPIKE-ER-01 for CM6: DOM-event-driven typing under jsdom is
  // unreliable for a real contentEditable root. #1461 U5.1: the handle rides
  // beside it as `__pmHandle`, so tests read the document string through
  // `serialize()` (pm-test-utils.ts `getDocString`).
  useEffect(() => {
    if (!editor) return;
    const host = editor.view.dom as HTMLElement & { __pmEditor?: Editor; __pmHandle?: PmEditorHandle };
    host.__pmEditor = editor;
    host.__pmHandle = handle;
    return () => {
      delete (host as { __pmEditor?: Editor }).__pmEditor;
      delete (host as { __pmHandle?: PmEditorHandle }).__pmHandle;
    };
  }, [editor, handle]);

  return (
    <>
      <EditorContent editor={editor ?? null} />
      {editor && !editor.isDestroyed && slashMenu !== null ? <SlashMenu editor={editor} menu={slashMenu} /> : null}
      {editor &&
      !editor.isDestroyed &&
      tableRow !== null &&
      mode !== "view" &&
      (mode !== "suggest" || onSuggestRow !== undefined) ? (
        <TableRowMenu
          editor={editor}
          row={tableRow}
          mode={mode === "suggest" ? "suggest" : "edit"}
          onSuggestRow={(kind, info) => onSuggestRowRef.current?.(kind, info)}
        />
      ) : null}
    </>
  );
}));
