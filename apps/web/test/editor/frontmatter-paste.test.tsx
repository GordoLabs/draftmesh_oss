// @vitest-environment jsdom
//
// #1459 (U3.4) narrow re-verify of the paste-made frontmatter rule: a paste
// whose leading `---`…`---` lands at the very start of a document without
// frontmatter becomes the `frontmatter` atom. After every sequence the saved
// bytes, re-parsed, must give the document the editor shows.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";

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

async function mount(source: string) {
  const ref = createRef<PmEditorHandle>();
  const utils = await act(async () => render(<PmEditor ref={ref} source={source} />));
  return { ref, handle: ref.current!, editor: ref.current!.editor!, ...utils };
}

function pasteText(editor: NonNullable<PmEditorHandle["editor"]>, data: string): void {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      types: ["text/plain"],
      files: [],
      items: [],
      getData: (t: string) => (t === "text/plain" || t === "Text" ? data : ""),
    },
  });
  act(() => {
    editor.view.dom.dispatchEvent(event);
  });
}

function caretAt(editor: NonNullable<PmEditorHandle["editor"]>, pos: number): void {
  act(() => {
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
  });
}

function blockTypes(doc: PMNode): string[] {
  const types: string[] = [];
  doc.forEach((node) => {
    if (!(node.type.name === "paragraph" && node.content.size === 0)) types.push(node.type.name);
  });
  return types;
}

function frontmatterCount(doc: PMNode): number {
  let n = 0;
  doc.descendants((node) => {
    if (node.type.name === "frontmatter") n++;
  });
  return n;
}

const fmOf = (d: PMNode): string | null =>
  d.firstChild?.type.name === "frontmatter" ? (d.firstChild.attrs["rawText"] as string) : null;

/** The saved bytes reload as the document the editor shows: same frontmatter bytes, same blocks. */
function expectReloadMatches(doc: PMNode, out: string): void {
  const reloaded = parseMarkdownToPm(out, schema).doc;
  expect(blockTypes(reloaded)).toEqual(blockTypes(doc));
  expect(fmOf(reloaded)).toBe(fmOf(doc));
}

describe("re-verify U3.4: paste-made frontmatter", () => {
  // FINDING (minor): a YAML block copied without its final line break (the
  // usual selection of just those lines) becomes an atom whose rawText lacks
  // the `\n`; the save writes it with one, so a reload's atom differs from
  // the one the editor holds.
  it("YAML pasted without a trailing newline at the start of a paragraph: the atom holds what the reload reads", async () => {
    const { editor, handle } = await mount("Hello world.\n");
    caretAt(editor, 1);
    pasteText(editor, "---\nx: y\n---");
    expect(fmOf(editor.state.doc)).not.toBeNull();
    const out = handle.serialize()!;
    expect(out).toBe("---\nx: y\n---\n\nHello world.\n");
    expectReloadMatches(editor.state.doc, out);
  });

  it("undo/redo across a re-projection of the saved bytes keeps the atom first and alone", async () => {
    const { ref, editor, handle } = await mount("Hello world.\n\nSecond.\n");
    caretAt(editor, 1);
    pasteText(editor, "---\nx: y\n---\n\n# Pasted\n");
    const saved = handle.serialize()!;
    await act(async () => {
      ref.current!.adopt(saved);
    });
    const live = ref.current!.editor!;
    const check = (): void => {
      const doc = live.state.doc;
      expect(frontmatterCount(doc)).toBeLessThanOrEqual(1);
      if (frontmatterCount(doc) === 1) expect(doc.child(0).type.name).toBe("frontmatter");
      expectReloadMatches(doc, ref.current!.serialize()!);
    };
    check();
    for (const step of ["undo", "redo", "undo", "undo", "redo", "redo"] as const) {
      act(() => {
        live.commands[step]();
      });
      check();
    }
  });
});
