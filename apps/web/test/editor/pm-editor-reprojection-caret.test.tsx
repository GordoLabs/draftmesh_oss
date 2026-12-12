// @vitest-environment jsdom
//
// storage#305 — the mounted PmEditor's re-projection (`handle.adopt`; #1461
// U5.5 deleted the `source` prop path) keeps the caret mapped through the
// change. The pure mapping is covered in
// pm-reprojection-selection.test.ts; this file proves the effect actually
// installs it on the dispatched transaction (and that a keystroke afterwards
// lands where the user left the caret), which is what the issue was about.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createRef } from "react";
import { TextSelection } from "@tiptap/pm/state";
import { undoDepth } from "@tiptap/pm/history";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";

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

const OLD = "# T\n\n1. First step.\n2. Surface both versions with a diff.\n3. Third step.\n";
const NEW = "# T\n\n1. First step.\n2. Surface both versions with a diff — AGENT-REWROTE-STEP-TWO.\n3. Third step.\n";
const TYPED = " MAYA-STEP-TWO edits this line.";

async function mountWithCaretAfter(source: string, needle: string) {
  const ref = createRef<PmEditorHandle>();
  await act(async () => render(<PmEditor ref={ref} source={source} />));
  const editor = ref.current!.editor!;
  let pos = -1;
  editor.state.doc.descendants((node, p) => {
    if (pos < 0 && node.isText && typeof node.text === "string" && node.text.includes(needle)) {
      pos = p + node.text.indexOf(needle) + needle.length;
    }
    return pos < 0;
  });
  expect(pos).toBeGreaterThan(0);
  await act(async () => {
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, pos)));
  });
  return { ref, editor };
}

function around(editor: NonNullable<PmEditorHandle["editor"]>): string {
  const $p = editor.state.doc.resolve(editor.state.selection.head);
  return `${$p.parent.textBetween(0, $p.parentOffset)}|${$p.parent.textBetween($p.parentOffset, $p.parent.content.size)}`;
}

describe("PmEditor re-projection keeps the caret (storage#305)", () => {
  it("issue repro: caret at the end of the rewritten line, then typing, lands after the refreshed text", async () => {
    const { ref, editor } = await mountWithCaretAfter(OLD, "with a diff.");
    expect(around(editor)).toBe("Surface both versions with a diff.|");

    await act(async () => {
      ref.current!.adopt(NEW);
    });
    expect(editor.state.selection.empty).toBe(true);
    expect(around(editor)).toBe("Surface both versions with a diff — AGENT-REWROTE-STEP-TWO.|");

    await act(async () => {
      editor.view.dispatch(editor.state.tr.insertText(TYPED));
    });
    expect(ref.current!.serialize()).toBe(
      NEW.replace(
        "2. Surface both versions with a diff — AGENT-REWROTE-STEP-TWO.",
        `2. Surface both versions with a diff — AGENT-REWROTE-STEP-TWO.${TYPED}`
      )
    );
    // Neither the interleaved form the issue recorded nor an end-of-document landing.
    expect(ref.current!.serialize()).not.toContain("AGENT-RE MAYA");
    expect(ref.current!.serialize()).not.toContain(`Third step.${TYPED}`);
  });

  it("a caret on an untouched line is untouched by a change elsewhere", async () => {
    const { ref, editor } = await mountWithCaretAfter(OLD, "First");
    await act(async () => {
      ref.current!.adopt(NEW);
    });
    expect(around(editor)).toBe("First| step.");
  });

  it("re-projecting to an equal doc leaves the caret exactly where it was", async () => {
    const { ref, editor } = await mountWithCaretAfter(OLD, "with a diff.");
    const before = editor.state.selection.head;
    // A trailing-whitespace-only source change projects to the same blocks;
    // the only difference between the mounted doc and the fresh parse is the
    // trailing empty paragraph StarterKit appended after the list, and that
    // range lies after the caret.
    await act(async () => {
      ref.current!.adopt(`${OLD}\n`);
    });
    expect(editor.state.selection.head).toBe(before);
  });

  it("an island between an agent's edit and the caret leaves the caret in place", async () => {
    const oldMd = "Intro.\n\n```js\nconst x = 1;\n```\n\n- one\n- two three four\n";
    const newMd = "Intro rewritten by the agent.\n\n```js\nconst x = 1;\n```\n\n- one\n- two three four\n";
    const { ref, editor } = await mountWithCaretAfter(oldMd, "two ");
    await act(async () => {
      ref.current!.adopt(newMd);
    });
    expect(around(editor)).toBe("two |three four");
    await act(async () => {
      editor.view.dispatch(editor.state.tr.insertText("MAYA "));
    });
    expect(ref.current!.serialize()).toBe(newMd.replace("two three four", "two MAYA three four"));
  });

  it("stays out of the undo history like before (not undoable)", async () => {
    const { ref, editor } = await mountWithCaretAfter(OLD, "with a diff.");
    // Placing the caret made StarterKit's trailing-node plugin append an
    // empty paragraph after the list, and that step IS on the undo stack —
    // so assert the re-projection adds nothing on top of it.
    const before = undoDepth(editor.state);
    await act(async () => {
      ref.current!.adopt(NEW);
    });
    expect(undoDepth(editor.state)).toBe(before);
  });
});
