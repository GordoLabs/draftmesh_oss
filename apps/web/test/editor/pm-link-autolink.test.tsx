// @vitest-environment jsdom

import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it } from "vitest";
import { TextSelection } from "@tiptap/pm/state";
import { pmExtensions, shouldAutoLinkExplicitUrl } from "../../src/editor/pm/pm-schema";
import { serializeBlockNode } from "../../src/editor/pm/pm-block-serialize";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import { pmDocRefDecorations, pmDocRefExtension, refreshPmDocRefs } from "../../src/editor/pm/pm-dm-references";
import { createDocRefResolver } from "../../src/workspaces/doc-ref-resolver";

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function editorWith(text = ""): Editor {
  const editor = new Editor({
    element: document.createElement("div"),
    extensions: pmExtensions(),
    content: { type: "doc", content: [{ type: "paragraph", content: text ? [{ type: "text", text }] : [] }] },
  });
  editors.push(editor);
  return editor;
}

function links(editor: Editor): Array<{ text: string; href: string }> {
  const found: Array<{ text: string; href: string }> = [];
  editor.state.doc.descendants((node) => {
    const link = node.marks.find((mark) => mark.type.name === "link");
    if (link !== undefined) found.push({ text: node.text ?? "", href: String(link.attrs["href"]) });
  });
  return found;
}

function pastePlainText(editor: Editor, text: string): void {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      types: ["text/plain"],
      files: [],
      items: [],
      getData: (type: string) => (type === "text/plain" || type === "Text" ? text : ""),
    },
  });
  editor.view.dom.dispatchEvent(event);
}

describe("#656 explicit-URL autolinking", () => {
  it("does not turn a typed filename into a Markdown link", () => {
    const editor = editorWith();
    editor.commands.insertContent("See notes.md for details ");

    expect(links(editor)).toEqual([]);
    expect(serializeBlockNode(editor.state.doc.firstChild!)).toBe("See notes.md for details ");
  });

  it("#883: with reference detection installed, typing a resolvable filename still creates no link mark", () => {
    const editor = new Editor({
      element: document.createElement("div"),
      extensions: [
        ...pmExtensions(),
        pmDocRefExtension({
          getResolver: () => createDocRefResolver({ docs: [{ path: "notes.md" }], complete: true }),
          getFromDocPath: () => "index.md",
          getSource: () => "",
          mode: "edit",
          onFollowLink: () => true,
        }),
      ],
      content: { type: "doc", content: [{ type: "paragraph" }] },
    });
    editors.push(editor);
    const before = editor.state.doc;
    editor.commands.insertContent("notes.md ");

    // The plugin ran (a display decoration covers the reference)…
    const decorations = pmDocRefDecorations(editor.state);
    expect(decorations).toHaveLength(1);
    expect(editor.state.doc.textBetween(decorations[0]!.from, decorations[0]!.to)).toBe("notes.md");
    // …but it is no mark, and the markdown is exactly what was typed.
    expect(links(editor)).toEqual([]);
    expect(serializeBlockNode(editor.state.doc.firstChild!)).toBe("notes.md ");
    // A decoration refresh changes nothing in the document either.
    const typed = editor.state.doc;
    refreshPmDocRefs(editor.view);
    expect(editor.state.doc).toBe(typed);
    expect(pmDocRefDecorations(editor.state)).toHaveLength(1);
    expect(before.eq(typed)).toBe(false);
  });

  it.each(["https://example.com", "http://example.com", "www.example.com"])(
    "still autolinks an explicit URL: %s",
    (url) => {
      const editor = editorWith();
      editor.commands.insertContent(`${url} `);
      expect(links(editor)).toEqual([{ text: url, href: url.startsWith("www.") ? `http://${url}` : url }]);
    }
  );

  it("a typed URL serializes and parses back as an editable linked paragraph", () => {
    const editor = editorWith();
    editor.commands.insertContent("Docs live at ");
    editor.commands.insertContent("https://example.com/page ");
    editor.commands.insertContent("today.");
    expect(links(editor)).toEqual([
      { text: "https://example.com/page", href: "https://example.com/page" },
    ]);

    const markdown = serializeBlockNode(editor.state.doc.firstChild!);
    expect(markdown).toBe("Docs live at <https://example.com/page> today.");

    const reparsed = parseMarkdownToPm(markdown, editor.schema);
    expect(reparsed.blocks).toHaveLength(1);
    expect(reparsed.blocks[0]!.editable).toBe(true);
    expect(reparsed.doc.firstChild?.type.name).toBe("paragraph");

    const found: Array<{ text: string; href: string }> = [];
    reparsed.doc.descendants((node) => {
      const link = node.marks.find((mark) => mark.type.name === "link");
      if (link !== undefined) {
        found.push({ text: node.text ?? "", href: String(link.attrs["href"]) });
      }
    });
    expect(found).toEqual([{ text: "https://example.com/page", href: "https://example.com/page" }]);
    expect(serializeBlockNode(reparsed.doc.firstChild!)).toBe(markdown);
  });

  it("a hand-written angle autolink loads as editable linked text", () => {
    const editor = editorWith();
    const markdown = "See <https://example.com/hand-written> for details.";

    const reparsed = parseMarkdownToPm(markdown, editor.schema);
    expect(reparsed.blocks[0]!.editable).toBe(true);
    expect(reparsed.doc.firstChild?.type.name).toBe("paragraph");
    const linked = reparsed.doc.firstChild?.child(1);
    expect(linked?.text).toBe("https://example.com/hand-written");
    expect(linked?.marks.find((mark) => mark.type.name === "link")?.attrs["href"]).toBe(
      "https://example.com/hand-written"
    );
    expect(serializeBlockNode(reparsed.doc.firstChild!)).toBe(markdown);
  });

  it("does not fabricate a link when a bare filename is pasted over selected text", () => {
    const editor = editorWith("selected text");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 14)));
    pastePlainText(editor, "notes.md");

    expect(links(editor)).toEqual([]);
  });

  it("still links selected text when an explicit URL is pasted", () => {
    const editor = editorWith("selected text");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, 14)));
    pastePlainText(editor, "https://example.com");

    expect(links(editor)).toEqual([{ text: "selected text", href: "https://example.com" }]);
  });

  it("exposes the explicit URL predicate used by both automatic paths", () => {
    expect(shouldAutoLinkExplicitUrl("notes.md")).toBe(false);
    expect(shouldAutoLinkExplicitUrl("https://example.com")).toBe(true);
    expect(shouldAutoLinkExplicitUrl("www.example.com")).toBe(true);
  });

  it("keeps an explicit Markdown link parsed from source", () => {
    const editor = editorWith();
    editor.commands.setContent({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "notes.md",
              marks: [{ type: "link", attrs: { href: "other.md" } }],
            },
          ],
        },
      ],
    });
    expect(serializeBlockNode(editor.state.doc.firstChild!)).toBe("[notes.md](other.md)");
  });
});
