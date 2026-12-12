// @vitest-environment jsdom
//
// Never-white-screen fail-safe (WEB-010) for the island renderer. Before
// #1460 U4 this ran against the CM6 rendered surface, whose block widgets
// caught a `renderBlockHtml` throw; View now renders through the ProseMirror
// surface, where the only static renderer left is the island body
// (pm-islands.ts → block-render.ts). A pathological block must not take the
// editor down:
//   1. the editor still mounts and the document is readable;
//   2. the failing island degrades to its source text (no content loss);
//   3. the other blocks still render normally.

import { vi } from "vitest";

vi.mock("../../src/editor/block-render", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/editor/block-render")>();
  return {
    ...original,
    renderBlockHtml: vi.fn((blockSource: string, blockStartOffset: number) => {
      if (blockSource.includes("TRIGGER_RENDER_FAILURE")) {
        throw new Error("simulated remark/rehype failure on a pathological block");
      }
      return original.renderBlockHtml(blockSource, blockStartOffset);
    }),
  };
});

import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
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

// Both tables are islands: a cell holds an entity the serializer does not
// write (see read-only-islands.test.tsx's FIXTURE note).
const BAD_TABLE = "| TRIGGER_RENDER_FAILURE | B |\n| --- | --- |\n| 1 | 2&copy;3 |";
const GOOD_TABLE = "| Fine | B |\n| --- | --- |\n| 4 | 5&copy;6 |";
const SOURCE = `# Notes\n\nIntro paragraph.\n\n${BAD_TABLE}\n\nMiddle paragraph.\n\n${GOOD_TABLE}\n`;

describe("island renderer fail-safe (never white-screen)", () => {
  it.each(["view", "edit"] as const)("%s: a throwing island shows its source; the rest renders", async (mode) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const ref = createRef<PmEditorHandle>();
    const { container } = await act(async () => render(<PmEditor ref={ref} source={SOURCE} mode={mode} />));

    expect(container.querySelector("h1")?.textContent).toBe("Notes");
    expect(container.textContent).toContain("Intro paragraph.");
    expect(container.textContent).toContain("Middle paragraph.");

    const islands = Array.from(container.querySelectorAll<HTMLElement>('.pm-island[data-kind="Table"]'));
    expect(islands).toHaveLength(2);
    const [bad, good] = islands;
    // The failing island: its source, as text, and no rendered table.
    expect(bad!.querySelector("table")).toBeNull();
    expect(bad!.querySelector("pre")?.textContent).toContain("TRIGGER_RENDER_FAILURE");
    // The other island still renders as a table.
    expect(good!.querySelector("table")).not.toBeNull();
    expect(errors).toHaveBeenCalled();
  });
});
