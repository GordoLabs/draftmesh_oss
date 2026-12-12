// @vitest-environment jsdom
//
// #1460 U4: the View-mode read pieces through the REAL <PmEditor> — the block
// 💬 / heading 🔗 (pm-block-affordances.ts), the margin geometry
// (margin-geometry.ts) and View's plain-text copy (pm-clipboard-text.ts).
//
// All three lean on one property of the mounted editor: `getParse()`'s
// top-level children ARE the editor doc's own nodes (pm-editor.tsx re-bases
// its baseline onto the seeded doc, hydration keeps the two in lock-step, a
// re-projection replaces both). Hand-built editors in the unit tests make that
// identity themselves; this file checks the component keeps it — after mount,
// across mode switches, and after a source change — because when it breaks
// nothing errors: the buttons simply never appear and badges fall back a block.

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { TextSelection } from "@tiptap/pm/state";
import type { Slice } from "@tiptap/pm/model";
import { parseMarkers, serializeMarker } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";

import { PmEditor, type PmEditorHandle, type PmEditorProps } from "../../src/editor/pm/pm-editor";
import type { PmMode } from "../../src/editor/pm/pm-mode";
import { pmMarginGeometry } from "../../src/editor/margin-geometry";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const R1 = "- **R1.** Sign-in works offline.";
const R2 = "- **R2.** A reviewer can comment on any block.";
const R3 = "- **R3.** Invitations expire after seven days.";

function envelope(anchor: string, id: string): string {
  const ser = serializeMarker({
    type: "comment",
    id,
    author: "Dana",
    status: "open",
    replies: [],
    anchor,
    payload: { text: "A note." },
    spliceByteOffset: 0,
    timestamp: "2026-09-24T00:00:00.000Z",
  } as Annotation);
  if (!ser.ok) throw new Error("serializeMarker failed");
  return ser.marker;
}

const SOURCE = `# Requirements\n\nPress <kbd>Ctrl</kbd> to save.\n\n${R1}\n${R2}\n${R3}\n${envelope(R3, "c-r3")}\n\nOut of scope: billing.\n`;

type Props = Omit<PmEditorProps, "mode" | "source"> & { mode: PmMode; source: string };

async function mount(initial: Props) {
  const ref = createRef<PmEditorHandle>();
  let current = initial;
  const view = (p: Props) => <PmEditor ref={ref} {...p} />;
  const result = await act(async () => render(view(current)));
  const update = async (next: Partial<Props>) => {
    current = { ...current, ...next };
    await act(async () => result.rerender(view(current)));
  };
  const handle = () => {
    if (ref.current?.editor == null) throw new Error("editor did not mount");
    return { editor: ref.current.editor, getParse: ref.current.getParse };
  };
  // #1461 U5.5: `source` is mount-only; a content change is an adopt.
  const adopt = async (content: string) => {
    await act(async () => ref.current!.adopt(content));
  };
  return { handle, update, adopt };
}

/** Every block of the baseline is the editor doc's own node. */
function expectAligned(h: ReturnType<Awaited<ReturnType<typeof mount>>["handle"]>): void {
  const parse = h.getParse();
  const doc = h.editor.state.doc;
  expect(parse.blocks.length).toBe(parse.doc.childCount);
  expect(doc.childCount).toBeGreaterThanOrEqual(parse.blocks.length);
  for (let i = 0; i < parse.blocks.length; i++) expect(doc.child(i)).toBe(parse.doc.child(i));
}

function li(root: HTMLElement, label: string): HTMLElement {
  const found = Array.from(root.querySelectorAll("li")).find((el) => el.textContent?.includes(label));
  if (found === undefined) throw new Error(`no li ${label}`);
  return found;
}

function copyAll(h: ReturnType<Awaited<ReturnType<typeof mount>>["handle"]>): string {
  const { editor } = h;
  const doc = editor.state.doc;
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(doc, 1, doc.content.size - 1)));
  const slice = editor.state.selection.content();
  const text = editor.view.someProp("clipboardTextSerializer", (f: (s: Slice, v: typeof editor.view) => string) =>
    f(slice, editor.view)
  );
  return text ?? "";
}

describe("the real PmEditor keeps its baseline node-identical with the doc", () => {
  it("after mount, across mode switches, and after an adopt", async () => {
    const m = await mount({ mode: "view", source: SOURCE });
    expectAligned(m.handle());
    await m.update({ mode: "edit" });
    expectAligned(m.handle());
    await m.update({ mode: "view" });
    expectAligned(m.handle());
    await m.adopt(SOURCE.replace("Out of scope", "Not in scope"));
    expectAligned(m.handle());
  });
});

describe("View's read pieces through the real PmEditor", () => {
  it("hovering R2 and clicking 💬 reports R2's own source range", async () => {
    const onBlockComment = vi.fn();
    const m = await mount({ mode: "view", source: SOURCE, onBlockComment });
    const root = m.handle().editor.view.dom;
    fireEvent.mouseOver(li(root, "R2.").querySelector("p") ?? li(root, "R2."));
    const btn = document.querySelector<HTMLButtonElement>("[data-dm-block-comment-btn]");
    expect(btn).not.toBeNull();
    fireEvent.click(btn!);
    const from = SOURCE.indexOf(R2);
    expect(onBlockComment.mock.calls[0]!.slice(0, 2)).toEqual([from, from + R2.length]);
  });

  it("the heading 🔗 reports the heading's start, and neither is offered in Edit", async () => {
    const onHeadingLink = vi.fn();
    const m = await mount({ mode: "view", source: SOURCE, onHeadingLink, onBlockComment: vi.fn() });
    const h1 = () => m.handle().editor.view.dom.querySelector("h1")!;
    fireEvent.mouseOver(h1());
    fireEvent.click(document.querySelector<HTMLButtonElement>("[data-dm-heading-link-btn]")!);
    expect(onHeadingLink).toHaveBeenCalledWith(0);
    await m.update({ mode: "edit" });
    expect(document.querySelector("[data-dm-heading-link-btn]")).toBeNull();
    fireEvent.mouseOver(h1());
    expect(document.querySelector("[data-dm-heading-link-btn]")).toBeNull();
    expect(document.querySelector("[data-dm-block-comment-btn]")).toBeNull();
  });

  it("the margin geometry places a comment on R3 at R3's row", async () => {
    const m = await mount({ mode: "view", source: SOURCE });
    const { editor, getParse } = m.handle();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const text = this.textContent ?? "";
      const top = this.tagName === "LI" ? (text.includes("R3.") ? 140 : text.includes("R2.") ? 120 : 100) : 999;
      return { top, bottom: top + 16, left: 0, right: 0, x: 0, y: top, width: 0, height: 16, toJSON: () => ({}) } as DOMRect;
    });
    const [marker] = parseMarkers(SOURCE).annotations;
    expect(marker).toBeDefined();
    const geometry = pmMarginGeometry(editor, getParse);
    expect(geometry.topFor(marker!, 0)).toBe(140);
  });

  it("copies the visible text in View and the editing text in Edit", async () => {
    const m = await mount({ mode: "view", source: SOURCE });
    const viewText = copyAll(m.handle());
    expect(viewText).toContain("Press Ctrl to save.");
    expect(viewText).not.toMatch(/<kbd>|💬|@draftmesh/);
    await m.update({ mode: "edit" });
    expect(copyAll(m.handle())).toContain("<kbd>Ctrl</kbd>");
  });
});
