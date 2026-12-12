// Issue #883 Part B — the pure navigation-trail reducer.
import { describe, expect, it } from "vitest";
import {
  NAV_STACK_MAX,
  navCanGoBack,
  navCanGoForward,
  navCurrent,
  navGoBack,
  navGoForward,
  navJumpTo,
  navPushEntry,
  navRenamePath,
  navReplaceCurrent,
  navReset,
  navTrail,
  type NavState,
} from "../src/ui/nav-stack";

const e = (path: string, ws = "W") => ({ ws, path });

function pushAll(paths: string[]): NavState {
  return paths.reduce((s, p) => navPushEntry(s, e(p)), navReset(null));
}

describe("navReset", () => {
  it("starts empty or at one root with no forward", () => {
    expect(navReset(null)).toEqual({ back: [], forward: [] });
    expect(navReset(e("a.md"))).toEqual({ back: [e("a.md")], forward: [] });
  });
});

describe("navPushEntry", () => {
  it("pushes every open and makes it current", () => {
    const s = pushAll(["a.md", "b.md"]);
    expect(navCurrent(s)).toEqual(e("b.md"));
    expect(navCanGoBack(s)).toBe(true);
  });

  it("collapses a consecutive duplicate to the same state object", () => {
    const s = pushAll(["a.md"]);
    expect(navPushEntry(s, e("a.md"))).toBe(s);
  });

  it("treats the same path in another workspace as a different entry", () => {
    const s = navPushEntry(pushAll(["a.md"]), e("a.md", "OTHER"));
    expect(s.back).toHaveLength(2);
  });

  it("clears forward", () => {
    const s = navGoBack(pushAll(["a.md", "b.md"]));
    expect(navCanGoForward(s)).toBe(true);
    const pushed = navPushEntry(s, e("c.md"));
    expect(pushed.forward).toEqual([]);
    expect(pushed.back).toEqual([e("a.md"), e("c.md")]);
  });

  it("caps the trail at 50, dropping the oldest", () => {
    const paths = Array.from({ length: NAV_STACK_MAX + 5 }, (_, i) => `d${i}.md`);
    const s = pushAll(paths);
    expect(NAV_STACK_MAX).toBe(50);
    expect(s.back).toHaveLength(50);
    expect(s.back[0]).toEqual(e("d5.md"));
    expect(navCurrent(s)).toEqual(e(`d${NAV_STACK_MAX + 4}.md`));
  });
});

describe("navGoBack / navGoForward", () => {
  it("Back moves current onto forward; Forward returns it", () => {
    const s = pushAll(["a.md", "b.md", "c.md"]);
    const b1 = navGoBack(s);
    expect(navCurrent(b1)).toEqual(e("b.md"));
    expect(b1.forward).toEqual([e("c.md")]);
    const b2 = navGoBack(b1);
    expect(navCurrent(b2)).toEqual(e("a.md"));
    expect(b2.forward).toEqual([e("b.md"), e("c.md")]);
    expect(navCanGoBack(b2)).toBe(false);
    const f1 = navGoForward(b2);
    expect(navCurrent(f1)).toEqual(e("b.md"));
    const f2 = navGoForward(f1);
    expect(navCurrent(f2)).toEqual(e("c.md"));
    expect(navCanGoForward(f2)).toBe(false);
  });

  it("are no-ops (same object) at the ends", () => {
    const one = pushAll(["a.md"]);
    expect(navGoBack(one)).toBe(one);
    expect(navGoForward(one)).toBe(one);
    const empty = navReset(null);
    expect(navGoBack(empty)).toBe(empty);
  });
});

describe("navJumpTo", () => {
  it("makes back[index] current and Forward holds what was above it, in order (AC 12)", () => {
    const s = pushAll(["a.md", "b.md", "c.md", "d.md"]);
    const j = navJumpTo(s, 1);
    expect(navCurrent(j)).toEqual(e("b.md"));
    expect(j.back).toEqual([e("a.md"), e("b.md")]);
    expect(j.forward).toEqual([e("c.md"), e("d.md")]);
    const f1 = navGoForward(j);
    expect(navCurrent(f1)).toEqual(e("c.md"));
    expect(navCurrent(navGoForward(f1))).toEqual(e("d.md"));
  });

  it("keeps an existing forward list behind the jumped-over entries", () => {
    const s = navGoBack(pushAll(["a.md", "b.md", "c.md", "d.md"])); // current c, forward [d]
    const j = navJumpTo(s, 0);
    expect(j.forward).toEqual([e("b.md"), e("c.md"), e("d.md")]);
  });

  it("is a no-op for the current index or out of range", () => {
    const s = pushAll(["a.md", "b.md"]);
    expect(navJumpTo(s, 1)).toBe(s);
    expect(navJumpTo(s, -1)).toBe(s);
    expect(navJumpTo(s, 7)).toBe(s);
  });
});

describe("navReplaceCurrent", () => {
  it("replaces only the top and keeps forward", () => {
    const s = navGoBack(pushAll(["a.md", "b.md", "c.md"]));
    const r = navReplaceCurrent(s, e("b2.md"));
    expect(r.back).toEqual([e("a.md"), e("b2.md")]);
    expect(r.forward).toEqual([e("c.md")]);
  });

  it("becomes the root on an empty stack", () => {
    expect(navReplaceCurrent(navReset(null), e("x.md")).back).toEqual([e("x.md")]);
  });
});

describe("navTrail", () => {
  it("lists earlier entries newest-first with their back[] index, excluding current", () => {
    const s = pushAll(["a.md", "b.md", "c.md"]);
    expect(navTrail(s)).toEqual([
      { entry: e("b.md"), index: 1 },
      { entry: e("a.md"), index: 0 },
    ]);
  });

  it("is capped at 10 by default and honours max", () => {
    const s = pushAll(Array.from({ length: 20 }, (_, i) => `d${i}.md`));
    const trail = navTrail(s);
    expect(trail).toHaveLength(10);
    expect(trail[0]).toEqual({ entry: e("d18.md"), index: 18 });
    expect(navTrail(s, 3)).toHaveLength(3);
  });

  it("is empty with nothing behind the current entry", () => {
    expect(navTrail(pushAll(["a.md"]))).toEqual([]);
    expect(navTrail(navReset(null))).toEqual([]);
  });
});

describe("navRenamePath (#1734)", () => {
  it("rewrites every Back and Forward entry naming the old path, only in its workspace", () => {
    const state = {
      back: [{ ws: "w", path: "a.md" }, { ws: "w", path: "b.md" }, { ws: "x", path: "a.md" }, { ws: "w", path: "a.md" }],
      forward: [{ ws: "w", path: "a.md" }, { ws: "w", path: "c.md" }],
    };
    expect(navRenamePath(state, "w", "a.md", "z.md")).toEqual({
      back: [{ ws: "w", path: "z.md" }, { ws: "w", path: "b.md" }, { ws: "x", path: "a.md" }, { ws: "w", path: "z.md" }],
      forward: [{ ws: "w", path: "z.md" }, { ws: "w", path: "c.md" }],
    });
  });

  it("returns the same state when no entry names the old path", () => {
    const state = pushAll(["a.md", "b.md"]);
    expect(navRenamePath(state, e("a.md").ws, "nope.md", "z.md")).toBe(state);
  });
});
