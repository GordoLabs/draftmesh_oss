// @vitest-environment jsdom
//
// Issue #760 (D1/D3): a top-level rule projects as a `thematicBreak` atom that
// carries its verbatim line, instead of a source-only island. This drives the
// live PmEditor in Edit and in Suggest (`capture="suggest"`) and asserts on
// the SERIALIZED markdown — the bytes a save writes.
//
// Node-type checks compare type NAMES: PmEditor builds its own schema per
// mount, so MarkType/NodeType objects from a module-level schema would never
// be reference-equal to the editor's.

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { DOMSerializer } from "@tiptap/pm/model";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { parseBlockMdast } from "../../src/editor/pm/pm-mdast";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";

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

async function mount(source: string, capture?: "suggest"): Promise<PmEditorHandle> {
  const ref = createRef<PmEditorHandle>();
  await act(async () => render(<PmEditor ref={ref} source={source} mode={capture} />));
  return ref.current!;
}

/** Top-level child type names. */
function kinds(doc: PMNode): string[] {
  const out: string[] = [];
  doc.forEach((child) => out.push(child.type.name));
  return out;
}

/** Absolute position of top-level child `index`. */
function posOf(doc: PMNode, index: number): number {
  let pos = 0;
  for (let i = 0; i < index; i++) pos += doc.child(i).nodeSize;
  return pos;
}

function ruleCount(doc: PMNode): number {
  let n = 0;
  doc.descendants((node) => {
    if (node.type.name === "thematicBreak") n++;
  });
  return n;
}

function pasteEvent(host: Element, data: Record<string, string>): void {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      types: Object.keys(data),
      files: [],
      items: [],
      getData: (type: string) => data[type] ?? (type === "Text" ? data["text/plain"] ?? "" : ""),
    },
  });
  host.dispatchEvent(event);
}

/** Every mdast node type in `md`'s parse, depth-first, with its parent's type: `"list>listItem"`, … */
function mdastPaths(md: string): string[] {
  const out: string[] = [];
  const walk = (node: { type: string; children?: unknown[] }, parent: string): void => {
    out.push(`${parent}>${node.type}`);
    for (const child of node.children ?? []) walk(child as { type: string; children?: unknown[] }, node.type);
  };
  walk(parseBlockMdast(md), "");
  return out;
}

describe("thematicBreak atom (#760)", () => {
  it("renders as hr[data-md-raw] carrying the rule's verbatim line", async () => {
    const handle = await mount("p\n\n* * *\n\nq\n");
    const editor = handle.editor!;
    expect(kinds(editor.state.doc)).toEqual(["paragraph", "thematicBreak", "paragraph"]);
    const hr = editor.view.dom.querySelector("hr");
    expect(hr).not.toBeNull();
    expect(hr!.getAttribute("data-md-raw")).toBe("* * *");
    expect(editor.view.dom.querySelector(".pm-island, [data-opaque-block]")).toBeNull();
    // No edit: the save is the source, byte for byte.
    expect(handle.serialize()).toBe("p\n\n* * *\n\nq\n");
  });

  describe("in Edit", () => {
    it("Backspace at the start of the next paragraph removes the rule, and only its line leaves the bytes", async () => {
      const handle = await mount("p\n\n---\n\nq\n");
      const editor = handle.editor!;
      act(() => {
        editor.commands.setTextSelection(posOf(editor.state.doc, 2) + 1);
      });
      act(() => {
        fireEvent.keyDown(editor.view.dom, { key: "Backspace" });
      });
      expect(kinds(editor.state.doc)).toEqual(["paragraph", "paragraph"]);
      expect(handle.serialize()).toBe("p\n\nq\n");
    });

    it("Enter on a selected rule adds a paragraph after it and keeps the rule's bytes", async () => {
      const handle = await mount("p\n\n***\n\nq\n");
      const editor = handle.editor!;
      act(() => {
        editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, posOf(editor.state.doc, 1))));
      });
      act(() => {
        fireEvent.keyDown(editor.view.dom, { key: "Enter" });
      });
      expect(kinds(editor.state.doc)).toEqual(["paragraph", "thematicBreak", "paragraph", "paragraph"]);
      expect(editor.state.doc.child(1).attrs.rawText).toBe("***");
      const md = handle.serialize()!;
      expect(md.startsWith("p\n\n***\n\n")).toBe(true);
      expect(md.endsWith("q\n")).toBe(true);
    });

    it("Delete at the end of a quote before a rule leaves the rule top-level (isolating)", async () => {
      const handle = await mount("> q\n\n---\n\nafter\n");
      const editor = handle.editor!;
      // End of "q" inside the blockquote: blockquote(1) > paragraph(2) > "q" ends at 3.
      act(() => {
        editor.commands.setTextSelection(3);
      });
      act(() => {
        fireEvent.keyDown(editor.view.dom, { key: "Delete" });
      });
      let nestedRule = false;
      editor.state.doc.child(0).descendants((node) => {
        if (node.type.name === "thematicBreak") nestedRule = true;
      });
      expect(nestedRule).toBe(false);
      expect(kinds(editor.state.doc)).toContain("thematicBreak");
      const md = handle.serialize();
      expect(md).not.toBeNull();
      expect(md).toContain("> q");
      expect(md).toContain("after");
    });

    for (const wrap of ["toggleBulletList", "toggleBlockquote"] as const) {
      it(`a ${wrap} wrap over [p, rule, p] saves without throwing and reloads with nothing lost`, async () => {
        const handle = await mount("alpha\n\n---\n\nbeta\n");
        const editor = handle.editor!;
        act(() => {
          editor.commands.setTextSelection({ from: 1, to: editor.state.doc.content.size - 1 });
        });
        act(() => {
          editor.commands[wrap]();
        });
        expect(ruleCount(editor.state.doc)).toBe(1);
        const md = handle.serialize();
        // The wrap really nested the rule (it is no longer a top-level child).
        expect(kinds(editor.state.doc)[0]).toBe(wrap === "toggleBulletList" ? "bulletList" : "blockquote");
        expect(kinds(editor.state.doc)).not.toContain("thematicBreak");
        expect(md).not.toBeNull();
        const paths = mdastPaths(md!);
        expect(paths.filter((p) => p.endsWith(">thematicBreak"))).toHaveLength(1);
        expect(md).toContain("alpha");
        expect(md).toContain("beta");
        // The reload keeps the rule inside its container, never a stray top-level line.
        expect(paths).not.toContain("root>thematicBreak");
        expect(paths).toContain(wrap === "toggleBulletList" ? "listItem>thematicBreak" : "blockquote>thematicBreak");
      });
    }

    it("a plain-text paste of `a\\n\\n---\\n\\nb` inside a blockquote nests the rule and saves it", async () => {
      const handle = await mount("> quoted\n");
      const editor = handle.editor!;
      act(() => {
        editor.commands.setTextSelection(1 + 1 + "quoted".length);
      });
      await act(async () => {
        pasteEvent(editor.view.dom, { "text/plain": "a\n\n---\n\nb" });
      });
      expect(ruleCount(editor.state.doc)).toBe(1);
      const md = handle.serialize();
      expect(md).not.toBeNull();
      const paths = mdastPaths(md!);
      expect(paths.filter((p) => p.endsWith(">thematicBreak"))).toHaveLength(1);
      // The paste's open first paragraph joins the quoted one ("quoteda").
      expect(md).toContain("> quoteda");
      expect(md).toContain("> b");
      expect(paths).not.toContain("root>thematicBreak");
    });

    it("an in-editor copy and paste keeps the rule's bytes; an external HTML <hr> arrives as `---`", async () => {
      const handle = await mount("p\n\n* * *\n\nq\n");
      const editor = handle.editor!;
      const slice = editor.state.doc.slice(posOf(editor.state.doc, 1), posOf(editor.state.doc, 2));
      const holder = document.createElement("div");
      holder.appendChild(DOMSerializer.fromSchema(editor.schema).serializeFragment(slice.content));
      const copied = holder.innerHTML;
      expect(copied).toContain('data-md-raw="* * *"');

      act(() => {
        editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      });
      await act(async () => {
        pasteEvent(editor.view.dom, { "text/html": copied, "text/plain": "" });
      });
      const raws: string[] = [];
      editor.state.doc.descendants((node) => {
        if (node.type.name === "thematicBreak") raws.push(node.attrs.rawText as string);
      });
      expect(raws).toEqual(["* * *", "* * *"]);

      // The paste leaves the new rule selected; put a caret in the trailing
      // paragraph so the next paste inserts rather than replaces it.
      act(() => {
        const end = editor.state.doc.content.size;
        editor.view.dispatch(editor.state.tr.setSelection(TextSelection.near(editor.state.doc.resolve(end), -1)));
      });
      expect(editor.state.selection instanceof TextSelection).toBe(true);
      await act(async () => {
        pasteEvent(editor.view.dom, { "text/html": "<p>x</p><hr><p>y</p>", "text/plain": "x\n\ny" });
      });
      const after: string[] = [];
      editor.state.doc.descendants((node) => {
        if (node.type.name === "thematicBreak") after.push(node.attrs.rawText as string);
      });
      expect(after).toEqual(["* * *", "* * *", "---"]);
      expect(handle.serialize()).toContain("\n---\n");
    });
  });

  describe("in Suggest", () => {
    const SOURCE = "p\n\n---\n\nq\n";

    async function suggestOnRule(): Promise<PmEditorHandle> {
      const handle = await mount(SOURCE, "suggest");
      const editor = handle.editor!;
      act(() => {
        editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, posOf(editor.state.doc, 1))));
      });
      expect(editor.state.selection instanceof NodeSelection).toBe(true);
      return handle;
    }

    function expectUnchanged(handle: PmEditorHandle): void {
      const editor = handle.editor!;
      expect(kinds(editor.state.doc)).toEqual(["paragraph", "thematicBreak", "paragraph"]);
      expect(scanPendingRegions(editor.state.doc)).toEqual([]);
      expect(handle.serialize()).toBe(SOURCE);
    }

    it("Delete on the selected rule changes nothing and creates no suggestion", async () => {
      const handle = await suggestOnRule();
      act(() => {
        fireEvent.keyDown(handle.editor!.view.dom, { key: "Delete" });
      });
      expectUnchanged(handle);
    });

    it("typing a character with the rule selected (the type-over path) changes nothing", async () => {
      const handle = await suggestOnRule();
      const editor = handle.editor!;
      const { from, to } = editor.state.selection;
      act(() => {
        editor.view.someProp("handleTextInput", (f) =>
          f(editor.view, from, to, "X", () => {
            throw new Error("the capture handler must handle text input itself");
          })
        );
      });
      expectUnchanged(handle);
    });

    it("Backspace at the start of the following paragraph changes nothing", async () => {
      const handle = await mount(SOURCE, "suggest");
      const editor = handle.editor!;
      act(() => {
        editor.view.dispatch(
          editor.state.tr.setSelection(TextSelection.create(editor.state.doc, posOf(editor.state.doc, 2) + 1))
        );
      });
      act(() => {
        fireEvent.keyDown(editor.view.dom, { key: "Backspace" });
      });
      expectUnchanged(handle);
    });
  });
});
