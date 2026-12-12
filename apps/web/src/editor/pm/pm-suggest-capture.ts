// Phase 2b suggest-capture CORE: pure, headless-testable ProseMirror logic
// that turns ordinary editing gestures into Google-Docs-style track changes.
// Deleted text is never actually removed from the doc — it gets `suggestDel`
// and stays put, struck; only text that was itself a pending `suggestIns`
// (never-yet-real content) is genuinely deleted, since retracting your own
// unsubmitted insertion is just undoing it. Typed text gets `suggestIns`.
//
// This file has no opinion on views, keymaps, or Tiptap wiring — that's the
// next task's job (filterTransaction backstop + input-rule/keydown hookup).
// Everything here is state-in, transaction-out.
import { Extension } from "@tiptap/core";
import type { MarkType, Node as PMNode } from "@tiptap/pm/model";
import { Fragment, Slice } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import {
  AddMarkStep,
  AttrStep,
  DocAttrStep,
  RemoveMarkStep,
  ReplaceAroundStep,
  ReplaceStep,
  type Step,
} from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";

import { safeEmit, type Telemetry } from "../../connection/telemetry";
import { ISLAND_GUARD_BYPASS } from "./pm-islands";
import { gatePlugin } from "./pm-mode";
import { suggestFlushTriggerPlugin, type SuggestFlushTriggerOptions } from "./pm-suggest-regions";

/** One contiguous run inside [from,to) with a uniform capture treatment. */
interface Segment {
  from: number;
  to: number;
  /**
   * "ins": carries suggestIns — genuinely delete it (retracting a pending
   * insertion). "del": already suggestDel — skip (already struck). "plain":
   * unmarked — addMark(suggestDel), stays in the doc. "atom": a markerChip or
   * opaqueBlock covered by the range — skip entirely, no side effect.
   */
  kind: "ins" | "del" | "plain" | "atom";
}

/**
 * Walk every leaf (text run or atom) overlapping [from,to) in document order,
 * classifying each into a Segment. Never descends into or touches atoms
 * (markerChip, opaqueBlock) beyond recording their span — D-2/opaque-island
 * preservation both fall out of simply never generating a delete/mark op for
 * an "atom" segment. Cross-block ranges (D-3) fall out too: nodesBetween
 * recurses through container nodes (paragraph, blockquote, listItem, ...) in
 * doc order, so each textblock's own text contributes its own segment(s) and
 * the block boundaries themselves are never touched.
 */
function collectSegments(state: EditorState, from: number, to: number): Segment[] {
  const { suggestIns, suggestDel } = state.schema.marks;
  const segments: Segment[] = [];

  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText) {
      const segFrom = Math.max(pos, from);
      const segTo = Math.min(pos + node.nodeSize, to);
      if (segFrom >= segTo) return false;
      const hasIns = suggestIns !== undefined && suggestIns.isInSet(node.marks);
      const hasDel = suggestDel !== undefined && suggestDel.isInSet(node.marks);
      segments.push({ from: segFrom, to: segTo, kind: hasIns ? "ins" : hasDel ? "del" : "plain" });
      return false;
    }
    if (node.isAtom) {
      const segFrom = Math.max(pos, from);
      const segTo = Math.min(pos + node.nodeSize, to);
      if (segFrom < segTo) segments.push({ from: segFrom, to: segTo, kind: "atom" });
      return false;
    }
    return true; // container (paragraph, blockquote, listItem, doc, ...) — keep descending
  });

  return segments;
}

/**
 * Apply one delete-capture walk's segments to a fresh transaction: real
 * delete for "ins" segments (in reverse doc order over ORIGINAL positions —
 * since nothing to the left of a deletion is ever touched, walking
 * right-to-left keeps every not-yet-processed position stable without needing
 * a mapping), then addMark(suggestDel) for "plain" segments (positions mapped
 * through the deletions applied so far). "del" and "atom" segments are
 * intentionally never acted on.
 */
function applyDeleteWalk(state: EditorState, segments: Segment[]): Transaction {
  const suggestDel = state.schema.marks.suggestDel!;
  const tr = state.tr;

  const insSegments = segments.filter((s) => s.kind === "ins");
  for (let i = insSegments.length - 1; i >= 0; i--) {
    const seg = insSegments[i]!;
    tr.delete(seg.from, seg.to);
  }

  for (const seg of segments) {
    if (seg.kind !== "plain") continue;
    const mappedFrom = tr.mapping.map(seg.from);
    const mappedTo = tr.mapping.map(seg.to);
    if (mappedFrom < mappedTo) {
      tr.addMark(mappedFrom, mappedTo, suggestDel.create());
    }
  }

  return tr;
}

/**
 * Convert a deletion gesture over [from,to] into capture form. dir: -1 =
 * Backspace (caret ends before the processed span), +1 = Delete/forward
 * (caret ends after it). Returns null for a genuine no-op: doc-start
 * Backspace, doc-end Delete, or a 1-char range that crosses a block boundary
 * (there's no leaf node at all inside such a range — block join is out of
 * scope) — in every one of those cases `collectSegments` finds nothing to
 * process, which is the single signal this function relies on.
 */
export function buildDeleteCaptureTr(state: EditorState, from: number, to: number, dir: -1 | 1): Transaction | null {
  try {
    const docSize = state.doc.content.size;
    if (from < 0 || to > docSize || from >= to) return null;

    const segments = collectSegments(state, from, to);
    if (segments.length === 0) return null;

    const tr = applyDeleteWalk(state, segments);
    const mappedFrom = tr.mapping.map(from);
    const mappedTo = tr.mapping.map(to);
    const caretPos = dir === -1 ? mappedFrom : mappedTo;
    tr.setSelection(TextSelection.create(tr.doc, caretPos));

    if (!tr.docChanged && tr.selection.eq(state.selection)) return null;
    return tr;
  } catch (err) {
    console.error("[pm-suggest-capture] buildDeleteCaptureTr failed", err);
    return null;
  }
}

/**
 * Type-over a selection: capture-delete [from,to] (identical rules to
 * buildDeleteCaptureTr), then insert `text` as a text node carrying ONLY
 * suggestIns immediately after the resulting del span, caret after the
 * inserted text. Ordering matters — the strike must read before the proposal
 * (matches marker-backed rendering: `<del>` then `<ins>`). An empty `text` is
 * exactly a forward delete, so it delegates straight to
 * buildDeleteCaptureTr(state, from, to, +1) (including that function's null
 * cases).
 */
export function buildTypeOverTr(state: EditorState, from: number, to: number, text: string): Transaction | null {
  if (text.length === 0) return buildDeleteCaptureTr(state, from, to, 1);

  try {
    const docSize = state.doc.content.size;
    if (from < 0 || to > docSize || from > to) return null;

    const segments = collectSegments(state, from, to);
    const tr = applyDeleteWalk(state, segments);

    const insertAt = tr.mapping.map(to);
    const insMark = state.schema.marks.suggestIns!.create();
    tr.insert(insertAt, state.schema.text(text, [insMark]));
    tr.setSelection(TextSelection.create(tr.doc, insertAt + text.length));

    return tr;
  } catch (err) {
    console.error("[pm-suggest-capture] buildTypeOverTr failed", err);
    return null;
  }
}

/**
 * Inserted ranges recipe: for every step of every transaction in the batch,
 * read its StepMap for spans where new content landed (`newStart !==
 * newEnd`), then map that span forward — first through the rest of ITS OWN
 * transaction's steps (`tr.mapping.slice(i + 1)`), then through any later
 * transactions in the batch — to land in the batch's final doc coordinates.
 * In the overwhelmingly common case (a single transaction) the second loop is
 * a no-op; it's kept for correctness if a caller ever dispatches combined
 * transactions in one appendTransaction batch.
 */
function collectInsertedRanges(transactions: readonly Transaction[]): { from: number; to: number }[] {
  const ranges: { from: number; to: number }[] = [];

  for (let t = 0; t < transactions.length; t++) {
    const tr = transactions[t]!;
    for (let i = 0; i < tr.steps.length; i++) {
      const map = tr.steps[i]!.getMap();
      map.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        if (newStart === newEnd) return;
        const throughRestOfTr = tr.mapping.slice(i + 1);
        let from = throughRestOfTr.map(newStart, 1);
        let to = throughRestOfTr.map(newEnd, -1);
        for (let u = t + 1; u < transactions.length; u++) {
          from = transactions[u]!.mapping.map(from, 1);
          to = transactions[u]!.mapping.map(to, -1);
        }
        if (from < to) ranges.push({ from, to });
      });
    }
  }

  return ranges;
}

/**
 * appendTransaction plugin stamping suggestIns onto text inserted by any
 * doc-changing transaction (typing, paste, IME, redo) that isn't a bypass.
 * Idempotent by construction: text already carrying suggestIns is left
 * untouched, so re-stamping already-marked text (redo re-inserting our own
 * output, or a second pass over the same range) is a no-op. Only text nodes
 * are stamped — inserted block nodes and atoms (markerChip) are left alone;
 * rejecting those is suggestCaptureBackstopPlugin's job, not this plugin's.
 *
 * PM mark inheritance means text typed strictly INSIDE a suggestDel-marked
 * span (including IME composition landing there) arrives carrying
 * suggestDel, not suggestIns — new text masquerading as struck original. This
 * is corrected here too: any inserted text node that doesn't already carry
 * suggestIns gets suggestDel stripped (if present) before suggestIns is
 * added, so genuinely-new content is never left wearing the "struck
 * original" mark.
 */
export function suggestInsStampPlugin(): Plugin {
  return new Plugin({
    key: new PluginKey("suggestInsStamp"),
    appendTransaction(transactions, _oldState, newState) {
      try {
        if (transactions.some((tr) => tr.getMeta(ISLAND_GUARD_BYPASS) === true)) return null;
        if (!transactions.some((tr) => tr.docChanged)) return null;

        const ranges = collectInsertedRanges(transactions);
        if (ranges.length === 0) return null;

        const suggestIns = newState.schema.marks.suggestIns!;
        const suggestDel = newState.schema.marks.suggestDel!;
        const insMark = suggestIns.create();
        const tr = newState.tr;
        let changed = false;

        for (const range of ranges) {
          newState.doc.nodesBetween(range.from, range.to, (node, pos) => {
            if (!node.isText) return true;
            const segFrom = Math.max(pos, range.from);
            const segTo = Math.min(pos + node.nodeSize, range.to);
            if (segFrom >= segTo) return false;
            if (!suggestIns.isInSet(node.marks)) {
              if (suggestDel.isInSet(node.marks)) {
                tr.removeMark(segFrom, segTo, suggestDel);
              }
              tr.addMark(segFrom, segTo, insMark);
              changed = true;
            }
            return false;
          });
        }

        return changed ? tr : null;
      } catch (err) {
        console.error("[pm-suggest-capture] suggestInsStampPlugin failed", err);
        return null;
      }
    },
  });
}

/**
 * Discriminant for why suggestCaptureBackstopPlugin or
 * suggestCaptureViewPlugin blocked/swallowed a gesture — mirrors the
 * `web.suggest.capture_blocked` telemetry event's `reason` tag exactly.
 */
type CaptureBlockReason =
  | "block-structure"
  | "format-mark"
  | "unmarked-removal"
  | "attr-change"
  | "drop"
  | "block-join"
  | "unknown-step";

/** True for an empty slice or a flat (unnested) slice whose every top-level child is a text node — never a block, atom, or open-ended fragment. */
function isFlatTextOnlySlice(slice: Slice): boolean {
  if (slice.content.size === 0) return true;
  if (slice.openStart !== 0 || slice.openEnd !== 0) return false;
  let allText = true;
  slice.content.forEach((node) => {
    if (!node.isText) allText = false;
  });
  return allText;
}

/**
 * Classify a `ReplaceStep`'s inserted slice: null when it's empty or
 * flat/text-only (allowed), otherwise the block reason to reject with.
 */
function classifyInsertedSlice(slice: Slice): CaptureBlockReason | null {
  return isFlatTextOnlySlice(slice) ? null : "block-structure";
}

/**
 * Classify a `ReplaceStep`'s removed range: null when nothing is removed, or
 * when every removed leaf is flat suggestIns-marked text (the capture
 * builders' own retraction case) — otherwise the reason to reject with.
 * `before` is `tr.docs[i]`, the doc as it stood immediately before this step.
 */
function classifyRemovedRange(
  before: PMNode,
  from: number,
  to: number,
  suggestIns: MarkType
): CaptureBlockReason | null {
  if (from >= to) return null;
  const removed = before.slice(from, to);
  if (removed.openStart !== 0 || removed.openEnd !== 0) return "block-structure";
  let reason: CaptureBlockReason | null = null;
  removed.content.forEach((node) => {
    if (reason) return;
    if (!node.isText || !suggestIns.isInSet(node.marks)) reason = "unmarked-removal";
  });
  return reason;
}

/**
 * The doc to read a `ReplaceStep`'s removed content's marks from: walk
 * backward from `stepIndex` through any immediately-preceding run of
 * AddMarkStep/RemoveMarkStep (both have EMPTY StepMaps, so they never shift
 * positions — `from`/`to` stay valid across the whole run) to the doc as it
 * stood before that run started, rather than `tr.docs[stepIndex]` itself.
 *
 * This matters for a combined history undo: PM inverts a transaction's steps
 * in reverse application order, so undoing "insert text, then stamp it
 * suggestIns" naturally produces [RemoveMarkStep(suggestIns), ReplaceStep
 * (delete)] — by `tr.docs[1]` the mark has ALREADY been stripped by step 0,
 * which would otherwise make a perfectly legitimate retraction look like
 * "removing unmarked text". Walking back to `tr.docs[0]` (here, the doc
 * before that RemoveMarkStep ran) reads the mark as it stood a moment
 * earlier in the same transaction instead.
 *
 * This does NOT reopen the backstop: by the time step `stepIndex` is
 * reached, every earlier step 0..stepIndex-1 has already been individually
 * classified as allowed (the filter loop below returns false on the first
 * disallowed step) — so any AddMarkStep/RemoveMarkStep in the walked-back run
 * is guaranteed to be suggestIns/suggestDel (any other mark type would have
 * already failed the format-mark check at its own index). A step sequence
 * that fabricates suggestIns on arbitrary text and then deletes it in the
 * same transaction is still caught: walking back past that fabricated
 * AddMarkStep lands on the doc from BEFORE it ran, where the text was never
 * suggestIns-marked at all.
 */
function markOriginDoc(tr: Transaction, stepIndex: number): PMNode {
  let j = stepIndex;
  while (j > 0 && (tr.steps[j - 1] instanceof AddMarkStep || tr.steps[j - 1] instanceof RemoveMarkStep)) {
    j--;
  }
  return tr.docs[j]!;
}

/** Classify step `i` of `tr`; null means allowed. */
function classifyStep(tr: Transaction, i: number, suggestIns: MarkType): CaptureBlockReason | null {
  const step = tr.steps[i]!;
  if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
    const name = step.mark.type.name;
    return name === "suggestIns" || name === "suggestDel" ? null : "format-mark";
  }
  if (step instanceof ReplaceStep) {
    const insertedReason = classifyInsertedSlice(step.slice);
    if (insertedReason) return insertedReason;
    return classifyRemovedRange(markOriginDoc(tr, i), step.from, step.to, suggestIns);
  }
  if (step instanceof ReplaceAroundStep) return "block-structure";
  if (step instanceof AttrStep || step instanceof DocAttrStep) return "attr-change";
  // Any other/unknown step type (including AddNodeMarkStep/RemoveNodeMarkStep,
  // which nothing in this schema produces) — fail closed.
  return "unknown-step";
}

/**
 * Fail-closed backstop: REJECTS (never repairs) any transaction that would
 * corrupt document bytes in suggest-capture mode. This is the invariant the
 * whole capture pipeline relies on — the builders above (buildDeleteCaptureTr
 * /buildTypeOverTr) and suggestInsStampPlugin's own appended transactions are
 * written to satisfy this filter, not to bypass it; there is no meta-based
 * exemption for "our own" transactions other than ISLAND_GUARD_BYPASS (a
 * programmatic whole-doc re-projection, not a user edit).
 */
export function suggestCaptureBackstopPlugin(opts: { telemetry?: Telemetry } = {}): Plugin {
  return new Plugin({
    key: new PluginKey("suggestCaptureBackstop"),
    filterTransaction(tr, state) {
      if (tr.getMeta(ISLAND_GUARD_BYPASS) === true) return true;
      if (!tr.docChanged) return true;

      const suggestIns = state.schema.marks.suggestIns!;
      for (let i = 0; i < tr.steps.length; i++) {
        const reason = classifyStep(tr, i, suggestIns);
        if (reason !== null) {
          safeEmit(opts.telemetry, "web.suggest.capture_blocked", { reason });
          return false;
        }
      }
      return true;
    },
  });
}

/**
 * Reconcile a native caret/range into EditorState immediately. ProseMirror's
 * DOMObserver normally does this from `selectionchange`, but a pointer move
 * followed by native keyboard navigation and `beforeinput` can all arrive
 * before that listener has run. Calling the same observer synchronously at
 * the input boundary keeps its full DOM-to-PM selection semantics and avoids
 * guessing with a delay.
 *
 * `domObserver` is an intentional EditorView runtime seam used internally by
 * ProseMirror's own key/input handlers, though it is omitted from the public
 * declaration file. Keep the cast confined here.
 */
function reconcileNativeSelection(view: EditorView): void {
  const observer = (
    view as EditorView & { domObserver: { forceFlush(): void; flush(): void } }
  ).domObserver;
  // `flush()` deliberately returns early while `flushSoon()` has a timer
  // queued. `forceFlush()` clears that timer and drains it; the following
  // `flush()` handles the ordinary no-timer case (where forceFlush is a no-op).
  observer.forceFlush();
  observer.flush();
}

/**
 * View-props plugin translating real input gestures (keydown, text input,
 * cut, paste, drop) into the capture builders above, so ordinary editing
 * gestures produce suggestIns/suggestDel transactions instead of direct doc
 * mutations. Complements, but does not replace, suggestCaptureBackstopPlugin
 * — exotic paths this plugin doesn't specifically intercept (e.g. a
 * drag-move within the doc, an input-rule) still fall through to the
 * backstop, which rejects anything it can't prove is capture-safe.
 */
export function suggestCaptureViewPlugin(opts: { telemetry?: Telemetry } = {}): Plugin {
  return new Plugin({
    key: new PluginKey("suggestCaptureView"),
    props: {
      handleKeyDown(view, event) {
        const { key, ctrlKey, metaKey, altKey } = event;

        if ((key === "Backspace" || key === "Delete") && !ctrlKey && !metaKey && !altKey) {
          const { state } = view;
          const { from, to, empty } = state.selection;
          const dir: -1 | 1 = key === "Backspace" ? -1 : 1;

          if (!empty) {
            const tr = buildDeleteCaptureTr(state, from, to, dir);
            if (tr) view.dispatch(tr);
            return true;
          }

          const docSize = state.doc.content.size;
          const rangeFrom = dir === -1 ? from - 1 : from;
          const rangeTo = dir === -1 ? from : from + 1;
          const atDocEdge = rangeFrom < 0 || rangeTo > docSize;

          const tr = buildDeleteCaptureTr(state, rangeFrom, rangeTo, dir);
          if (tr) {
            view.dispatch(tr);
          } else if (!atDocEdge) {
            // The 1-char range crossed into another block (a block-join
            // gesture) rather than being a plain doc-start/doc-end no-op —
            // out of scope for capture mode, so it's swallowed with a signal.
            safeEmit(opts.telemetry, "web.suggest.capture_blocked", { reason: "block-join" });
          }
          return true;
        }

        if (key === "Enter") {
          // Block split is out of scope for capture mode.
          safeEmit(opts.telemetry, "web.suggest.capture_blocked", { reason: "block-structure" });
          return true;
        }

        return false;
      },

      // NOTE: this is a secondary path in real browsers, kept for the cases
      // `beforeinput` below doesn't cover (composition commits, and any
      // engine that doesn't fire `beforeinput`) — see the `beforeinput`
      // handler's doc comment for why the PRIMARY plain-typing path had to
      // move there instead of living only here.
      handleTextInput(view, from, to, text) {
        const tr = buildTypeOverTr(view.state, from, to, text);
        if (tr) view.dispatch(tr);
        return true;
      },

      handleDOMEvents: {
        /**
         * Real-browser root cause (Phase 2b QA; confirmed via a live probe
         * against the actual DOM, not just jsdom): a plain caret typed
         * EXACTLY at a mark-transition boundary (e.g. right after a
         * `**bold**` close, immediately before plain text) never reaches
         * `handleTextInput` above AT ALL. ProseMirror's view only calls
         * `handleTextInput` from its POST-MUTATION DOM-diff path
         * (`readDOMChange`'s narrow "both endpoints in the same existing
         * text node" fast path). At a mark boundary the browser's own
         * contenteditable mutation restructures the DOM enough (splitting/
         * merging the differently-marked text-node siblings straddling the
         * boundary) that this fast path's own precondition fails, so
         * ProseMirror instead falls back to a raw, UNDIFFED `tr.replace`
         * spanning the whole region it couldn't cleanly diff — confirmed
         * live to span far past the single typed character, in one probe
         * all the way to (and past) an unrelated `hardBreak` atom later in
         * the same paragraph. That raw replace's inserted slice is
         * therefore NOT flat/text-only, so `suggestCaptureBackstopPlugin`
         * (correctly, fail-closed) rejects it as `block-structure` — the
         * keystroke is silently swallowed with no doc change and no visible
         * error. `handleTextInput` is provably innocent in this failure: it
         * is simply never invoked for it.
         *
         * Fix: intercept plain single-character `insertText` at the
         * `beforeinput` stage instead — BEFORE the browser mutates the DOM
         * at all — and build+dispatch our own transaction from the CURRENT
         * model selection (`preventDefault()`-ing the native mutation so
         * ProseMirror's fragile post-mutation diff never runs for this
         * input type, so it can never again land in the raw-replace
         * fallback above). IME composition (`inputType !==
         * "insertText"`, or `event.isComposing`/`view.composing`) and every
         * other inputType (paste, deletion, formatting replace, ...) are
         * deliberately left alone here — those still flow through their
         * existing handlers (`transformPasted`/`cut`/`handleKeyDown`/the
         * composition-commit path above) unchanged.
         */
        beforeinput(view, event) {
          if (event.inputType !== "insertText") return false;
          if (event.isComposing || view.composing) return false;
          const text = event.data;
          if (typeof text !== "string" || text.length === 0) return false;
          event.preventDefault();
          // #705: selectionchange may still be queued after a rapid pointer
          // move plus native navigation (for example click -> End -> type).
          // Pull the current DOM caret/range into state before reading it.
          reconcileNativeSelection(view);
          const { from, to } = view.state.selection;
          const tr = buildTypeOverTr(view.state, from, to, text);
          if (tr) view.dispatch(tr);
          return true;
        },

        cut(view, event) {
          const { state } = view;
          const { from, to } = state.selection;
          event.clipboardData?.setData("text/plain", state.doc.textBetween(from, to, "\n"));
          event.preventDefault();
          const tr = buildDeleteCaptureTr(state, from, to, -1);
          if (tr) view.dispatch(tr);
          return true;
        },
      },

      handleDrop(_view, event) {
        event.preventDefault();
        safeEmit(opts.telemetry, "web.suggest.capture_blocked", { reason: "drop" });
        return true;
      },

      transformPasted(slice, view) {
        const flat = slice.content.textBetween(0, slice.content.size, " ", " ");
        if (flat.length === 0) return Slice.empty;
        const suggestIns = view.state.schema.marks.suggestIns!;
        return new Slice(Fragment.from(view.state.schema.text(flat, [suggestIns.create()])), 0, 0);
      },
    },
  });
}

/**
 * Tiptap extension bundling the full capture pipeline (backstop + stamp +
 * view props + the suggest-flush flush-trigger) for live-view assembly
 * (pm-editor.tsx, installed in every mode and gated by `isActive`). `onFlush` is optional —
 * omitting it (the headless `suggestCapturePlugins` default, and any caller
 * that doesn't pass `onSuggestFlush`) simply skips mounting the trigger
 * plugin at all, since a plugin with nothing to call would be dead weight.
 */
export const SuggestCaptureExtension = Extension.create<{
  telemetry?: Telemetry;
  onFlush?: SuggestFlushTriggerOptions["onFlush"];
  /** Issue #451: the flush trigger's idle debounce (see `SuggestFlushTriggerOptions.idleFlushMs`). */
  idleFlushMs?: number;
  /**
   * #1460 U4 (spec D5): whether the editor is in Suggest mode right now. The
   * extension is installed once, in every mode, and is inert while this is
   * false: the backstop lets every transaction through, nothing is stamped,
   * the gesture props answer "not handled" and the flush trigger stands
   * aside (see `gatePlugin` and `SuggestFlushTriggerOptions.isActive`).
   * Omitted = always active (a Suggest-only editor).
   */
  isActive?: () => boolean;
}>({
  name: "suggestCapture",

  addOptions() {
    return { telemetry: undefined, onFlush: undefined, idleFlushMs: undefined, isActive: undefined };
  },

  addProseMirrorPlugins() {
    const { telemetry, onFlush, idleFlushMs, isActive } = this.options;
    const gate = (plugin: Plugin): Plugin => (isActive === undefined ? plugin : gatePlugin(plugin, isActive));
    return [
      gate(suggestCaptureBackstopPlugin({ telemetry })),
      gate(suggestInsStampPlugin()),
      gate(suggestCaptureViewPlugin({ telemetry })),
      ...(onFlush
        ? [
            suggestFlushTriggerPlugin({
              onFlush,
              ...(idleFlushMs !== undefined ? { idleFlushMs } : {}),
              ...(isActive !== undefined ? { isActive } : {}),
            }),
          ]
        : []),
    ];
  },
});

/** The capture plugin set for headless state assembly (no view props — see suggestCaptureViewPlugin/SuggestCaptureExtension for the DOM-facing gesture wiring). `onFlush` is optional, same posture as the extension above — pass it to also mount the suggest-flush flush-trigger plugin for a headless test. */
export function suggestCapturePlugins(
  opts: { telemetry?: Telemetry; onFlush?: SuggestFlushTriggerOptions["onFlush"]; idleFlushMs?: number } = {}
): Plugin[] {
  const { telemetry, onFlush, idleFlushMs } = opts;
  return [
    suggestCaptureBackstopPlugin({ telemetry }),
    suggestInsStampPlugin(),
    ...(onFlush ? [suggestFlushTriggerPlugin({ onFlush, ...(idleFlushMs !== undefined ? { idleFlushMs } : {}) })] : []),
  ];
}
