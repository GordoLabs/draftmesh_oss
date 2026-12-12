// @vitest-environment jsdom
//
// #498: Edit mode re-parsed the whole document on every PmEditor render
// (`useRef(parseMarkdownToPm(…))` evaluates its argument every time) and ~3x
// on mount, and an inline `editorProps` object made every render call
// `editor.setOptions`. These pin the fix: one parse per mount, none per
// re-render, no setOptions per re-render, and a memoized component.

import { vi } from "vitest";

// Count every whole-document parse PmEditor asks for, through either
// projection entry point: `parseMarkdownToPm`, and since #1451 U1b the mount
// path's `parseMarkdownToPmProgressive` (the exports themselves, so a memo hit
// inside md-to-pm still counts as a call PmEditor made; progressive's own
// internal call to `parseMarkdownToPm` for a small document is not a second
// one). `hydrateRange` projects ONE pending block after first paint; it is
// counted per range so a test can prove no block is projected twice.
const parseSpy = vi.hoisted(() => ({ calls: 0, hydrated: [] as string[] }));
vi.mock("../../src/editor/pm/md-to-pm", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/editor/pm/md-to-pm")>();
  return {
    ...original,
    parseMarkdownToPm: (...args: Parameters<typeof original.parseMarkdownToPm>) => {
      parseSpy.calls += 1;
      return original.parseMarkdownToPm(...args);
    },
    parseMarkdownToPmProgressive: (...args: Parameters<typeof original.parseMarkdownToPmProgressive>) => {
      parseSpy.calls += 1;
      return original.parseMarkdownToPmProgressive(...args);
    },
    hydrateRange: (...args: Parameters<typeof original.hydrateRange>) => {
      parseSpy.hydrated.push(`${args[2].from}-${args[2].to}`);
      return original.hydrateRange(...args);
    },
  };
});

// Mark the span of every serializeDocument call, so a node.eq spy can count
// only the comparisons the serializer itself makes (a PM transaction runs
// plenty of its own).
const serializeSpan = vi.hoisted(() => ({ inside: false }));
vi.mock("../../src/editor/pm/pm-serialize", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/editor/pm/pm-serialize")>();
  return {
    ...original,
    serializeDocument: (...args: Parameters<typeof original.serializeDocument>) => {
      serializeSpan.inside = true;
      try {
        return original.serializeDocument(...args);
      } finally {
        serializeSpan.inside = false;
      }
    },
  };
});

// #1172 Unit 4: count the mdast parses (the table reparse guard's among them)
// a keystroke costs.
const mdastSpy = vi.hoisted(() => ({ calls: 0, longest: 0 }));
vi.mock("../../src/editor/pm/pm-mdast", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/editor/pm/pm-mdast")>();
  return {
    ...original,
    parseBlockMdast: (...args: Parameters<typeof original.parseBlockMdast>) => {
      mdastSpy.calls += 1;
      mdastSpy.longest = Math.max(mdastSpy.longest, args[0].length);
      return original.parseBlockMdast(...args);
    },
  };
});

// Count PmEditor renders: it calls `useEditor` exactly once per render.
const renderSpy = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@tiptap/react", async (importOriginal) => {
  const original = await importOriginal<typeof import("@tiptap/react")>();
  return {
    ...original,
    useEditor: ((...args: Parameters<typeof original.useEditor>) => {
      renderSpy.calls += 1;
      return original.useEditor(...args);
    }) as typeof original.useEditor,
  };
});

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import { Editor } from "@tiptap/core";
import { Node as PMNodeClass } from "@tiptap/pm/model";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";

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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const SOURCE = "# Title\n\nFirst paragraph.\n\nSecond paragraph.\n\n- a\n- b\n";

/** Mount and let Tiptap's deferred `create` (onCreate) fire. */
async function mount(props: Parameters<typeof PmEditor>[0]) {
  const ref = createRef<PmEditorHandle>();
  const result = await act(async () => render(<PmEditor ref={ref} {...props} />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  return { ref, ...result };
}

describe("#498 PmEditor parses once", () => {
  it("mounting parses the source exactly once (no per-render parse, no onCreate re-parse)", async () => {
    parseSpy.calls = 0;
    const { ref } = await mount({ source: SOURCE });
    expect(ref.current?.editor).not.toBeNull();
    expect(parseSpy.calls).toBe(1);
    // …and that one parse is still a correct serializer baseline.
    expect(ref.current?.serialize()).toBe(SOURCE);
  });

  it("re-rendering with the same source does not parse again", async () => {
    const { ref, rerender } = await mount({ source: SOURCE, onEdited: () => {} });
    parseSpy.calls = 0;
    const rendersBefore = renderSpy.calls;
    // A fresh callback identity each time, so the memo lets these through and
    // PmEditor really does re-render.
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        rerender(<PmEditor ref={ref} source={SOURCE} onEdited={() => {}} />);
      });
    }
    expect(renderSpy.calls - rendersBefore).toBeGreaterThanOrEqual(5);
    expect(parseSpy.calls).toBe(0);
  });

  it("re-rendering does not push new options into the editor (stable editorProps/content)", async () => {
    const { ref, rerender } = await mount({ source: SOURCE, onEdited: () => {} });
    const setOptions = vi.spyOn(Editor.prototype, "setOptions");
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        rerender(<PmEditor ref={ref} source={SOURCE} onEdited={() => {}} />);
      });
    }
    expect(setOptions).not.toHaveBeenCalled();
  });

  it("is memoized: a parent re-render with identical props does not re-render it", async () => {
    const onEdited = (): void => {};
    const { ref, rerender } = await mount({ source: SOURCE, onEdited });
    const rendersBefore = renderSpy.calls;
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        rerender(<PmEditor ref={ref} source={SOURCE} onEdited={onEdited} />);
      });
    }
    expect(renderSpy.calls).toBe(rendersBefore);
  });

  it("the serializer baseline IS the editor's seeded doc, shared with document-view's parse helpers", async () => {
    // #498/#499: PmEditor re-bases its one bootstrap parse onto the doc the
    // editor was seeded with (instead of re-parsing against `editor.schema`)
    // and remembers it in md-to-pm's memo — so document-view.tsx's
    // `parseMarkdownToPm(pmSourceRef.current, editor.schema)` gets the very
    // same result, and its doc's children are the editor's own nodes.
    const { ref } = await mount({ source: SOURCE });
    const editor = ref.current!.editor!;
    parseSpy.calls = 0;
    const shared = parseMarkdownToPm(SOURCE, editor.schema);
    expect(shared.doc).toBe(editor.state.doc);
  });

  it("a keystroke in a large document costs a handful of deep node.eq calls (untouched blocks keep identity)", async () => {
    const big = Array.from({ length: 300 }, (_, i) => `Paragraph number ${i}.`).join("\n\n") + "\n";
    const { ref } = await mount({ source: big });
    const editor = ref.current!.editor!;
    let pos = 1;
    for (let i = 0; i < 150; i++) pos += editor.state.doc.child(i).nodeSize;
    pos += "Paragraph".length;

    const realEq = PMNodeClass.prototype.eq;
    let serializerEqCalls = 0;
    vi.spyOn(PMNodeClass.prototype, "eq").mockImplementation(function (this: PMNodeClass, other: PMNodeClass) {
      if (serializeSpan.inside) serializerEqCalls += 1;
      return realEq.call(this, other);
    });
    await act(async () => {
      editor.commands.insertContentAt(pos, "X");
    });
    // #1461 U5.4: the keystroke serializes nothing; the caller's serialize()
    // does, inside the spy window.
    const markdown = ref.current!.serialize();

    expect(markdown).toBe(big.replace("Paragraph number 150.", "ParagraphX number 150."));
    expect(serializerEqCalls).toBeGreaterThan(0);
    // Pre-#498/#499 the baseline was a second parse, so no child was
    // identical and every one of the 300 pairs went through a deep `.eq`.
    expect(serializerEqCalls).toBeLessThan(20);
  });

  it("#1172 Unit 4: a 500-row × 6-column table parses once per mount, and a keystroke in one cell guards only its row", async () => {
    const header = "| A | B | C | D | E | F |\n| --- | --- | --- | --- | --- | --- |";
    const rows = Array.from({ length: 500 }, (_, r) => `| r${r} | b${r} | c${r} | d${r} | e${r} | f${r} |`);
    const big = `Intro paragraph.\n\n${header}\n${rows.join("\n")}\n\nOutro paragraph.\n`;
    parseSpy.calls = 0;
    parseSpy.hydrated = [];
    const { ref } = await mount({ source: big });
    expect(parseSpy.calls).toBe(1);
    const editor = ref.current!.editor!;
    expect(editor.state.doc.child(1).type.name).toBe("table");
    // The table is past the progressive parse's eager budget, so it was
    // hydrated after first paint: once, never re-projected.
    expect(parseSpy.hydrated.length).toBeGreaterThan(0);
    expect(new Set(parseSpy.hydrated).size).toBe(parseSpy.hydrated.length);

    // Inside row 250's first cell, just after "r".
    let pos = 1 + editor.state.doc.child(0).nodeSize;
    const table = editor.state.doc.child(1);
    for (let r = 0; r < 251; r++) pos += table.child(r).nodeSize;
    pos += 1 + 1 + 1;

    const realEq = PMNodeClass.prototype.eq;
    let serializerEqCalls = 0;
    vi.spyOn(PMNodeClass.prototype, "eq").mockImplementation(function (this: PMNodeClass, other: PMNodeClass) {
      if (serializeSpan.inside) serializerEqCalls += 1;
      return realEq.call(this, other);
    });
    mdastSpy.calls = 0;
    mdastSpy.longest = 0;
    await act(async () => {
      editor.commands.insertContentAt(pos, "X");
    });
    const markdown = ref.current!.serialize();

    expect(markdown).toBe(big.replace("| r250 |", "| rX250 |"));
    expect(serializerEqCalls).toBeLessThan(20);
    // The reparse guard reparsed the header, the delimiter row and that one
    // row, nothing else.
    expect(mdastSpy.calls).toBe(1);
    expect(mdastSpy.longest).toBeLessThan(200);
  });
});
