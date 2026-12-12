// @vitest-environment jsdom
//
// Epic #406 Phase 2 seam — the FOCUSED thread's chip.
//
// A separate file from `annotation-chip-anatomy.test.tsx` because this is one
// narrow contract the later units build on: `selected` swaps the card's
// surface (it never layers a second background over the default one) and
// exposes `data-dm-chip-selected` as the class hook, present only when true.

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { AnnotationChip } from "../src/ui/annotation-chip";
import type { Annotation } from "@draftmesh/contracts";

afterEach(() => {
  cleanup();
});

const NOW = Date.parse("2026-09-22T12:00:00.000Z");

function comment(over: Partial<Annotation> = {}): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "Maya Chen",
    status: "open",
    replies: [],
    payload: { text: "This reads ambiguously." },
    spliceByteOffset: 0,
    ...over,
  };
}

function chipEl(): HTMLElement {
  const el = screen.getByRole("listitem");
  return el;
}

describe("AnnotationChip selected", () => {
  it("carries no selected hook and the default surface by default", () => {
    render(<AnnotationChip marker={comment()} now={NOW} />);
    const el = chipEl();
    expect(el.getAttribute("data-dm-chip-selected")).toBeNull();
    expect(el.className).toContain("bg-white");
    expect(el.className).toContain("border-zinc-200");
  });

  it("swaps the surface — it does not layer a second background over it", () => {
    render(<AnnotationChip marker={comment()} now={NOW} selected />);
    const el = chipEl();
    expect(el.getAttribute("data-dm-chip-selected")).toBe("true");
    expect(el.className).toContain("bg-blue-50");
    expect(el.className).toContain("border-blue-200");
    // The trap this guards: appending the selected pair after the default one
    // leaves two same-property utilities in one Tailwind layer.
    expect(el.className).not.toContain("bg-white");
    expect(el.className).not.toContain("border-zinc-200");
  });

  it("treats an explicit false as unselected", () => {
    render(<AnnotationChip marker={comment()} now={NOW} selected={false} />);
    expect(chipEl().getAttribute("data-dm-chip-selected")).toBeNull();
  });
});
