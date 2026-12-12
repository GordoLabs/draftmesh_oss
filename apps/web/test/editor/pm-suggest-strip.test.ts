// @vitest-environment jsdom
//
// Phase 2b buffer-cleanliness invariant coverage for stripPendingSuggestions
// (pm-suggest-strip.ts) plus its wiring into PmEditor's two capture-mode
// serialization sites (pm-editor.tsx). Headless where possible (state
// assembly + the pure strip function itself); jsdom is only needed for the
// mounted-PmEditor sections near the bottom of the file, so the whole file
// runs under jsdom (matches pm-suggest-capture-view.test.tsx's convention —
// ProseMirror's headless model layer doesn't care either way).
//
// Mark checks compare mark TYPE NAMES throughout, never a MarkType instance
// from a separately-built Schema: a live PmEditor constructs its OWN Schema
// per mounted instance, so `MarkType.isInSet` from this file's module-level
// `buildPmSchema()` would never match a mounted editor's marks (see
// pm-suggest-capture-view.test.tsx's file-header note for the same finding).

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { EditorState } from "@tiptap/pm/state";

import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import {
  buildDeleteCaptureTr,
  buildTypeOverTr,
  suggestCapturePlugins,
} from "../../src/editor/pm/pm-suggest-capture";
import { stripPendingSuggestions } from "../../src/editor/pm/pm-suggest-strip";
import { ISLAND_GUARD_BYPASS } from "../../src/editor/pm/pm-islands";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../../src/connection/telemetry";
import {
  applyRandomOp,
  blockContentRange,
  collectTextblocks,
  firstChipPos,
  mulberry32,
  posAtOffset,
  textOffsetOf,
} from "./suggest-capture-driver";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Same minimal polyfills as
// pm-suggest-capture-view.test.tsx / pm-editor-scaffold.test.tsx.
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

function makeState(doc: PMNode): EditorState {
  return EditorState.create({ schema, doc, plugins: suggestCapturePlugins() });
}

/** Apply a builder's output, failing loudly (not silently) if it unexpectedly returned null. */
function apply(state: EditorState, tr: ReturnType<typeof buildDeleteCaptureTr>): EditorState {
  if (tr === null) throw new Error("expected a transaction, got null");
  return state.apply(tr);
}

// --- Fixture ------------------------------------------------------------
//
// Multi-block corpus touching every shape the spec calls for: a heading, a
// paragraph with bold+italic, a bullet list, a paragraph carrying an inline
// marker chip, a table (degrades to an opaqueBlock island), and a trailing
// plain paragraph.

const FIXTURE_SOURCE =
  "# Suggest Capture Fixture\n" +
  "\n" +
  "This paragraph has **bold** and *italic* words to exercise nested marks.\n" +
  "\n" +
  "- alpha item\n" +
  "- beta item\n" +
  "\n" +
  'This paragraph carries a marker <!--@draftmesh{"type":"comment","id":"c-1","author":"maya","payload":{"text":"note"}}--> right in the middle.\n' +
  "\n" +
  "| A | B |\n" +
  "| - | - |\n" +
  "| 1 | 2 |\n" +
  "\n" +
  "Trailing plain paragraph gives edits somewhere safe to land.\n";

describe("stripPendingSuggestions", () => {
  it("block-level .eq() invariant across a scripted multi-block edit sequence", () => {
    const parse = parseMarkdownToPm(FIXTURE_SOURCE, schema);
    let state = makeState(parse.doc);

    // 1. Plain insert into the heading (block 0) — stamped suggestIns by the
    //    real pipeline's appendTransaction.
    {
      const { from, to } = blockContentRange(state.doc, 0);
      const pos = posAtOffset(state.doc, from, to, 3);
      state = state.apply(state.tr.insert(pos, schema.text("XYZ")));
    }

    // 2. Backspace-capture one character INSIDE the bold word (block 1) —
    //    suggestDel stacks on top of the existing bold mark.
    {
      const { from, to } = blockContentRange(state.doc, 1);
      const boldOffset = textOffsetOf(state.doc, from, to, "bold") + 1;
      const pos = posAtOffset(state.doc, from, to, boldOffset);
      state = apply(state, buildDeleteCaptureTr(state, pos - 1, pos, -1));
    }

    // 3. Type-over "alpha" -> "aleph" inside the first bullet item (block 2).
    {
      const { from, to } = blockContentRange(state.doc, 2);
      const wordOffset = textOffsetOf(state.doc, from, to, "alpha");
      const fromPos = posAtOffset(state.doc, from, to, wordOffset);
      const toPos = posAtOffset(state.doc, from, to, wordOffset + "alpha".length);
      state = apply(state, buildTypeOverTr(state, fromPos, toPos, "aleph"));
    }

    // 4. Backspace-capture the character right before the marker chip
    //    (block 3) — the chip itself (D-2) must survive completely untouched.
    {
      const { from, to } = blockContentRange(state.doc, 3);
      const chipPos = firstChipPos(state.doc, from, to);
      state = apply(state, buildDeleteCaptureTr(state, chipPos - 1, chipPos, -1));
    }

    // 5. Plain insert into the trailing paragraph (last block).
    {
      const lastIndex = state.doc.childCount - 1;
      const { from, to } = blockContentRange(state.doc, lastIndex);
      const pos = posAtOffset(state.doc, from, to, 0);
      state = state.apply(state.tr.insert(pos, schema.text("EDIT ")));
    }

    const stripped = stripPendingSuggestions(state.doc);
    expect(stripped.childCount).toBe(parse.doc.childCount);
    for (let i = 0; i < parse.doc.childCount; i++) {
      expect(stripped.child(i).eq(parse.doc.child(i)), `block ${i} did not strip back to its original`).toBe(true);
    }
    expect(serializeDocument(parse, stripped)).toBe(parse.source);
  });

  it("randomized property (seeded): strip -> serialize === source and per-block .eq() hold after ~25 randomized edit sequences", () => {
    const parse = parseMarkdownToPm(FIXTURE_SOURCE, schema);
    const seed = 0xc0ffee;
    const rng = mulberry32(seed);

    for (let iter = 0; iter < 25; iter++) {
      let state = makeState(parse.doc);
      for (let opIndex = 0; opIndex < 30; opIndex++) {
        state = applyRandomOp(state, rng);
      }

      const label = `iter=${iter} seed=0x${seed.toString(16)}`;
      const stripped = stripPendingSuggestions(state.doc);

      expect(stripped.childCount, label).toBe(parse.doc.childCount);
      for (let i = 0; i < parse.doc.childCount; i++) {
        expect(stripped.child(i).eq(parse.doc.child(i)), `${label} block=${i}`).toBe(true);
      }
      expect(serializeDocument(parse, stripped), label).toBe(parse.source);
    }
  });

  describe("purity + identity", () => {
    it("never mutates the input doc", () => {
      const parse = parseMarkdownToPm("Hello world\n", schema);
      let state = makeState(parse.doc);
      state = state.apply(state.tr.insert(7, schema.text("X")));
      const before = state.doc.toJSON();

      stripPendingSuggestions(state.doc);

      expect(state.doc.toJSON()).toEqual(before);
    });

    it("a doc with no pending marks returns the SAME object (===)", () => {
      const { doc } = parseMarkdownToPm("Hello world\n", schema);
      expect(stripPendingSuggestions(doc)).toBe(doc);
    });

    it("stripping twice is idempotent", () => {
      const parse = parseMarkdownToPm("Hello world\n", schema);
      let state = makeState(parse.doc);
      state = state.apply(state.tr.insert(7, schema.text("X")));
      state = apply(state, buildDeleteCaptureTr(state, 1, 6, -1)); // strike "Hello"

      const once = stripPendingSuggestions(state.doc);
      const twice = stripPendingSuggestions(once);

      expect(twice).toBe(once);
      expect(twice.eq(once)).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("(a) an entirely-ins doc (typed into an empty-source placeholder) strips back to the placeholder paragraph", () => {
      const parse = parseMarkdownToPm("", schema);
      let state = makeState(parse.doc);
      state = state.apply(state.tr.insert(1, schema.text("Hello")));

      const stripped = stripPendingSuggestions(state.doc);

      expect(stripped.eq(parse.doc)).toBe(true);
      expect(serializeDocument(parse, stripped)).toBe(parse.source);
    });

    it("(b) a suggestDel span covering an entire block's text strips back to the original text, never an empty block", () => {
      const parse = parseMarkdownToPm("Hello world\n", schema);
      const state = makeState(parse.doc);
      const tr = state.tr.addMark(1, state.doc.content.size - 1, schema.marks.suggestDel!.create());
      const delState = state.apply(tr);

      const stripped = stripPendingSuggestions(delState.doc);

      expect(stripped.eq(parse.doc)).toBe(true);
      expect(stripped.textContent).toBe("Hello world");
    });

    it("(c) suggestDel over bold text preserves the bold mark byte-exactly after strip", () => {
      const boldMark = schema.marks.bold!.create({ mdMarker: "**" });
      const delMark = schema.marks.suggestDel!.create();
      const para = schema.nodes.paragraph!.create(null, [schema.text("bold", [boldMark, delMark])]);
      const doc = schema.nodes.doc!.create(null, [para]);

      const stripped = stripPendingSuggestions(doc);
      const textNode = stripped.child(0).firstChild!;

      expect(textNode.text).toBe("bold");
      expect(textNode.marks.some((mark) => mark.type.name === "bold")).toBe(true);
      expect(textNode.marks.some((mark) => mark.type.name === "suggestDel")).toBe(false);
    });

    it("(d) suggestIns text adjacent to a markerChip strips away cleanly; the chip and its rawText are untouched", () => {
      const parse = parseMarkdownToPm(FIXTURE_SOURCE, schema);
      let state = makeState(parse.doc);

      const chipBlockIndex = 3; // the paragraph carrying the marker chip
      const { from, to } = blockContentRange(state.doc, chipBlockIndex);
      const chipPos = firstChipPos(state.doc, from, to);

      // Insert plain (soon-to-be-stamped) text immediately AFTER the chip.
      state = state.apply(state.tr.insert(chipPos + 1, schema.text("NEW")));

      const stripped = stripPendingSuggestions(state.doc);
      expect(stripped.child(chipBlockIndex).eq(parse.doc.child(chipBlockIndex))).toBe(true);
      expect(serializeDocument(parse, stripped)).toBe(parse.source);
    });
  });
});

// --- PmEditor serialization-site wiring ----------------------------------

/** Recording Telemetry stub: captures every emitted (event, tags) pair in order. Mirrors pm-suggest-capture-view.test.tsx's helper. */
function recordingTelemetry(): {
  telemetry: Telemetry;
  events: { event: WebTelemetryEvent; tags?: TelemetryTags }[];
} {
  const events: { event: WebTelemetryEvent; tags?: TelemetryTags }[] = [];
  return {
    telemetry: {
      emit(event, tags) {
        events.push({ event, tags: tags as TelemetryTags | undefined });
      },
    },
    events,
  };
}

describe("PmEditor capture-mode serialization sites", () => {
  it("serialize() in capture mode with pending marks returns the exact source", async () => {
    const fixture = "Hello world\n";
    const ref = createRef<PmEditorHandle>();

    await act(async () => {
      render(createElement(PmEditor, { ref, source: fixture, mode: "suggest" }));
    });
    const editor = ref.current!.editor!;

    act(() => {
      editor.view.dispatch(editor.state.tr.insert(7, editor.state.schema.text("X")));
    });

    expect(ref.current!.serialize()).toBe(fixture);
  });

  it("non-capture PmEditor is unaffected: serialize() reflects the raw edit, not the source", async () => {
    const fixture = "Hello world\n";
    const ref = createRef<PmEditorHandle>();

    await act(async () => {
      render(createElement(PmEditor, { ref, source: fixture }));
    });
    const editor = ref.current!.editor!;

    act(() => {
      editor.commands.insertContentAt(7, "X");
    });

    const markdown = ref.current!.serialize();
    expect(markdown).toContain("X");
    expect(markdown).not.toBe(fixture);
  });

  // #1461 U5.4: the leak backstop runs at exactly two sites — serialize() in
  // Suggest and leaveSuggest() — never per keystroke.
  it("leak path: a bypass-inserted plain edit trips the backstop at serialize() and at leaveSuggest(), not at the keystroke", async () => {
    const fixture = "Hello world\n";
    const ref = createRef<PmEditorHandle>();
    const { telemetry, events } = recordingTelemetry();
    const serializeErrors: unknown[] = [];
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await act(async () => {
        render(
          createElement(PmEditor, {
            ref,
            source: fixture,
            mode: "suggest",
            telemetry,
            onSerializeError: (err: unknown) => serializeErrors.push(err),
          })
        );
      });
      const editor = ref.current!.editor!;

      // A programmatic bypass transaction — like the re-projection's own
      // ISLAND_GUARD_BYPASS dispatch, but issued directly (never moving the
      // committed source). The bypass also skips suggestInsStampPlugin's
      // stamping (its appendTransaction stands down for ISLAND_GUARD_BYPASS
      // transactions too), so the inserted text is genuinely plain — nothing
      // for stripPendingSuggestions to remove: exactly the leak this backstop
      // exists to catch.
      const tr = editor.state.tr.insertText("LEAK", 1);
      tr.setMeta(ISLAND_GUARD_BYPASS, true);
      // The keystroke itself serializes nothing and so cannot trip anything.
      expect(() => editor.view.dispatch(tr)).not.toThrow();
      expect(events).toHaveLength(0);

      // The caller-initiated serialize runs it, and never returns the leaked bytes.
      expect(() => ref.current!.serialize()).toThrow(/suggest-capture leak at serialize/);
      expect(events).toEqual([{ event: "web.suggest.pending_leak", tags: { site: "getMarkdown" } }]);
      expect(consoleErrorSpy.mock.calls.some((call) => String(call[0]).includes("suggest-capture leak"))).toBe(true);
      expect(serializeErrors).toHaveLength(0);

      // …and so does leaving Suggest, with the same telemetry contract.
      events.length = 0;
      expect(() => ref.current!.leaveSuggest()).toThrow(/suggest-capture leak at leaveSuggest/);
      expect(events).toEqual([{ event: "web.suggest.pending_leak", tags: { site: "getMarkdown" } }]);
      expect(serializeErrors).toHaveLength(0);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
