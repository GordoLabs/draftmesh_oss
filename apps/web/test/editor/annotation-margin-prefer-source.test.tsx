// @vitest-environment jsdom
//
// Issue #762: the in-place margin renders `AnnotationChip` with an EXPLICIT
// prop list, so a new chip prop does not inherit — `preferSource` (true while
// the document is in Code mode) has to be forwarded by the margin itself, or a
// margin-mounted suggestion's Show full change would open in Rendered while the
// list layout opens in Source.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { EditorView } from "@codemirror/view";
import { AnnotationMargin } from "../../src/editor/annotation-margin";
import { cmCodeMarginGeometry } from "../../src/editor/margin-geometry";
import { REPLACE } from "../fixtures/suggestion-fixtures";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function fakeView(): EditorView {
  const dom = document.createElement("div");
  const scrollDOM = document.createElement("div");
  return {
    dom,
    scrollDOM,
    coordsAtPos: () => ({ top: 100, bottom: 116, left: 0, right: 0 }),
    domAtPos: () => ({ node: dom, offset: 0 }),
  } as unknown as EditorView;
}

function openFullChange(preferSource: boolean | undefined): HTMLElement {
  render(
    <AnnotationMargin
      geometry={cmCodeMarginGeometry(fakeView())}
      markers={[{ ...REPLACE, spliceByteOffset: 10 }]}
      {...(preferSource !== undefined ? { preferSource } : {})}
    />
  );
  fireEvent.click(screen.getByRole("button", { name: "Show full change" }));
  return screen.getByRole("dialog");
}

it("a margin-mounted suggestion chip with preferSource opens Show full change in Source", () => {
  const dialog = openFullChange(true);
  expect(within(dialog).getByRole("button", { name: "Source" }).getAttribute("aria-pressed")).toBe("true");
  expect(within(dialog).getByRole("button", { name: "Rendered" }).getAttribute("aria-pressed")).toBe("false");
});

it("without preferSource the margin's full change opens in Rendered", () => {
  const dialog = openFullChange(undefined);
  expect(within(dialog).getByRole("button", { name: "Rendered" }).getAttribute("aria-pressed")).toBe("true");
});
