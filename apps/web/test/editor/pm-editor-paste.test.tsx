// @vitest-environment jsdom
//
// Issue #649: pasting plain-text markdown. Before this, a text/plain paste
// took ProseMirror's default — one paragraph per line — so `# Pasted heading`
// stayed the literal text "# Pasted heading" and the serializer, correctly
// for literal text, wrote `\# Pasted heading` into the file. Every later
// reader (git, the CLI, agents, the doc title) then saw the backslashes.
//
// The pure half (`pastedTextSlice`) is pinned first; then the mounted editor
// is driven with a real `paste` event carrying a text/plain clipboard, and the
// assertion is on the SERIALIZED document — the bytes that would be saved.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import { TextSelection } from "@tiptap/pm/state";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { pastedTextSlice, sanitizePastedHtml } from "../../src/editor/pm/pm-paste";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";

if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const schema = buildPmSchema();

/** The issue's clipboard, verbatim: seven lines of markdown, no blank lines. */
const PASTE = [
  "# Pasted heading",
  "## Pasted subheading",
  "- pasted item one",
  "- pasted item two",
  "1. numbered one",
  "> quoted line",
  "",
  "Plain paragraph with **bold**.",
].join("\n");

async function mountAtEnd(source: string): Promise<{ ref: PmEditorHandle; container: HTMLElement }> {
  const ref = createRef<PmEditorHandle>();
  const utils = await act(async () => render(<PmEditor ref={ref} source={source} />));
  const editor = ref.current!.editor!;
  await act(async () => {
    const end = editor.state.doc.content.size - 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end)));
  });
  return { ref: ref.current!, container: utils.container };
}

/** A `paste` event carrying a text/plain clipboard, the way a browser fires one. */
function pastePlainText(host: Element, text: string, opts: { shift?: boolean } = {}): void {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      types: ["text/plain"],
      files: [],
      items: [],
      getData: (type: string) => (type === "text/plain" || type === "Text" ? text : ""),
    },
  });
  if (opts.shift) {
    // The view reads Shift off its own key tracking, not the paste event.
    host.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", shiftKey: true, bubbles: true }));
  }
  host.dispatchEvent(event);
  if (opts.shift) {
    host.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", bubbles: true }));
  }
}

describe("pastedTextSlice (pure)", () => {
  const $context = schema.nodes.doc!.createChecked(null, [schema.nodes.paragraph!.create()]).resolve(1);

  it("projects markdown block syntax to the editor's block nodes", () => {
    const slice = pastedTextSlice(PASTE, $context, false, schema);
    const kinds: string[] = [];
    slice.content.forEach((node) => kinds.push(node.type.name));
    expect(kinds).toEqual(["heading", "heading", "bulletList", "orderedList", "blockquote", "paragraph"]);
    expect(slice.content.firstChild?.attrs["level"]).toBe(1);
    expect(slice.content.lastChild?.textContent).toBe("Plain paragraph with bold.");
  });

  it("normalizes CRLF before parsing, so a Windows clipboard never reaches the file", () => {
    const slice = pastedTextSlice("# A\r\n\r\ntext\r\n", $context, false, schema);
    expect(slice.content.childCount).toBe(2);
    expect(slice.content.firstChild?.type.name).toBe("heading");
    expect(slice.content.lastChild?.textContent).toBe("text");
  });

  it("a paste-as-plain-text (Shift) keeps ProseMirror's own line-per-paragraph behaviour", () => {
    const slice = pastedTextSlice("# not a heading\nsecond", $context, true, schema);
    const kinds: string[] = [];
    slice.content.forEach((node) => kinds.push(node.type.name));
    expect(kinds).toEqual(["paragraph", "paragraph"]);
    expect(slice.content.firstChild?.textContent).toBe("# not a heading");
  });

  it("a whitespace-only paste forms no blocks", () => {
    const slice = pastedTextSlice("  \n\n", $context, false, schema);
    slice.content.forEach((node) => expect(node.type.name).toBe("paragraph"));
    expect(slice.content.textBetween(0, slice.content.size).trim()).toBe("");
  });

  it("text with no block structure keeps ProseMirror's default — every byte, one paragraph per line", () => {
    const slice = pastedTextSlice(" leading space kept\nsecond line", $context, false, schema);
    const kinds: string[] = [];
    slice.content.forEach((node) => kinds.push(node.type.name));
    expect(kinds).toEqual(["paragraph", "paragraph"]);
    expect(slice.content.firstChild?.textContent).toBe(" leading space kept");
  });
});

describe("PmEditor: pasting plain-text markdown (#649)", () => {
  it("forms headings, lists and a quote, and the saved markdown carries no escapes", async () => {
    const { ref, container } = await mountAtEnd("Typed line\n");
    const host = container.querySelector(".ProseMirror")!;
    await act(async () => {
      pastePlainText(host, PASTE);
    });

    const md = ref.serialize();
    expect(md).not.toBeNull();
    expect(md).toContain("# Pasted heading");
    expect(md).toContain("## Pasted subheading");
    expect(md).toContain("- pasted item one");
    expect(md).toContain("1. numbered one");
    expect(md).toContain("> quoted line");
    expect(md).toContain("**bold**");
    expect(md).not.toContain("\\#");
    expect(md).not.toContain("\\-");
    expect(md).not.toContain("1\\.");
    expect(md).not.toContain("\\>");
    // The typed line survives as its own paragraph — the heading did not
    // spill its text into it.
    expect(md?.startsWith("Typed line\n")).toBe(true);

    const doc = ref.editor!.state.doc;
    const kinds: string[] = [];
    doc.forEach((node) => kinds.push(node.type.name));
    expect(kinds).toEqual([
      "paragraph",
      "heading",
      "heading",
      "bulletList",
      "orderedList",
      "blockquote",
      "paragraph",
    ]);
  });

  it("a plain sentence still pastes inline into the paragraph under the caret", async () => {
    const { ref, container } = await mountAtEnd("Typed line\n");
    const host = container.querySelector(".ProseMirror")!;
    await act(async () => {
      pastePlainText(host, " and pasted words");
    });
    expect(ref.serialize()).toBe("Typed line and pasted words\n");
    expect(ref.editor!.state.doc.childCount).toBe(1);
  });

  it("pasted into an empty document, the heading is the first block — no stray paragraph before it", async () => {
    const { ref, container } = await mountAtEnd("");
    const host = container.querySelector(".ProseMirror")!;
    await act(async () => {
      pastePlainText(host, "# Title\n\nBody.");
    });
    const doc = ref.editor!.state.doc;
    const kinds: string[] = [];
    doc.forEach((node) => kinds.push(node.type.name));
    expect(kinds).toEqual(["heading", "paragraph"]);
    // No trailing newline: the document had none to begin with (the
    // serializer keeps a fresh document's own ending, and this one was empty).
    expect(ref.serialize()).toBe("# Title\n\nBody.");
  });

  it("pasted mid-paragraph, the blocks split it and the remainder joins the last pasted paragraph", async () => {
    const ref = createRef<PmEditorHandle>();
    const { container } = await act(async () => render(<PmEditor ref={ref} source={"Before after\n"} />));
    const editor = ref.current!.editor!;
    await act(async () => {
      // Caret between "Before" and " after".
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7)));
    });
    const host = container.querySelector(".ProseMirror")!;
    await act(async () => {
      pastePlainText(host, "\n\n- item\n\nTail");
    });
    const kinds: string[] = [];
    editor.state.doc.forEach((node) => kinds.push(node.type.name));
    expect(kinds).toEqual(["paragraph", "bulletList", "paragraph"]);
    expect(ref.current!.serialize()).toBe("Before\n\n- item\n\nTail after\n");
  });

  it("Shift-paste keeps the characters literal, and the file escapes them honestly", async () => {
    const { ref, container } = await mountAtEnd("");
    const host = container.querySelector(".ProseMirror")!;
    await act(async () => {
      pastePlainText(host, "# not a heading", { shift: true });
    });
    const doc = ref.editor!.state.doc;
    expect(doc.firstChild?.type.name).toBe("paragraph");
    expect(doc.textContent).toBe("# not a heading");
    expect(ref.serialize()).toContain("\\# not a heading");
  });
});

/** A `paste` event carrying a text/html clipboard (plus its text/plain twin). */
function pasteHtml(host: Element, html: string, text: string): void {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      types: ["text/html", "text/plain"],
      files: [],
      items: [],
      getData: (type: string) => (type === "text/html" ? html : type === "text/plain" || type === "Text" ? text : ""),
    },
  });
  host.dispatchEvent(event);
}

/** A known-bad clipboard (#1057): every way a copied page could carry script. */
const HOSTILE_HTML = [
  '<meta charset="utf-8">',
  '<p data-pm-slice="1 1 []" onclick="window.__dmPasteXss = 1">Safe <strong>text</strong>',
  '<img src="x" onerror="window.__dmPasteXss = 1">',
  '<a href="javascript:window.__dmPasteXss=1">click</a>',
  '<a href=" java\tscript:window.__dmPasteXss=1">tabbed</a>',
  '<a href="https://example.com/ok">fine link</a></p>',
  "<script>window.__dmPasteXss = 1</script>",
  '<iframe srcdoc="<script>window.__dmPasteXss = 1</script>"></iframe>',
  '<svg><script>window.__dmPasteXss = 1</script><a xlink:href="javascript:alert(1)"><text>s</text></a></svg>',
  '<object data="data:text/html,<script>alert(1)</script>"></object>',
].join("");

describe("sanitizePastedHtml (#1057)", () => {
  it("drops script-bearing elements, event handlers and script URLs", () => {
    const out = sanitizePastedHtml(HOSTILE_HTML);
    expect(out).not.toMatch(/<script|<iframe|<object|srcdoc/i);
    expect(out).not.toMatch(/\son[a-z]+=/i);
    expect(out).not.toMatch(/javascript:|java\tscript/i);
    // What is not dangerous survives, including the slice context an
    // in-editor copy relies on.
    expect(out).toContain('data-pm-slice="1 1 []"');
    expect(out).toContain('href="https://example.com/ok"');
    expect(out).toContain("<strong>text</strong>");
    expect(out).toContain('src="x"');
  });

  it("keeps image data URLs and drops other data URLs", () => {
    const out = sanitizePastedHtml('<img src="data:image/png;base64,AAAA"><a href="data:text/html,x">d</a>');
    expect(out).toContain('src="data:image/png;base64,AAAA"');
    expect(out).not.toContain("data:text/html");
  });

  it("keeps a bare table-row fragment, which a body-context parse would drop", () => {
    expect(sanitizePastedHtml("<tr><td>a</td></tr>")).toBe("<tr><td>a</td></tr>");
  });
});

describe("PmEditor: pasting hostile HTML (#1057)", () => {
  afterEach(() => {
    delete (window as { __dmPasteXss?: unknown }).__dmPasteXss;
  });

  it("is wired as the editor's transformPastedHTML", async () => {
    const { ref } = await mountAtEnd("Typed line\n");
    const view = ref.editor!.view;
    // The view runs every plugin's hook in turn, exactly like this.
    let html = '<img src="x" onerror="alert(1)">';
    view.someProp("transformPastedHTML", (f) => {
      html = f(html, view);
    });
    expect(html).toBe('<img src="x">');
  });

  it("runs nothing, and neither the live DOM nor the saved markdown keeps a handler or script URL", async () => {
    const { ref, container } = await mountAtEnd("Typed line\n");
    const host = container.querySelector(".ProseMirror")!;
    await act(async () => {
      pasteHtml(host, HOSTILE_HTML, "Safe text click tabbed fine link");
    });

    expect((window as { __dmPasteXss?: unknown }).__dmPasteXss).toBeUndefined();
    expect(container.querySelector("script, iframe, object, [onerror], [onclick], [srcdoc]")).toBeNull();
    for (const a of Array.from(container.querySelectorAll("a"))) {
      expect(a.getAttribute("href") ?? "").not.toMatch(/script:/i);
    }
    const md = ref.serialize() ?? "";
    expect(md).toContain("Safe **text**");
    expect(md).toContain("[fine link](https://example.com/ok)");
    expect(md).not.toMatch(/onerror|onclick|javascript:|<script|srcdoc/i);
  });
});
