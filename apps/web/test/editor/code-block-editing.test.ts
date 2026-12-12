// @vitest-environment jsdom
//
// #1458 (one-model editor U3.3): editing inside an editable code block, on a
// real Tiptap editor with the projection's extensions. Enter and Shift-Enter
// insert a newline in the block (never a new paragraph); Tab is left alone;
// a plain-text paste lands verbatim (no markdown interpretation); formatting
// commands do nothing inside code.
import { Editor } from "@tiptap/core";
import { DOMParser } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vitest";

import { pmExtensions } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm, type ParseResult } from "../../src/editor/pm/md-to-pm";
import { serializeDocument } from "../../src/editor/pm/pm-serialize";
import { PlainMarkdownPasteExtension } from "../../src/editor/pm/pm-paste";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

const SOURCE = "Intro.\n\n```js\nconst a = 1;\n```\n\nAfter.\n";

let editor: Editor | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

function mount(source: string): { editor: Editor; parse: ParseResult } {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const e = new Editor({ element, extensions: [...pmExtensions(), PlainMarkdownPasteExtension], content: "" });
  const parse = parseMarkdownToPm(source, e.schema);
  e.view.dispatch(e.state.tr.replaceWith(0, e.state.doc.content.size, parse.doc.content));
  editor = e;
  return { editor: e, parse: { ...parse, doc: e.state.doc } };
}

/** Put the caret `offset` characters into the code block's text (top-level child 1). */
function caretInCode(e: Editor, offset: number): void {
  const pos = e.state.doc.child(0).nodeSize + 1 + offset;
  e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, pos)));
}

function press(e: Editor, key: string, shiftKey = false): void {
  const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
  e.view.someProp("handleKeyDown", (f) => f(e.view, event));
}

describe("editing inside a code block (#1458)", () => {
  it("renders as a monospace <pre><code> with its text, newlines kept", () => {
    const { editor: e } = mount(SOURCE);
    const pre = e.view.dom.querySelector("pre.dm-code-block");
    expect(pre).not.toBeNull();
    expect(pre!.querySelector("code")?.textContent).toBe("const a = 1;");
    expect(pre!.getAttribute("data-md-fence")).toBe("```");
    expect(pre!.getAttribute("data-md-info")).toBe("js");
  });

  it("Enter and Shift-Enter insert a newline in the block, not a new paragraph", () => {
    const { editor: e, parse } = mount(SOURCE);
    caretInCode(e, "const a = 1;".length);
    press(e, "Enter");
    e.commands.insertContent("b");
    press(e, "Enter", true);
    e.commands.insertContent("c");
    expect(e.state.doc.childCount).toBe(3);
    expect(e.state.doc.child(1).textContent).toBe("const a = 1;\nb\nc");
    expect(serializeDocument(parse, e.state.doc)).toBe("Intro.\n\n```js\nconst a = 1;\nb\nc\n```\n\nAfter.\n");
  });

  it("Tab is left alone (no keymap binds it in code)", () => {
    const { editor: e } = mount(SOURCE);
    caretInCode(e, 0);
    const before = e.state.doc;
    press(e, "Tab");
    expect(e.state.doc.eq(before)).toBe(true);
  });

  it("a plain-text paste lands verbatim, markdown and all", () => {
    const { editor: e, parse } = mount(SOURCE);
    caretInCode(e, "const a = 1;".length);
    const text = "\n# not a heading\n- not a list\n**not bold**";
    const event = new Event("paste", { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(event, "clipboardData", {
      value: { getData: (type: string) => (type === "text/plain" ? text : ""), types: ["text/plain"], files: [], items: [] },
    });
    e.view.dom.dispatchEvent(event);
    expect(e.state.doc.childCount).toBe(3);
    expect(e.state.doc.child(1).textContent).toBe("const a = 1;" + text);
    expect(serializeDocument(parse, e.state.doc)).toBe(`Intro.\n\n\`\`\`js\nconst a = 1;${text}\n\`\`\`\n\nAfter.\n`);
  });

  it("formatting commands do nothing inside code", () => {
    const { editor: e } = mount(SOURCE);
    const from = e.state.doc.child(0).nodeSize + 1;
    e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, from, from + 5)));
    e.commands.toggleBold();
    e.commands.toggleItalic();
    e.commands.setLink({ href: "https://example.com" });
    let marks = 0;
    e.state.doc.child(1).forEach((child) => (marks += child.marks.length));
    expect(marks).toBe(0);
  });

  it("an in-editor copy of a code block keeps its fence and info string", () => {
    const { editor: e } = mount(SOURCE);
    const div = document.createElement("div");
    div.innerHTML = e.view.dom.querySelector("pre.dm-code-block")!.outerHTML;
    const node = DOMParser.fromSchema(e.schema).parseSlice(div).content.firstChild!;
    expect(node.type.name).toBe("codeBlock");
    expect(node.attrs["mdFence"]).toBe("```");
    expect(node.attrs["mdInfo"]).toBe("js");
    expect(node.textContent).toBe("const a = 1;");
  });
});
