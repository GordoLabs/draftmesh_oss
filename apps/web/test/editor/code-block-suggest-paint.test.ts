// @vitest-environment jsdom
// #1458 verify round 2: a whole-block code suggestion paints only the top-level code block it anchors, never one whose bytes occur inside a nested block.
import { afterEach, describe, expect, it, vi } from "vitest";
vi.spyOn(console, "warn").mockImplementation(() => {});
import { act, cleanup, render } from "@testing-library/react";
import { createElement, createRef } from "react";
import { computeAddMarker } from "@draftmesh/engine/docs/marker-ops";
import { PmEditor } from "../../src/editor/pm/pm-editor";

if (!document.elementFromPoint) document.elementFromPoint = () => null;
if (!Range.prototype.getClientRects) Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
if (!Range.prototype.getBoundingClientRect) Range.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
afterEach(cleanup);
const STAMP = { marker: { author: "Aria", principalId: "01ARIA", principalKind: "agent" as const }, commitAuthor: { name: "Aria", email: "aria@example.test" }, usedFallback: false };

describe("whole-block code paint locates the right block", () => {
  it("a suggestion on a list item holding indented code does not strike an identical top-level code block", async () => {
    const source = "- step\n\n      let a = 1;\n\nIntro.\n\n    let a = 1;\n\nAfter.\n";
    const quote = "- step\n\n      let a = 1;";
    const added: any = computeAddMarker(source, { type: "suggestion", baseVersionId: "v1", anchor: { quote, spliceByteOffset: 0 }, payload: { op: "replace", replacement: "- step two" } } as never, STAMP as never, "a.md");
    expect(added.ok).toBe(true);
    const { container } = await act(async () => render(createElement(PmEditor as never, { ref: createRef(), source: added.newContent })));
    const pres = [...container.querySelectorAll("pre")];
    const struckTopLevelCode = [...container.querySelectorAll(".dm-suggest-del")].filter((el) => el.matches("pre, .dm-code-block") || el.querySelector("pre") !== null);
    expect(struckTopLevelCode).toHaveLength(0);
  });
});
