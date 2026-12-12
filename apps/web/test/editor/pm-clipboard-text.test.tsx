// @vitest-environment jsdom
//
// #1460 U4 (spec §7 item 12, the copy-selection e2e): a plain-text copy out of
// View is the text the reader selected as the page shows it — no marker-chip
// glyphs, no inline HTML, blocks joined as laid out — while Edit keeps
// Tiptap's own serializer (whose inline-HTML tag round-trips through a paste).

import { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import type { Slice } from "@tiptap/pm/model";
import { afterEach, describe, expect, it } from "vitest";
import { serializeMarker } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";

import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { pmExtensions } from "../../src/editor/pm/pm-schema";
import { ClipboardTextExtension, pmVisibleText } from "../../src/editor/pm/pm-clipboard-text";
import type { PmMode } from "../../src/editor/pm/pm-mode";

if (!document.elementFromPoint) document.elementFromPoint = () => null;

let editor: Editor | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

function envelope(anchor: string): string {
  const ser = serializeMarker({
    type: "comment",
    id: "c-1",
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

function mount(source: string, getMode: () => PmMode): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({
    element,
    content: "",
    editable: false,
    extensions: [...pmExtensions(), ClipboardTextExtension.configure({ getMode })],
  });
  const parsed = parseMarkdownToPm(source, e.schema);
  e.view.dispatch(e.state.tr.replaceWith(0, e.state.doc.content.size, parsed.doc.content));
  editor = e;
  return e;
}

/** Select the whole document and run the view's clipboard text serializer over it, as a copy does. */
function copyAll(e: Editor): string {
  const { doc } = e.state;
  e.view.dispatch(e.state.tr.setSelection(TextSelection.create(doc, 1, doc.content.size - 1)));
  const slice = e.state.selection.content();
  const text = e.view.someProp("clipboardTextSerializer", (f: (s: Slice, v: typeof e.view) => string) => f(slice, e.view));
  return text ?? slice.content.textBetween(0, slice.content.size, "\n\n");
}

const SOURCE = [
  "# Title",
  "",
  `Press <kbd>Ctrl</kbd> to save${envelope("to save")} now.`,
  "",
  "- one",
  "- two",
  "",
  "| a | b |",
  "| - | - |",
  "| 1 | 2 |",
  "",
  "Last paragraph.",
  "",
].join("\n");

describe("View's plain-text copy", () => {
  it("is the visible text: no chip glyph, no inline HTML, blocks as laid out", () => {
    const e = mount(SOURCE, () => "view");
    const text = copyAll(e);
    expect(text).not.toMatch(/💬|<kbd>|<\/kbd>|@draftmesh/);
    expect(text).toBe(["Title", "Press Ctrl to save now.", "one\ntwo", "a\tb\n1\t2", "Last paragraph."].join("\n\n"));
  });

  it("a selection inside one paragraph is exactly the selected words", () => {
    const e = mount("The quick brown fox.\n", () => "view");
    const from = 1 + "The ".length;
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, from, from + "quick brown".length)));
    const slice = e.state.selection.content();
    expect(pmVisibleText(slice.content, { dropHtmlInline: true })).toBe("quick brown");
  });

  it("Edit keeps the editing serializer: the inline-HTML tag is copied as written", () => {
    const e = mount(SOURCE, () => "edit");
    const text = copyAll(e);
    expect(text).toContain("<kbd>Ctrl</kbd>");
    expect(text).not.toContain("💬");
  });
});
