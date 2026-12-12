// @vitest-environment jsdom
// #1451 U1b (spec specs/one-model-editor-design.md D11): progressive
// projection. A large document opens with its first blocks projected and the
// rest as `pendingBlock` atoms, hydrated in idle slices, or all at once before
// an editing input or a `parseMarkdownToPm` of the same source. These tests
// prove it lossless at every partial state and convergent on the full parse.
import { createRef } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { Editor } from "@tiptap/core";
import { undoDepth } from "@tiptap/pm/history";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  hydrateRange,
  parseMarkdownToPm,
  parseMarkdownToPmProgressive,
  type ParseResult,
} from "../../src/editor/pm/md-to-pm";
import { buildPmSchema, pmExtensions } from "../../src/editor/pm/pm-schema";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import {
  hasPendingBlocks,
  hydrateParse,
  hydrationInputGuardPlugin,
  PM_HYDRATE_META,
  startProgressiveHydration,
  type Hydration,
  type HydrationScheduler,
} from "../../src/editor/pm/pm-hydrate";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { Extension } from "@tiptap/core";

// ProseMirror's mousedown handler asks for the element under the pointer.
if (!document.elementFromPoint) document.elementFromPoint = () => null;

const GOLDEN_DIR = path.join(__dirname, "golden-corpus");
const goldens = readdirSync(GOLDEN_DIR)
  .filter((f) => f.endsWith(".md"))
  .map((f) => ({ name: f, source: readFileSync(path.join(GOLDEN_DIR, f), "utf8") }));

const MIXED = [
  "# Title",
  "",
  "Intro with **bold** and a [link](https://example.com).",
  "",
  "- one",
  "- two",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | 2 |",
  "",
  "```js",
  "const x = 1;",
  "```",
  "",
  "Comment <!-- @draftmesh{\"id\":\"m1\",\"type\":\"comment\",\"author\":\"a\",\"body\":\"hi\"} --> here.",
  "",
  "> quoted",
  "",
  "---",
  "",
  "Last paragraph.",
  "",
].join("\n");

function json(value: unknown): string {
  return JSON.stringify(value);
}

/** A manual idle scheduler: `run()` fires the queued callback (one slice). */
function manualScheduler(): HydrationScheduler & { run(): boolean; queued(): number } {
  const queue: Array<(d: { timeRemaining(): number }) => void> = [];
  return {
    request(cb) {
      queue.push(cb);
      return queue.length;
    },
    cancel() {
      queue.length = 0;
    },
    run() {
      const cb = queue.shift();
      if (cb === undefined) return false;
      cb({ timeRemaining: () => 8 });
      return true;
    },
    queued: () => queue.length,
  };
}

function mountEditor(parse: ParseResult, opts: { editable?: boolean; hydration?: () => Hydration | null } = {}): Editor {
  const extensions = [
    ...pmExtensions(),
    ...(opts.hydration
      ? [Extension.create({ name: "hydrationGuard", addProseMirrorPlugins: () => [hydrationInputGuardPlugin(opts.hydration!)] })]
      : []),
  ];
  return new Editor({ element: document.createElement("div"), extensions, content: parse.doc.toJSON(), editable: opts.editable ?? true });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("parseMarkdownToPmProgressive", () => {
  it("returns the full parse itself for a source within the budget", () => {
    const schema = buildPmSchema();
    const progressive = parseMarkdownToPmProgressive(MIXED, schema);
    expect(hasPendingBlocks(progressive)).toBe(false);
    expect(progressive).toBe(parseMarkdownToPm(MIXED, schema));
  });

  it("projects the first block eagerly and leaves the rest pending, serializing to the source", () => {
    const schema = buildPmSchema();
    const progressive = parseMarkdownToPmProgressive(MIXED, schema, { eagerChars: 0 });
    const full = parseMarkdownToPm(MIXED, buildPmSchema());
    expect(progressive.blocks).toHaveLength(full.blocks.length);
    expect(progressive.blocks[0]!.pending).toBeUndefined();
    expect(progressive.blocks.slice(1).every((b) => b.pending === true)).toBe(true);
    progressive.doc.forEach((child, _o, i) => {
      if (i > 0) {
        expect(child.type.name).toBe("pendingBlock");
        expect(serializeBlockNode(child)).toBe(MIXED.slice(full.blocks[i]!.from, full.blocks[i]!.to));
      }
    });
    expect(serializeDocument(progressive, progressive.doc)).toBe(MIXED);
  });

  it("never puts a partial parse in the memo", () => {
    const schema = buildPmSchema();
    const progressive = parseMarkdownToPmProgressive(MIXED, schema, { eagerChars: 0 });
    expect(hasPendingBlocks(progressive)).toBe(true);
    expect(hasPendingBlocks(parseMarkdownToPm(MIXED, schema))).toBe(false);
  });

  it("a pending block's plain text is what is on screen: marker envelopes are not copied", () => {
    const progressive = parseMarkdownToPmProgressive(MIXED, buildPmSchema(), { eagerChars: 0 });
    let raw = "";
    progressive.doc.forEach((c) => {
      if (c.type.name === "pendingBlock" && String(c.attrs.rawText).includes("@draftmesh")) raw = String(c.attrs.rawText);
    });
    expect(raw).toContain("@draftmesh");
    const editor = mountEditor(progressive);
    const text = editor.getText();
    expect(text).not.toContain("@draftmesh");
    expect(text).toContain("Comment");
    editor.destroy();
  });

  it("hydrateRange gives exactly the full parse's node and range", () => {
    const schema = buildPmSchema();
    const progressive = parseMarkdownToPmProgressive(MIXED, schema, { eagerChars: 0 });
    const full = parseMarkdownToPm(MIXED, schema);
    for (let i = 1; i < progressive.blocks.length; i++) {
      const { node, range } = hydrateRange(schema, MIXED, progressive.blocks[i]!);
      expect(node.eq(full.doc.child(i))).toBe(true);
      expect(range).toEqual(full.blocks[i]);
    }
  });
});

describe("hydrateParse over the golden corpus", () => {
  it.each(goldens)("$name: lossless at every partial state, converges on the full parse", ({ source }) => {
    const schema = buildPmSchema();
    const progressive = parseMarkdownToPmProgressive(source, schema, { eagerChars: 0 });
    const full = parseMarkdownToPm(source, buildPmSchema());
    const pending = progressive.blocks.flatMap((b, i) => (b.pending === true ? [i] : []));
    // Reverse order: every intermediate state has hydrated blocks after pending ones.
    let parse = progressive;
    expect(serializeDocument(parse, parse.doc)).toBe(source);
    for (const i of [...pending].reverse()) {
      parse = hydrateParse(schema, parse, [i]).next;
      expect(serializeDocument(parse, parse.doc)).toBe(source);
    }
    expect(hasPendingBlocks(parse)).toBe(false);
    expect(json(parse.doc.toJSON())).toBe(json(full.doc.toJSON()));
    expect(parse.blocks).toEqual(full.blocks);
  });

  it("stops after the block where `stop` first says so", () => {
    const schema = buildPmSchema();
    const progressive = parseMarkdownToPmProgressive(MIXED, schema, { eagerChars: 0 });
    let calls = 0;
    const { next, replaced } = hydrateParse(schema, progressive, [1, 2, 3, 4], () => ++calls >= 2);
    expect(replaced.size).toBe(2);
    expect(next.blocks.filter((b) => b.pending === true)).toHaveLength(progressive.blocks.length - 3);
  });
});

describe("startProgressiveHydration (live editor)", () => {
  function setup(source = MIXED, editable = true) {
    const schema0 = buildPmSchema();
    const seed = parseMarkdownToPmProgressive(source, schema0, { eagerChars: 0 });
    let hydration: Hydration | null = null;
    const editor = mountEditor(seed, { editable, hydration: () => hydration });
    let parse: ParseResult = Object.freeze({ ...seed, doc: editor.state.doc });
    const scheduler = manualScheduler();
    let clock = 0;
    const onComplete = vi.fn();
    hydration = startProgressiveHydration({
      view: editor.view,
      getParse: () => parse,
      setParse: (p) => {
        parse = p;
      },
      scheduler,
      now: () => (clock += 5), // two blocks per 8 ms slice
      onComplete,
    });
    return { editor, scheduler, onComplete, getParse: () => parse, hydration: hydration as Hydration };
  }

  it("hydrates in slices, lossless and identity-aligned at every step, out of history, then remembers the full parse", () => {
    const { editor, scheduler, onComplete, getParse } = setup();
    const metas: boolean[] = [];
    editor.on("transaction", ({ transaction }) => metas.push(transaction.getMeta(PM_HYDRATE_META) === true));
    let slices = 0;
    while (scheduler.run()) {
      slices++;
      const parse = getParse();
      expect(serializeDocument(parse, editor.state.doc)).toBe(MIXED);
      expect(parse.doc).toBe(editor.state.doc);
    }
    expect(slices).toBeGreaterThan(1);
    expect(metas.length).toBe(slices);
    expect(metas.every(Boolean)).toBe(true);
    expect(undoDepth(editor.state)).toBe(0);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(editor.view.dom.querySelector("[data-pending-block]")).toBeNull();
    const final = getParse();
    expect(hasPendingBlocks(final)).toBe(false);
    expect(parseMarkdownToPm(MIXED, editor.schema)).toBe(final);
    // The full parse's blocks, plus StarterKit's trailing-node paragraph that
    // a final atom (the pending block, like an island) brought in at mount.
    const full = parseMarkdownToPm(MIXED, buildPmSchema()).doc.toJSON() as { content: unknown[] };
    const live = editor.state.doc.toJSON() as { content: unknown[] };
    expect(json(live.content.slice(0, full.content.length))).toBe(json(full.content));
    expect(live.content.length - full.content.length).toBeLessThanOrEqual(1);
    editor.destroy();
  });

  it("a parseMarkdownToPm of the same source hydrates everything first and returns the editor's own doc", () => {
    const { editor, scheduler, getParse } = setup();
    scheduler.run();
    expect(hasPendingBlocks(getParse())).toBe(true);
    const parse = parseMarkdownToPm(MIXED, editor.schema);
    expect(hasPendingBlocks(parse)).toBe(false);
    expect(parse.doc).toBe(editor.state.doc);
    expect(serializeDocument(parse, editor.state.doc)).toBe(MIXED);
    expect(scheduler.run()).toBe(false);
    editor.destroy();
  });

  it("an editing keystroke in an editable view hydrates everything before the input lands", () => {
    const { editor, getParse } = setup();
    editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(hasPendingBlocks(getParse())).toBe(false);
    expect(editor.view.dom.querySelector("[data-pending-block]")).toBeNull();
    editor.destroy();
  });

  it("any mousedown or touchstart in an editable view hydrates (a selection made there is what the toolbar acts on)", () => {
    for (const type of ["mousedown", "touchstart"]) {
      const { editor, getParse } = setup();
      editor.view.dom.firstElementChild!.dispatchEvent(new Event(type, { bubbles: true }));
      expect(hasPendingBlocks(getParse()), type).toBe(false);
      editor.destroy();
    }
  });

  // #1460 U4 (spec D11): a read-only view hydrates per block — the block a
  // press lands in, the blocks a copy or a drag out spans
  // (pm-hydrate-per-block.test.tsx has the cases). A press on no block, and a
  // copy or a drag whose selection sits in the projected first block, project
  // nothing.
  it("a mousedown, copy or drag out in a read-only view hydrates only what it touches", () => {
    const readOnly = setup(MIXED, false);
    const pendingBefore = readOnly.getParse().blocks.filter((b) => b.pending === true).length;
    readOnly.editor.view.dom.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(hasPendingBlocks(readOnly.getParse())).toBe(true);
    readOnly.editor.view.dom.dispatchEvent(new Event("copy", { bubbles: true }));
    readOnly.editor.view.dom.dispatchEvent(new Event("dragstart", { bubbles: true }));
    expect(readOnly.getParse().blocks.filter((b) => b.pending === true).length).toBe(pendingBefore);
    // A press on a pending block projects that block alone.
    const second = readOnly.editor.view.dom.children[1]!;
    second.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(readOnly.getParse().blocks.filter((b) => b.pending === true).length).toBe(pendingBefore - 1);
    expect(serializeDocument(readOnly.getParse(), readOnly.editor.state.doc)).toBe(MIXED);
    readOnly.editor.destroy();
  });

  it("a pending atom nested by a command the guard never saw is still replaced, and the doc serializes", () => {
    const { editor, scheduler, getParse } = setup();
    // Wrap the last top-level pending atom in a bullet list item, the way a
    // toolbar list command over an unhydrated selection would.
    const doc = editor.state.doc;
    let pos = -1;
    doc.forEach((child, offset) => {
      if (child.type.name === "pendingBlock") pos = offset;
    });
    const atom = doc.nodeAt(pos)!;
    const { schema } = editor;
    const item = schema.nodes.listItem!.create(null, [schema.nodes.paragraph!.create(), atom]);
    editor.view.dispatch(editor.state.tr.replaceWith(pos, pos + atom.nodeSize, schema.nodes.bulletList!.create(null, item)));
    while (scheduler.run());
    let left = 0;
    editor.state.doc.descendants((n) => {
      if (n.type.name === "pendingBlock") left++;
    });
    expect(left).toBe(0);
    expect(() => serializeDocument(getParse(), editor.state.doc)).not.toThrow();
    editor.destroy();
  });

  it("a modifier key alone, or any key in a read-only view, does not", () => {
    const editable = setup();
    editable.editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
    expect(hasPendingBlocks(editable.getParse())).toBe(true);
    editable.editor.destroy();
    const readOnly = setup(MIXED, false);
    readOnly.editor.view.dom.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(hasPendingBlocks(readOnly.getParse())).toBe(true);
    readOnly.editor.destroy();
  });

  it("an edit after hydration serializes the edit and keeps every other byte", () => {
    const { editor, getParse, hydration } = setup();
    hydration.hydrateAll();
    const last = editor.state.doc.lastChild!;
    const end = editor.state.doc.content.size - 1; // inside the last paragraph, before its close
    expect(last.type.name).toBe("paragraph");
    editor.view.dispatch(editor.state.tr.insertText("!", end));
    expect(serializeDocument(getParse(), editor.state.doc)).toBe(MIXED.replace("Last paragraph.", "Last paragraph.!"));
    editor.destroy();
  });

  it("a slice that arrives while the user is scrolling does no work and waits for the next", () => {
    const { editor, scheduler, getParse } = setup();
    const before = getParse();
    document.dispatchEvent(new Event("scroll"));
    expect(scheduler.run()).toBe(true);
    expect(getParse()).toBe(before);
    expect(scheduler.queued()).toBe(1);
    editor.destroy();
  });

  it("cancel stops the slices and withdraws the parseMarkdownToPm hook", () => {
    const { editor, scheduler, getParse, hydration } = setup();
    hydration.cancel();
    expect(scheduler.run()).toBe(false);
    const parse = parseMarkdownToPm(MIXED, editor.schema);
    expect(parse.doc).not.toBe(editor.state.doc);
    expect(hasPendingBlocks(getParse())).toBe(true);
    // Still lossless: the editor keeps its pending atoms, which serialize as their slices.
    expect(serializeDocument(getParse(), editor.state.doc)).toBe(MIXED);
    editor.destroy();
  });

  it("does nothing when the parse has no pending block", () => {
    const schema = buildPmSchema();
    const parse = parseMarkdownToPm(MIXED, schema);
    const editor = mountEditor(parse);
    const scheduler = manualScheduler();
    const hydration = startProgressiveHydration({
      view: editor.view,
      getParse: () => parse,
      setParse: () => {
        throw new Error("no hydration expected");
      },
      scheduler,
    });
    expect(hydration.done).toBe(true);
    expect(scheduler.queued()).toBe(0);
    editor.destroy();
  });
});

describe("PmEditor opens a large document progressively", () => {
  // Over the 16 KB eager budget: ~40 KB of paragraphs and lists.
  const LARGE = Array.from({ length: 400 }, (_, i) =>
    i % 5 === 0 ? `- item ${i} with *emphasis*\n- second ${i}` : `Paragraph ${i} with **bold** text and a [link](https://x.test/${i}).`
  ).join("\n\n") + "\n";

  it("paints with pending blocks, hydrates them without emitting a change, and serializes losslessly throughout", async () => {
    const ref = createRef<PmEditorHandle>();
    const onEdited = vi.fn();
    const { container } = render(<PmEditor ref={ref} source={LARGE} onEdited={onEdited} />);
    await waitFor(() => expect(container.querySelector(".ProseMirror")).not.toBeNull());
    expect(container.querySelectorAll("[data-pending-block]").length).toBeGreaterThan(0);
    expect(ref.current!.serialize()).toBe(LARGE);
    await waitFor(() => expect(container.querySelector("[data-pending-block]")).toBeNull(), { timeout: 10_000 });
    expect(ref.current!.serialize()).toBe(LARGE);
    expect(onEdited).not.toHaveBeenCalled();
  });

  it("a re-projection to a new source cancels hydration and projects the whole new source", async () => {
    const ref = createRef<PmEditorHandle>();
    const { container } = render(<PmEditor ref={ref} source={LARGE} />);
    await waitFor(() => expect(container.querySelector(".ProseMirror")).not.toBeNull());
    const next = `${LARGE}\nAppended paragraph.\n`;
    await act(async () => {
      ref.current!.adopt(next);
    });
    expect(container.querySelector("[data-pending-block]")).toBeNull();
    expect(ref.current!.serialize()).toBe(next);
  });
});
