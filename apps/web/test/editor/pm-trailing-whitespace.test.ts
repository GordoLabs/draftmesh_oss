// @vitest-environment jsdom

import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { TextSelection } from "@tiptap/pm/state";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { pmExtensions } from "../../src/editor/pm/pm-schema";

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

/** A real keystroke through Tiptap's keymap (see pm-soft-wrap-edit.test.ts's `key`). */
function press(editor: Editor, key: "Enter" | "Backspace" | "Delete"): boolean {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  return editor.view.someProp("handleKeyDown", (handler) => handler(editor.view, event)) === true;
}

function backspace(editor: Editor): boolean {
  return press(editor, "Backspace");
}

function editorFor(source: string): Editor {
  const bootstrap = new Editor({ extensions: pmExtensions(), content: "" });
  const parse = parseMarkdownToPm(source, bootstrap.schema);
  bootstrap.commands.setContent(parse.doc.toJSON());
  editors.push(bootstrap);
  return bootstrap;
}

describe("#655 trailing-whitespace ownership", () => {
  it("an interior split keeps the source suffix only on the fragment containing the original end", () => {
    const editor = editorFor("alpha omega ");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 6)));
    editor.commands.splitBlock();

    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).textContent).toBe("alpha");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe("");
    expect(editor.state.doc.child(1).textContent).toBe(" omega");
    expect(editor.state.doc.child(1).attrs["mdTrailingWhitespace"]).toBe(" ");
    expect(serializeBlockNode(editor.state.doc.child(0))).toBe("alpha");
    expect(serializeBlockNode(editor.state.doc.child(1))).toBe(" omega ");
  });

  it("an authoritative whole-document replacement keeps each new paragraph's legitimate suffix", () => {
    const editor = editorFor("one \n\ntwo ");
    const replacement = parseMarkdownToPm("ONE \n\ntwo ", editor.schema);

    editor.view.dispatch(
      editor.state.tr.replaceWith(0, editor.state.doc.content.size, replacement.doc.content)
    );

    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).textContent).toBe("ONE");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe(" ");
    expect(editor.state.doc.child(1).attrs["mdTrailingWhitespace"]).toBe(" ");
    expect(serializeBlockNode(editor.state.doc.child(0))).toBe("ONE ");
    expect(serializeBlockNode(editor.state.doc.child(1))).toBe("two ");
  });

  it("a whole-document replacement composed with a split never clears an independent replacement suffix", () => {
    const editor = editorFor("one \n\ntwo tail ");
    const replacement = parseMarkdownToPm("ONE \n\ntwo tail ", editor.schema);
    const transaction = editor.state.tr.replaceWith(
      0,
      editor.state.doc.content.size,
      replacement.doc.content
    );
    const secondParagraphStart = transaction.doc.child(0).nodeSize;
    transaction.split(secondParagraphStart + 1 + "two".length);

    editor.view.dispatch(transaction);

    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(0).textContent).toBe("ONE");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe(" ");
    expect(serializeBlockNode(editor.state.doc.child(0))).toBe("ONE ");
  });

  it("wrapping the paragraph in a blockquote preserves the suffix inside the nested paragraph", () => {
    const editor = editorFor("quoted text ");
    editor.commands.toggleBlockquote();

    const quote = editor.state.doc.child(0);
    expect(quote.type.name).toBe("blockquote");
    expect(quote.child(0).attrs["mdTrailingWhitespace"]).toBe(" ");
    expect(serializeBlockNode(quote)).toBe("> quoted text ");
  });

  it("wrapping the paragraph in a bullet list preserves the suffix inside the list item", () => {
    const editor = editorFor("listed text ");
    editor.commands.toggleBulletList();

    const list = editor.state.doc.child(0);
    expect(list.type.name).toBe("bulletList");
    expect(list.child(0).child(0).attrs["mdTrailingWhitespace"]).toBe(" ");
    expect(serializeBlockNode(list)).toBe("- listed text ");
  });

  // Issue #1180: the join mirror of the split rule.
  it("a split then rejoin of a paragraph with source trailing whitespace keeps the suffix", () => {
    const editor = editorFor("ab   \n\nc\n");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe("   ");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 3)));
    editor.commands.splitBlock();
    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe("");
    expect(editor.state.doc.child(1).attrs["mdTrailingWhitespace"]).toBe("   ");

    expect(backspace(editor)).toBe(true);

    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).textContent).toBe("ab");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe("   ");
    expect(serializeBlockNode(editor.state.doc.child(0))).toBe("ab   ");
  });

  it("joining 'foo' with 'bar ' keeps the right paragraph's suffix", () => {
    const editor = editorFor("foo\n\nbar \n");
    expect(editor.state.doc.child(1).attrs["mdTrailingWhitespace"]).toBe(" ");
    const barStart = editor.state.doc.child(0).nodeSize + 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, barStart)));

    expect(backspace(editor)).toBe(true);

    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.child(0).textContent).toBe("foobar");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe(" ");
    expect(serializeBlockNode(editor.state.doc.child(0))).toBe("foobar ");
  });

  it("joining 'foo ' with 'bar' drops the left suffix that is no longer at the paragraph end", () => {
    const editor = editorFor("foo \n\nbar\n");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe(" ");
    const barStart = editor.state.doc.child(0).nodeSize + 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, barStart)));

    expect(backspace(editor)).toBe(true);

    expect(editor.state.doc.child(0).textContent).toBe("foobar");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe("");
    expect(serializeBlockNode(editor.state.doc.child(0))).toBe("foobar");
  });

  // Review R1-1: joining a paragraph with an EMPTY paragraph that owns no
  // suffix leaves the joined paragraph's end where the left one ended, so the
  // left suffix must survive. Enter at the start of the next paragraph, Up,
  // then Backspace (or Delete at the end of `foo`) is a net-zero edit.
  function enterAtNextStartThenUp(editor: Editor): void {
    const barStart = editor.state.doc.child(0).nodeSize + 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, barStart)));
    expect(press(editor, "Enter")).toBe(true);
    expect(editor.state.doc.childCount).toBe(3);
    expect(editor.state.doc.child(1).textContent).toBe("");
    expect(editor.state.doc.child(1).attrs["mdTrailingWhitespace"]).toBe("");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe("   ");
  }

  it("Enter at the start of the next paragraph, Up, Backspace keeps the left paragraph's suffix", () => {
    const editor = editorFor("foo   \n\nbar\n");
    enterAtNextStartThenUp(editor);
    const emptyStart = editor.state.doc.child(0).nodeSize + 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, emptyStart)));

    expect(press(editor, "Backspace")).toBe(true);

    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).textContent).toBe("foo");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe("   ");
    expect(serializeBlockNode(editor.state.doc.child(0))).toBe("foo   ");
    expect(editor.state.doc.child(1).textContent).toBe("bar");
  });

  it("Enter at the start of the next paragraph, then Delete at the end of 'foo', keeps the left suffix", () => {
    const editor = editorFor("foo   \n\nbar\n");
    enterAtNextStartThenUp(editor);
    const fooEnd = 1 + "foo".length;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, fooEnd)));

    expect(press(editor, "Delete")).toBe(true);

    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).textContent).toBe("foo");
    expect(editor.state.doc.child(0).attrs["mdTrailingWhitespace"]).toBe("   ");
    expect(serializeBlockNode(editor.state.doc.child(0))).toBe("foo   ");
    expect(editor.state.doc.child(1).textContent).toBe("bar");
  });
});
