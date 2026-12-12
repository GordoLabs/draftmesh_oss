// @vitest-environment jsdom
//
// #1486 adversarial verify: after the fix, a TrailingNode append to a
// selection-only root sets `isEdited()` but fires no `onEdited`. The fix is
// sound only if, for every shape that gets such an append, the serialized
// doc still equals the source — otherwise `isDirtyNow()` (serialize vs saved)
// is true while the `pmDirty` bit (header, autosave, beforeunload) is false.

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";

if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function mount(props: Parameters<typeof PmEditor>[0]) {
  const ref = createRef<PmEditorHandle>();
  await act(async () => render(<PmEditor ref={ref} {...props} />));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
  return { handle: ref.current!, editor: ref.current!.editor! };
}

const CASES: Array<[string, string]> = [
  ["list, trailing newline", "Intro.\n\n- a\n- b\n"],
  ["list, no trailing newline", "Intro.\n\n- a\n- b"],
  ["list, two trailing newlines", "Intro.\n\n- a\n- b\n\n"],
  ["quote", "Intro.\n\n> quoted\n"],
  ["quote, no trailing newline", "Intro.\n\n> quoted"],
  ["heading", "Intro.\n\n# Heading\n"],
  ["heading, no trailing newline", "Intro.\n\n## Heading"],
  ["fenced code", "Intro.\n\n```js\nx = 1\n```\n"],
  ["fenced code, no trailing newline", "Intro.\n\n```js\nx = 1\n```"],
  ["table", "Intro.\n\n| a | b |\n| - | - |\n| 1 | 2 |\n"],
  ["hr", "Intro.\n\n---\n"],
  ["html block", "Intro.\n\n<div>x</div>\n"],
  ["task list", "Intro.\n\n- [ ] one\n- [x] two\n"],
  ["ordered list", "Intro.\n\n1. one\n2. two\n"],
  ["frontmatter only", "---\ntitle: x\n---\n"],
  ["marker comment last", "Intro.\n\n- a\n\n<!-- @draftmesh{\"id\":\"m1\",\"type\":\"comment\",\"body\":\"hi\"} -->\n"],
  ["list with trailing spaces", "Intro.\n\n- a\n- b  \n"],
  ["CRLF list", "Intro.\r\n\r\n- a\r\n- b\r\n"],
];

describe("#1486 verify: append-only doc change keeps serialize() equal to the source", () => {
  for (const [name, source] of CASES) {
    it(name, async () => {
      const onEdited = vi.fn();
      const { handle, editor } = await mount({ source, onEdited });
      const before = editor.state.doc.content.size;
      act(() => {
        editor.commands.setTextSelection(1);
      });
      const appended = editor.state.doc.content.size !== before;
      expect(onEdited).not.toHaveBeenCalled();
      // Only meaningful when an append landed; record which shapes got one.
      if (appended) {
        expect(handle.isEdited()).toBe(true);
        expect(JSON.stringify(handle.serialize())).toBe(JSON.stringify(source));
      }
    });
  }
});

describe("#1486 verify: residual (pre-existing, not introduced) — undo of the trailing-node append", () => {
  it("Ctrl-Z right after mount undoes only TrailingNode's paragraph; onEdited fires over unchanged bytes", async () => {
    const source = "Intro.\n\n- a\n- b\n";
    const onEdited = vi.fn();
    const { handle, editor } = await mount({ source, onEdited });
    act(() => {
      editor.commands.setTextSelection(1);
    });
    expect(onEdited).not.toHaveBeenCalled();
    act(() => {
      editor.commands.undo();
    });
    // Documents the residual: the undo is a doc-changing root, so it reads as
    // an edit although the serialized bytes are the source's.
    expect(onEdited).toHaveBeenCalledTimes(1);
    expect(handle.serialize()).toBe(source);
  });
});
