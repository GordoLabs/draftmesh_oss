// Issue #762 (spec item 11): taller suggestion cards must not overlap their
// neighbours in the absolutely positioned margin. jsdom has no layout, so the
// stacking rule is pinned here as the pure function the margin renders from.
import { describe, expect, it } from "vitest";
import { MARGIN_CHIP_GAP_PX, stackTops } from "../../src/editor/annotation-margin";

describe("stackTops", () => {
  it("leaves chips that already clear each other at their natural tops", () => {
    const tops = stackTops([
      { id: "a", top: 0, height: 100 },
      { id: "b", top: 200, height: 100 },
    ]);
    expect(tops.get("a")).toBe(0);
    expect(tops.get("b")).toBe(200);
  });

  it("pushes a chip anchored on a nearby line below a taller card above it", () => {
    // Two suggestions on adjacent lines: without stacking, b's card would sit
    // 24px down a 260px card and cover a's Accept/Reject row.
    const tops = stackTops([
      { id: "a", top: 100, height: 260 },
      { id: "b", top: 124, height: 180 },
      { id: "c", top: 130, height: 50 },
    ]);
    expect(tops.get("a")).toBe(100);
    expect(tops.get("b")).toBe(100 + 260 + MARGIN_CHIP_GAP_PX);
    expect(tops.get("c")).toBe(100 + 260 + MARGIN_CHIP_GAP_PX + 180 + MARGIN_CHIP_GAP_PX);
  });

  it("orders by natural top, not input order", () => {
    const tops = stackTops([
      { id: "lower", top: 50, height: 40 },
      { id: "upper", top: 10, height: 100 },
    ]);
    expect(tops.get("upper")).toBe(10);
    expect(tops.get("lower")).toBe(10 + 100 + MARGIN_CHIP_GAP_PX);
  });

  it("returns natural tops unchanged when nothing has been measured (jsdom, first pass)", () => {
    const tops = stackTops([
      { id: "a", top: 40, height: 0 },
      { id: "b", top: 40, height: 0 },
      { id: "c", top: 12, height: 0 },
    ]);
    expect([tops.get("a"), tops.get("b"), tops.get("c")]).toEqual([40, 40, 12]);
  });
});
