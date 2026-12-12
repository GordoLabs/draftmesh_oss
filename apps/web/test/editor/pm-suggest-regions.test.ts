// @vitest-environment jsdom
//
// Phase 2b: geometric pending-region model + flush triggers
// coverage. Headless-first (scanner/touch-test/pure computeNewlyFlushable
// logic need no DOM at all); the trigger PLUGIN itself (cursor-leave
// scheduling, blur/destroy/imperative full flushes) is exercised through a
// live, jsdom-mounted PmEditor — same rationale as pm-suggest-capture-view
// .test.tsx: the plugin's `view.update`/`destroy` hooks need a real
// EditorView, and PmEditor is this codebase's one live-view assembly point
// for suggest-capture (SuggestCaptureExtension always mounts the trigger
// plugin in capture mode — see pm-editor.tsx).
//
// Mark checks compare mark TYPE NAMES throughout, never a MarkType instance
// from a separately-built Schema — same rationale as pm-suggest-capture-view
// .test.tsx's file-header note: a mounted PmEditor builds its own schema per
// instance, so a module-level `buildPmSchema()` MarkType would never
// `isInSet`-match a live editor's marks.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import {
  clearScheduledFlushes,
  computeNewlyFlushable,
  regionTouched,
  requestFullFlush,
  scanPendingRegions,
  type PendingRegion,
  type SuggestFlushCause,
} from "../../src/editor/pm/pm-suggest-regions";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Same minimal polyfills as
// pm-suggest-capture-view.test.tsx.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const schema = buildPmSchema();
const insMark = schema.marks.suggestIns!.create();
const delMark = schema.marks.suggestDel!.create();

describe("scanPendingRegions", () => {
  it("finds a lone ins region, an interleaved del/ins/del region (ONE region, 3 segments), and a region in a second block", () => {
    const para1 = schema.nodes.paragraph!.create(null, [
      schema.text("aa"),
      schema.text("X", [insMark]), // lone ins region
      schema.text("gap"),
      schema.text("b", [delMark]),
      schema.text("c", [insMark]),
      schema.text("d", [delMark]), // interleaved triple: one region, 3 segments
      schema.text("zz"),
    ]);
    const para2 = schema.nodes.paragraph!.create(null, [
      schema.text("before"),
      schema.text("Y", [delMark]),
      schema.text("after"),
    ]);
    const doc = schema.nodes.doc!.create(null, [para1, para2]);

    const regions = scanPendingRegions(doc);
    expect(regions).toHaveLength(3);

    expect(regions[0]!.blockIndex).toBe(0);
    expect(regions[0]!.segments).toEqual([{ kind: "ins", from: regions[0]!.from, to: regions[0]!.to, text: "X" }]);

    expect(regions[1]!.blockIndex).toBe(0);
    expect(regions[1]!.segments.map((s) => s.kind)).toEqual(["del", "ins", "del"]);
    expect(regions[1]!.segments.map((s) => s.text)).toEqual(["b", "c", "d"]);

    expect(regions[2]!.blockIndex).toBe(1);
    expect(regions[2]!.segments).toEqual([{ kind: "del", from: regions[2]!.from, to: regions[2]!.to, text: "Y" }]);
  });

  it("adjacent same-kind text nodes merge into one segment", () => {
    const para = schema.nodes.paragraph!.create(null, [
      schema.text("a", [insMark]),
      schema.text("bc", [insMark]),
    ]);
    const doc = schema.nodes.doc!.create(null, [para]);

    const regions = scanPendingRegions(doc);
    expect(regions).toHaveLength(1);
    expect(regions[0]!.segments).toHaveLength(1);
    expect(regions[0]!.segments[0]!.text).toBe("abc");
  });

  it("an inline atom (markerChip) is a boundary: text marked on both sides is 2 regions, same blockIndex", () => {
    const chip = schema.nodes.markerChip!.create({
      rawText: "<!--x-->",
      markerId: "m1",
      markerType: "comment",
      author: null,
      principalKind: null,
    });
    const para = schema.nodes.paragraph!.create(null, [
      schema.text("before", [insMark]),
      chip,
      schema.text("after", [insMark]),
    ]);
    const doc = schema.nodes.doc!.create(null, [para]);

    const regions = scanPendingRegions(doc);
    expect(regions).toHaveLength(2);
    expect(regions[0]!.blockIndex).toBe(0);
    expect(regions[1]!.blockIndex).toBe(0);
    expect(regions[0]!.segments[0]!.text).toBe("before");
    expect(regions[1]!.segments[0]!.text).toBe("after");
  });

  it("nested textblocks (two list items under one bulletList) are 2 regions sharing one top-level blockIndex", () => {
    const item1 = schema.nodes.listItem!.create(
      null,
      schema.nodes.paragraph!.create(null, [schema.text("one", [insMark])])
    );
    const item2 = schema.nodes.listItem!.create(
      null,
      schema.nodes.paragraph!.create(null, [schema.text("two", [insMark])])
    );
    const list = schema.nodes.bulletList!.create(null, [item1, item2]);
    const doc = schema.nodes.doc!.create(null, [list]);

    const regions = scanPendingRegions(doc);
    expect(regions).toHaveLength(2);
    expect(regions[0]!.blockIndex).toBe(0);
    expect(regions[1]!.blockIndex).toBe(0);
    expect(regions[0]!.segments[0]!.text).toBe("one");
    expect(regions[1]!.segments[0]!.text).toBe("two");
  });

  it("a plain (unmarked) gap splits two ins runs into two regions; del-marking the gap joins them into one region with 3 segments", () => {
    const suggestDelType = schema.marks.suggestDel!;
    const para = schema.nodes.paragraph!.create(null, [
      schema.text("aa", [insMark]),
      schema.text("cd"),
      schema.text("bb", [insMark]),
    ]);
    let doc = schema.nodes.doc!.create(null, [para]);

    const before = scanPendingRegions(doc);
    expect(before).toHaveLength(2);
    expect(before[0]!.segments[0]!.text).toBe("aa");
    expect(before[1]!.segments[0]!.text).toBe("bb");

    // Del-mark the "cd" gap directly (no view/transaction machinery needed
    // for a pure scan test) — resolve its offsets via the before[] regions.
    const gapFrom = before[0]!.to;
    const gapTo = before[1]!.from;
    const state = EditorState.create({ schema, doc });
    const tr = state.tr.addMark(gapFrom, gapTo, suggestDelType.create());
    doc = state.apply(tr).doc;

    const after = scanPendingRegions(doc);
    expect(after).toHaveLength(1);
    expect(after[0]!.segments.map((s) => s.kind)).toEqual(["ins", "del", "ins"]);
    expect(after[0]!.segments.map((s) => s.text)).toEqual(["aa", "cd", "bb"]);
    expect(after[0]!.from).toBe(before[0]!.from);
    expect(after[0]!.to).toBe(before[1]!.to);
  });

  it("empty doc / doc with no pending marks at all -> no regions", () => {
    const doc = schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create(null, [schema.text("plain")])]);
    expect(scanPendingRegions(doc)).toEqual([]);
  });
});

describe("regionTouched", () => {
  const doc = schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create(null, [schema.text("0123456789")])]);
  const region: PendingRegion = { blockIndex: 0, from: 5, to: 8, segments: [] };

  it("head at region.from -> touched (boundary-inclusive)", () => {
    const selection = TextSelection.create(doc, 5);
    expect(regionTouched(region, selection)).toBe(true);
  });

  it("head at region.to -> touched (boundary-inclusive)", () => {
    const selection = TextSelection.create(doc, 8);
    expect(regionTouched(region, selection)).toBe(true);
  });

  it("head outside, anchor inside -> touched", () => {
    const selection = TextSelection.create(doc, 6, 2); // anchor 6 (inside), head 2 (outside)
    expect(regionTouched(region, selection)).toBe(true);
  });

  it("both head and anchor outside -> untouched", () => {
    const selection = TextSelection.create(doc, 1, 2);
    expect(regionTouched(region, selection)).toBe(false);
  });
});

describe("computeNewlyFlushable", () => {
  const doc = schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create(null, [schema.text("0123456789")])]);
  const regionA: PendingRegion = { blockIndex: 0, from: 2, to: 4, segments: [] };
  const regionB: PendingRegion = { blockIndex: 0, from: 6, to: 8, segments: [] };

  it("excludes a touched region and includes an untouched, unscheduled one", () => {
    const selection = TextSelection.create(doc, 3); // inside regionA
    const result = computeNewlyFlushable([regionA, regionB], selection, []);
    expect(result).toEqual([regionB]);
  });

  it("excludes an already-scheduled region even when untouched", () => {
    const selection = TextSelection.create(doc, 10); // outside both
    const result = computeNewlyFlushable([regionA, regionB], selection, [{ from: regionA.from, to: regionA.to }]);
    expect(result).toEqual([regionB]);
  });

  it("returns empty when every region is touched or scheduled", () => {
    const selection = TextSelection.create(doc, 3); // inside regionA
    const result = computeNewlyFlushable([regionA, regionB], selection, [{ from: regionB.from, to: regionB.to }]);
    expect(result).toEqual([]);
  });
});

// --- Live (jsdom) plugin coverage: cursor-leave scheduling, blur/destroy/
// imperative full flushes, pre-adopt, and the handle method. Mirrors
// pm-suggest-capture-view.test.tsx's PmEditor-via-ref conventions.

interface FlushCall {
  regions: PendingRegion[];
  cause: SuggestFlushCause;
  docText: string;
}

function recordFlushes(): { onSuggestFlush: (r: PendingRegion[], c: SuggestFlushCause, d: PMNode) => void; calls: FlushCall[] } {
  const calls: FlushCall[] = [];
  return {
    onSuggestFlush: (regions, cause, doc) => {
      calls.push({ regions, cause, docText: doc.textContent });
    },
    calls,
  };
}

/** Absolute PM position right after the first occurrence of `needle` in some text node of `doc`. */
function posAfterText(doc: PMNode, needle: string): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.isText && node.text !== undefined) {
      const idx = node.text.indexOf(needle);
      if (idx !== -1) {
        found = pos + idx + needle.length;
        return false;
      }
    }
    return true;
  });
  if (found === -1) throw new Error(`posAfterText: "${needle}" not found`);
  return found;
}

async function mountEditor(props: {
  source?: string;
  onSuggestFlush?: (r: PendingRegion[], c: SuggestFlushCause, d: PMNode) => void;
  suggestIdleFlushMs?: number;
}): Promise<{ ref: React.RefObject<PmEditorHandle | null>; unmount: () => void }> {
  const ref = createRef<PmEditorHandle>();
  let unmount: () => void = () => {};
  await act(async () => {
    const result = render(
      createElement(PmEditor, {
        ref,
        source: props.source ?? "Hello world\n",
        mode: "suggest",
        onSuggestFlush: props.onSuggestFlush,
        suggestIdleFlushMs: props.suggestIdleFlushMs,
      })
    );
    unmount = result.unmount;
  });
  return { ref, unmount };
}

describe("suggest flush trigger — live PmEditor", () => {
  it("cursor-leave: typing at the region tail never flushes; a selection moving outside flushes ONCE; further shuffling outside doesn't re-fire", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ onSuggestFlush });
    const editor = ref.current!.editor!;

    // "Hello world": insert "X" at 7 (between "Hello " and "world") — creates
    // a pending ins region [7,8).
    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    expect(calls).toHaveLength(0);

    // Extend the region at its own tail (caret always lands AT the region's
    // new `to`, which is boundary-inclusive-touched) across several
    // transactions — never flushes.
    act(() => {
      editor.commands.insertContentAt(8, "Y");
    });
    act(() => {
      editor.commands.insertContentAt(9, "Z");
    });
    expect(calls).toHaveLength(0);

    // A selection-only transaction moving the caret away from the region.
    act(() => {
      editor.commands.setTextSelection(1);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cause).toBe("cursor-leave");
    expect(calls[0]!.regions).toHaveLength(1);
    expect(calls[0]!.regions[0]!.segments[0]!.text).toBe("XYZ");

    // Subsequent selection shuffling, still outside the region — no re-fire
    // (already scheduled).
    act(() => {
      editor.commands.setTextSelection(2);
    });
    act(() => {
      editor.commands.setTextSelection(3);
    });
    expect(calls).toHaveLength(1);
  });

  it("clearScheduledFlushes: after clearing, the next outside-selection update re-flushes the same region", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ onSuggestFlush });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });
    expect(calls).toHaveLength(1);

    act(() => {
      editor.commands.setTextSelection(2);
    });
    expect(calls).toHaveLength(1); // still scheduled, no re-fire yet

    act(() => {
      clearScheduledFlushes(editor.view);
    });
    act(() => {
      editor.commands.setTextSelection(3);
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.cause).toBe("cursor-leave");
  });

  it("zero regions: retract fully, then blur -> onFlush is NOT invoked at all", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ onSuggestFlush });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    // Retract it (backspace at the tail deletes the pending ins char, since
    // it's a genuinely unsubmitted insertion — see pm-suggest-capture.ts).
    act(() => {
      const pos = editor.state.selection.from;
      editor.view.dispatch(editor.state.tr.delete(pos - 1, pos));
    });
    expect(scanPendingRegions(editor.state.doc)).toHaveLength(0);

    act(() => {
      editor.view.someProp("handleDOMEvents", (handlers) => handlers.blur?.(editor.view, new FocusEvent("blur")));
    });
    expect(calls).toHaveLength(0);
  });

  it("blur flushes ALL non-empty regions across blocks at once with cause 'blur'", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ source: "Hello world\n\nFoo bar\n", onSuggestFlush });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.insertContentAt(posAfterText(editor.state.doc, "Hello"), "A");
    });
    // Recompute the second block's insert position against the FRESH doc —
    // the first insert shifted every later position by 1. This ALSO moves
    // the selection into the second block, away from the first block's now-
    // untouched region — a genuine cursor-leave fires for it right here,
    // before blur ever happens (asserted explicitly below).
    act(() => {
      editor.commands.insertContentAt(posAfterText(editor.state.doc, "Foo"), "B");
    });

    expect(scanPendingRegions(editor.state.doc)).toHaveLength(2);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cause).toBe("cursor-leave");
    expect(calls[0]!.regions).toHaveLength(1);

    act(() => {
      editor.view.someProp("handleDOMEvents", (handlers) => handlers.blur?.(editor.view, new FocusEvent("blur")));
    });

    // Blur flushes EVERY non-empty region, including the one already
    // scheduled by the cursor-leave above — idempotence downstream makes
    // that re-fire harmless (see suggestFlushTriggerPlugin's doc comment).
    expect(calls).toHaveLength(2);
    expect(calls[1]!.cause).toBe("blur");
    expect(calls[1]!.regions).toHaveLength(2);
  });

  it("requestFullFlush fires cause 'imperative'; the handle's flushPendingSuggestions delegates to it", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ onSuggestFlush });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });

    act(() => {
      requestFullFlush(editor.view, "imperative");
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cause).toBe("imperative");

    // The handle method is a thin wrapper — same effect via ref.
    act(() => {
      editor.commands.insertContentAt(editor.state.selection.from, "Y");
    });
    act(() => {
      ref.current!.flushPendingSuggestions();
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.cause).toBe("imperative");
  });

  it("flushPendingSuggestions is a no-op before the editor exists / without capture=\"suggest\"", async () => {
    const ref = createRef<PmEditorHandle>();
    await act(async () => {
      render(createElement(PmEditor, { ref, source: "Hello world\n" })); // no `capture` prop
    });
    expect(() => ref.current!.flushPendingSuggestions()).not.toThrow();
  });

  it("destroy: unmounting with a pending region flushes it with cause 'destroy'", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const ref = createRef<PmEditorHandle>();
    let unmount!: () => void;
    await act(async () => {
      const result = render(
        createElement(PmEditor, { ref, source: "Hello world\n", mode: "suggest", onSuggestFlush })
      );
      unmount = result.unmount;
    });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    expect(calls).toHaveLength(0);

    // @tiptap/react's useEditor doesn't destroy the underlying Editor (and
    // therefore doesn't call the PM view's plugin `destroy()` hooks)
    // synchronously on unmount — it defers via a 1ms `setTimeout` (see
    // EditorInstanceManager.scheduleDestroy in @tiptap/react) so a
    // remount-on-the-next-tick doesn't tear down and rebuild for nothing.
    // Must actually wait past that tick for `destroy()` to fire.
    await act(async () => {
      unmount();
      await new Promise((resolve) => setTimeout(resolve, 5));
    });

    // Three flushes fire here, from three independent sources: @tiptap/react
    // (>= 3.30) unregisters its mobile-Enter plugin as EditorContent
    // unmounts, and the plugin-set change makes ProseMirror destroy and
    // rebuild every plugin view, so the plugin's `destroy()` runs once there;
    // then a React unmount-cleanup flush (added in commit a33216f); then the
    // plugin's own deferred `destroy()` flush (asserted above to land ~1ms
    // later via the `setTimeout`). All fire with cause "destroy" and describe
    // the same pending region — the later ones are harmless re-reports, made
    // safe by the flush controller's descriptor dedupe (see
    // pm-suggest-flush.ts), so asserting on all of them (rather than relaxing
    // to ">= 1") pins that every source agrees on cause and region content.
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.cause).toBe("destroy");
      expect(call.regions).toHaveLength(1);
      expect(call.regions[0]!.segments[0]!.text).toBe("X");
    }
  });

  it("pre-adopt: a source-prop change flushes pending regions (doc still carries pending marks) BEFORE the re-projection wipes them", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    // This test's `onSuggestFlush` recorder above IS what "captures" every
    // pending region here (asserted below) — the guard just needs a
    // `suggestGuard` telling pm-editor.tsx's re-projection that
    // nothing is being silently dropped, so its Phase 2b loss-guard fallback
    // (no `suggestGuard` at all -> treat ANY pending marks as unsafe) doesn't
    // fire and mask what this test actually exercises: the pre-adopt TRIGGER
    // itself (ordering/cause/regions), not the guard.
    const suggestGuard = { hasUnsnapshotPending: () => false };
    const ref = createRef<PmEditorHandle>();
    await act(async () => {
      render(createElement(PmEditor, { ref, source: "Hello world\n", mode: "suggest", onSuggestFlush, suggestGuard }));
    });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    expect(calls).toHaveLength(0);
    expect(scanPendingRegions(editor.state.doc)).toHaveLength(1);

    act(() => {
      // #1461 U5.5: `source` is mount-only; a re-projection is an adopt.
      ref.current!.adopt("Different content\n");
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.cause).toBe("pre-adopt");
    // The doc passed to onFlush is the doc AS IT STOOD with pending marks
    // still present — ordering assertion (flush fires before the wipe).
    expect(calls[0]!.regions).toHaveLength(1);
    expect(calls[0]!.docText).toContain("Hello");

    // After re-projection, pending marks are gone (fresh parse of the new source).
    expect(scanPendingRegions(editor.state.doc)).toHaveLength(0);
    expect(editor.state.doc.textContent).toContain("Different content");
  });

  it("a region born and left in ONE transaction (programmatic insert away from the selection) flushes on that same update", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ onSuggestFlush });
    const editor = ref.current!.editor!;

    // Selection stays at the doc start (position 1); the marked insert lands
    // far away at position 7 in the SAME transaction the stamping
    // appendTransaction batch produces — the region is both born and outside
    // the (unmoved) selection in one update.
    act(() => {
      editor.commands.setTextSelection(1);
    });
    act(() => {
      const insMarkLive = editor.state.schema.marks.suggestIns!.create();
      const tr = editor.state.tr.insert(7, editor.state.schema.text("Q", [insMarkLive]));
      editor.view.dispatch(tr);
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.cause).toBe("cursor-leave");
    expect(calls[0]!.regions).toHaveLength(1);
    expect(calls[0]!.regions[0]!.segments[0]!.text).toBe("Q");
  });
});

// --- Issue #451: the idle trigger. A type-over used to flush only when the
// caret left it (or on blur/unmount/mode switch), so one typed and abandoned
// by closing the tab was lost. With `suggestIdleFlushMs` set, a typing pause
// that long flushes every pending region. Fake timers are switched on only
// AFTER mount (Tiptap's own lifecycle uses timers) and every pending timer is
// run out before they are switched off again.

describe("suggest flush trigger — idle trigger (#451)", () => {
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("flushes the region with cause 'idle' once typing pauses for the window, with the caret still inside it", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ onSuggestFlush, suggestIdleFlushMs: 1500 });
    const editor = ref.current!.editor!;
    vi.useFakeTimers();

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    // Keep the caret at the region's tail, the way real typing leaves it.
    act(() => {
      editor.commands.setTextSelection(8);
    });
    expect(calls).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    // Another keystroke inside the window pushes the flush back.
    act(() => {
      editor.commands.insertContentAt(8, "Y");
    });
    act(() => {
      editor.commands.setTextSelection(9);
    });
    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(calls).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cause).toBe("idle");
    expect(calls[0]!.regions).toHaveLength(1);
    expect(calls[0]!.regions[0]!.segments[0]!.text).toBe("XY");

    // Selection-only moves never re-arm it: nothing else fires on its own.
    act(() => {
      editor.commands.setTextSelection(9);
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(calls.filter((c) => c.cause === "idle")).toHaveLength(1);
  });

  it("is off when no idle window is configured", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ onSuggestFlush });
    const editor = ref.current!.editor!;
    vi.useFakeTimers();

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    act(() => {
      editor.commands.setTextSelection(8);
    });
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(calls.filter((c) => c.cause === "idle")).toHaveLength(0);
  });

  it("a region retracted before the window elapses produces no idle flush", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ onSuggestFlush, suggestIdleFlushMs: 1500 });
    const editor = ref.current!.editor!;
    vi.useFakeTimers();

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    act(() => {
      editor.commands.setTextSelection(8);
    });
    // Retract the pending insertion (Backspace over your own unsaved
    // insertion genuinely deletes it) — the doc changes and no region is
    // left, the same position an adoption re-projection leaves this plugin in.
    act(() => {
      editor.commands.deleteRange({ from: 7, to: 8 });
    });
    expect(scanPendingRegions(editor.state.doc)).toHaveLength(0);
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(calls.filter((c) => c.cause === "idle")).toHaveLength(0);
  });

  it("waits out an open IME composition instead of flushing the uncommitted reading", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref } = await mountEditor({ onSuggestFlush, suggestIdleFlushMs: 1500 });
    const editor = ref.current!.editor!;
    vi.useFakeTimers();

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    act(() => {
      editor.commands.setTextSelection(8);
    });
    // `EditorView.composing` reads `view.input.composing` — the flag PM
    // itself holds between compositionstart and compositionend.
    const input = (editor.view as unknown as { input: { composing: boolean } }).input;
    input.composing = true;
    act(() => {
      vi.advanceTimersByTime(4500);
    });
    expect(calls.filter((c) => c.cause === "idle")).toHaveLength(0);

    // Composition committed with no further doc change: the next window
    // flushes on its own.
    input.composing = false;
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    expect(calls.filter((c) => c.cause === "idle")).toHaveLength(1);
  });

  it("never fires after the editor is destroyed", async () => {
    const { onSuggestFlush, calls } = recordFlushes();
    const { ref, unmount } = await mountEditor({ onSuggestFlush, suggestIdleFlushMs: 1500 });
    const editor = ref.current!.editor!;
    vi.useFakeTimers();

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });
    act(() => {
      editor.commands.setTextSelection(8);
    });
    act(() => {
      unmount();
    });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(calls.some((c) => c.cause === "destroy")).toBe(true);
    expect(calls.filter((c) => c.cause === "idle")).toHaveLength(0);
  });
});
