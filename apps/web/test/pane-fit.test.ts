/**
 * Pure fit core for the responsive document header (#759).
 * Spec: specs/responsive-document-header-design.md, sections 4.1, 4.2, 4.5, 4.6, 8 (Unit).
 */
import { describe, expect, it } from "vitest";
import {
  applicableLevels,
  decideFit,
  filesAutoRedockFits,
  filesExplicitOpenDocks,
  filesPaneDynamicMax,
  headerNeed,
  HYSTERESIS_PX,
  initialFitState,
  TITLE_MIN_PX,
  type FitContext,
  type FitState,
  type HeaderFitReport,
  type HeaderLevel,
  type HeaderMeasurement,
} from "../src/ui/pane-fit";

// ---------------------------------------------------------------------------
// Fixtures from spec 4.6. Widths per level are chosen so headerNeed matches
// the board's needs exactly (title capped at TITLE_MIN_PX by a long title).
// ---------------------------------------------------------------------------

interface Fixture {
  name: string;
  modeCount: number;
  hasChip: boolean;
  backWidth: number;
  titleScrollWidth: number;
  /** [modeWidth, rightWidth] per rendered level. */
  widths: Partial<Record<HeaderLevel, [number, number]>>;
}

const I: Fixture = {
  name: "I",
  modeCount: 3,
  hasChip: true,
  backWidth: 0,
  titleScrollWidth: 400,
  widths: { 0: [187, 373], 2: [92, 373], 3: [92, 287], 4: [40, 275] },
};

const X: Fixture = {
  name: "X",
  modeCount: 4,
  hasChip: true,
  backWidth: 32,
  titleScrollWidth: 400,
  widths: { 0: [250, 443], 2: [92, 434], 3: [92, 278], 4: [40, 266] },
};

const R: Fixture = {
  name: "R",
  modeCount: 1,
  hasChip: false,
  backWidth: 0,
  titleScrollWidth: 400,
  widths: { 0: [62, 100] },
};

function measure(f: Fixture, level: HeaderLevel, clientWidth: number): HeaderMeasurement {
  const w = f.widths[level];
  if (!w) throw new Error(`fixture ${f.name} has no level ${level}`);
  return {
    clientWidth,
    titleScrollWidth: f.titleScrollWidth,
    backWidth: f.backWidth,
    modeWidth: w[0],
    rightWidth: w[1],
  };
}

function ctxFor(f: Fixture, over: Partial<FitContext> = {}): FitContext {
  return {
    modeCount: f.modeCount,
    hasChip: f.hasChip,
    filesCanYield: false,
    popoverOpen: false,
    contentKey: "k",
    ...over,
  };
}

describe("fixture needs match spec 4.6", () => {
  it.each([
    [I, { 0: 732, 2: 637, 3: 551, 4: 487 }],
    [X, { 0: 909, 2: 742, 3: 586, 4: 522 }],
    [R, { 0: 334 }],
  ] as const)("%s", (f, needs) => {
    for (const [lvl, n] of Object.entries(needs)) {
      expect(headerNeed(measure(f, Number(lvl) as HeaderLevel, 1000))).toBe(n);
    }
  });
});

// ---------------------------------------------------------------------------
// Simulator: one decideFit call per layout pass; the shell folds Files when
// asked and Files is docked. A = W − F − 48 − S − I, floored at the article's
// 320px min width.
// ---------------------------------------------------------------------------

type FilesStart = "docked" | "user" | "overlay";

function articleWidth(W: number, filesDocked: boolean, inspector: boolean, S: number): number {
  const F = filesDocked ? 288 : 40;
  return Math.max(320, W - F - 48 - S - (inspector ? 364 : 0));
}

function simulate(f: Fixture, W: number, files: FilesStart, inspector: boolean, S = 15) {
  let state = initialFitState("k");
  let filesDocked = files === "docked";
  let filesFolded = false;
  for (let calls = 1; calls <= 8; calls++) {
    const A = articleWidth(W, filesDocked, inspector, S);
    const d = decideFit(state, measure(f, state.level, A), ctxFor(f, { filesCanYield: filesDocked }));
    if (d.wantFilesFolded && filesDocked) {
      filesDocked = false;
      filesFolded = true;
      state = d.state;
      continue;
    }
    if (d.action === "hold") {
      return {
        calls,
        level: state.level,
        A,
        need: headerNeed(measure(f, state.level, A)),
        filesFolded,
      };
    }
    state = d.state;
  }
  throw new Error("did not converge in 8 passes");
}

describe("the three #759 rows", () => {
  it("935px, Files docked, inspector open: folds to L4 (terminal)", () => {
    const r = simulate(I, 935, "docked", true);
    expect(r.filesFolded).toBe(true);
    expect(r.level).toBe(4);
    expect(r.calls).toBeLessThanOrEqual(5);
  });

  it("1280px, Files docked: asks for Files, then holds at L0 with title room >= 120", () => {
    const ctx = ctxFor(I, { filesCanYield: true });
    const first = decideFit(initialFitState("k"), measure(I, 0, 565), ctx);
    expect(first.wantFilesFolded).toBe(true);
    expect(first.action).toBe("fold");
    expect(first.state.level).toBe(0);

    const after = decideFit(first.state, measure(I, 0, 565 + 248), { ...ctx, filesCanYield: false });
    expect(after.action).toBe("hold");
    expect(after.wantFilesFolded).toBe(false);
    expect(after.state.level).toBe(0);
    const m = measure(I, 0, 813);
    const titleRoom = m.clientWidth - (headerNeed(m) - Math.min(TITLE_MIN_PX, m.titleScrollWidth));
    expect(titleRoom).toBeGreaterThanOrEqual(TITLE_MIN_PX);
  });

  it("1440px: S=15 asks for Files; S=0 (A=740) stays at L0 docked", () => {
    const ctx = ctxFor(I, { filesCanYield: true });
    const classic = decideFit(initialFitState("k"), measure(I, 0, 725), ctx);
    expect(classic.wantFilesFolded).toBe(true);
    const overlay = decideFit(initialFitState("k"), measure(I, 0, 740), ctx);
    expect(overlay.wantFilesFolded).toBe(false);
    expect(overlay.action).toBe("hold");
    expect(overlay.state.level).toBe(0);
  });
});

// "L1" = header at L0 with Files auto-folded.
type Cell = { level: "L0" | "L1" | "L2" | "L3" | "L4"; A: number };

const inspectorOpen: Array<[number, FilesStart, Cell, Cell, Cell]> = [
  [1440, "docked", { level: "L0", A: 725 }, { level: "L1", A: 973 }, { level: "L1", A: 973 }],
  [1440, "user", { level: "L0", A: 973 }, { level: "L0", A: 973 }, { level: "L0", A: 973 }],
  [1280, "docked", { level: "L0", A: 565 }, { level: "L1", A: 813 }, { level: "L2", A: 813 }],
  [1280, "user", { level: "L0", A: 813 }, { level: "L0", A: 813 }, { level: "L2", A: 813 }],
  [1024, "docked", { level: "L1", A: 557 }, { level: "L3", A: 557 }, { level: "L4", A: 557 }],
  [1024, "user", { level: "L0", A: 557 }, { level: "L3", A: 557 }, { level: "L4", A: 557 }],
  [1024, "overlay", { level: "L0", A: 557 }, { level: "L3", A: 557 }, { level: "L4", A: 557 }],
];

const inspectorClosed: Array<[number, FilesStart, Cell, Cell, Cell]> = [
  [1440, "docked", { level: "L0", A: 1089 }, { level: "L0", A: 1089 }, { level: "L0", A: 1089 }],
  [1280, "docked", { level: "L0", A: 929 }, { level: "L0", A: 929 }, { level: "L0", A: 929 }],
  [1024, "docked", { level: "L0", A: 673 }, { level: "L1", A: 921 }, { level: "L1", A: 921 }],
];

function checkCell(f: Fixture, W: number, files: FilesStart, inspector: boolean, cell: Cell, S = 15) {
  const r = simulate(f, W, files, inspector, S);
  expect(r.calls).toBeLessThanOrEqual(5);
  expect(r.A).toBe(cell.A);
  expect(r.need).toBeLessThanOrEqual(r.A);
  if (cell.level === "L0") {
    expect(r.level).toBe(0);
    expect(r.filesFolded).toBe(false);
  } else if (cell.level === "L1") {
    expect(r.level).toBe(0);
    expect(r.filesFolded).toBe(true);
  } else {
    expect(r.level).toBe(Number(cell.level.slice(1)));
    // Files, if docked at start, yields before the header compacts.
    expect(r.filesFolded).toBe(files === "docked");
  }
}

describe("state board 4.6, inspector open (S=15)", () => {
  for (const [W, files, r, i, x] of inspectorOpen) {
    it(`${W} ${files}: R ${r.level}, I ${i.level}, X ${x.level}`, () => {
      checkCell(R, W, files, true, r);
      checkCell(I, W, files, true, i);
      checkCell(X, W, files, true, x);
    });
  }

  it("1440 docked, overlay scrollbars: I stays L0 at A=740", () => {
    checkCell(I, 1440, "docked", true, { level: "L0", A: 740 }, 0);
  });
});

describe("state board 4.6, inspector closed (S=15)", () => {
  for (const [W, files, r, i, x] of inspectorClosed) {
    it(`${W} ${files}: R ${r.level}, I ${i.level}, X ${x.level}`, () => {
      checkCell(R, W, files, false, r);
      checkCell(I, W, files, false, i);
      checkCell(X, W, files, false, x);
    });
  }
});

describe("decideFit rules", () => {
  it("initialFitState is L0 with no recorded needs", () => {
    const s = initialFitState();
    expect(s.level).toBe(0);
    expect(s.needs).toEqual({});
    expect(s.contentKey).toBe("");
    expect(initialFitState("abc").contentKey).toBe("abc");
  });

  it("clientWidth 0 holds and returns the same state object", () => {
    const s = initialFitState("k");
    const d = decideFit(s, measure(I, 0, 0), ctxFor(I, { filesCanYield: true }));
    expect(d.action).toBe("hold");
    expect(d.state).toBe(s);
    expect(d.wantFilesFolded).toBe(false);
  });

  it("hysteresis: alternating 731/733 around need 732 at L2 never moves", () => {
    let s: FitState = { level: 2, needs: { 0: 732 }, contentKey: "k" };
    for (let n = 0; n < 10; n++) {
      const w = n % 2 === 0 ? 731 : 733;
      const d = decideFit(s, measure(I, 2, w), ctxFor(I));
      expect(d.action).toBe("hold");
      expect(d.state.level).toBe(2);
      s = d.state;
    }
  });

  it("hysteresis: 731/733 starting at L0 folds once, then never flip-flops", () => {
    let s = initialFitState("k");
    const moves: string[] = [];
    for (let n = 0; n < 10; n++) {
      const w = n % 2 === 0 ? 731 : 733;
      const d = decideFit(s, measure(I, s.level, w), ctxFor(I));
      if (d.action !== "hold") moves.push(`${d.action}:${d.state.level}`);
      s = d.state;
    }
    expect(moves).toEqual(["fold:2"]);
  });

  it("unfolds only with HYSTERESIS_PX of slack over the recorded need", () => {
    const s: FitState = { level: 2, needs: { 0: 732, 2: 637 }, contentKey: "k" };
    expect(decideFit(s, measure(I, 2, 732 + HYSTERESIS_PX - 1), ctxFor(I)).action).toBe("hold");
    const d = decideFit(s, measure(I, 2, 732 + HYSTERESIS_PX), ctxFor(I));
    expect(d.action).toBe("unfold");
    expect(d.state.level).toBe(0);
  });

  it("an unrecorded need probes, then folds back, then holds (no third move)", () => {
    let s: FitState = { level: 3, needs: { 3: 551 }, contentKey: "k" };
    const w = 600; // fits L3 (551); L2 (637) does not.
    const probe = decideFit(s, measure(I, 3, w), ctxFor(I));
    expect(probe.action).toBe("probe");
    expect(probe.state.level).toBe(2);
    s = probe.state;

    const back = decideFit(s, measure(I, 2, w), ctxFor(I));
    expect(back.action).toBe("fold");
    expect(back.state.level).toBe(3);
    expect(back.state.needs[2]).toBe(637);
    s = back.state;

    const third = decideFit(s, measure(I, 3, w), ctxFor(I));
    expect(third.action).toBe("hold");
    expect(third.state.level).toBe(3);
  });

  it("a contentKey change clears the recorded needs and adopts the key", () => {
    const s: FitState = { level: 2, needs: { 0: 732, 2: 637 }, contentKey: "a" };
    const d = decideFit(s, measure(I, 2, 700), ctxFor(I, { contentKey: "b" }));
    expect(d.state.contentKey).toBe("b");
    expect(d.state.needs[0]).toBeUndefined();
    // L0's need is gone, so the next move toward L0 is a probe.
    expect(d.action).toBe("probe");
    expect(d.state.level).toBe(0);
    expect(d.state.needs[2]).toBe(637);
  });

  it("focus in Files (filesCanYield false, T13) skips straight to L2", () => {
    const d = decideFit(initialFitState("k"), measure(I, 0, 565), ctxFor(I, { filesCanYield: false }));
    expect(d.action).toBe("fold");
    expect(d.wantFilesFolded).toBe(false);
    expect(d.state.level).toBe(2);
  });

  it("out of order (L2 with filesCanYield) unfolds to L0; popoverOpen holds instead", () => {
    const s: FitState = { level: 2, needs: { 2: 637 }, contentKey: "k" };
    const d = decideFit(s, measure(I, 2, 700), ctxFor(I, { filesCanYield: true }));
    expect(d.action).toBe("unfold");
    expect(d.state.level).toBe(0);
    expect(d.wantFilesFolded).toBe(false);

    const next = decideFit(d.state, measure(I, 0, 700), ctxFor(I, { filesCanYield: true }));
    expect(next.wantFilesFolded).toBe(true);

    const held = decideFit(s, measure(I, 2, 700), ctxFor(I, { filesCanYield: true, popoverOpen: true }));
    expect(held.action).toBe("hold");
    expect(held.state.level).toBe(2);
  });

  it("L4 not fitting with filesCanYield asks for Files instead of holding (T13 deferral ended)", () => {
    const s: FitState = { level: 4, needs: { 4: 487 }, contentKey: "k" };
    const d = decideFit(s, measure(I, 4, 400), ctxFor(I, { filesCanYield: true }));
    expect(d.action).toBe("fold");
    expect(d.wantFilesFolded).toBe(true);
    expect(d.state.level).toBe(4);

    // Without the yield, L4 is terminal and holds.
    const held = decideFit(s, measure(I, 4, 400), ctxFor(I));
    expect(held.action).toBe("hold");
    expect(held.wantFilesFolded).toBe(false);
  });

  it("L3 not fitting with filesCanYield asks for Files before folding to L4", () => {
    const s: FitState = { level: 3, needs: { 3: 551 }, contentKey: "k" };
    const d = decideFit(s, measure(I, 3, 500), ctxFor(I, { filesCanYield: true }));
    expect(d.action).toBe("fold");
    expect(d.wantFilesFolded).toBe(true);
    expect(d.state.level).toBe(3);

    // Once Files has folded (no longer yields), the ladder continues to L4.
    const next = decideFit(d.state, measure(I, 3, 500), ctxFor(I));
    expect(next.action).toBe("fold");
    expect(next.state.level).toBe(4);
    expect(next.wantFilesFolded).toBe(false);
  });

  it("unfolding runs L4 → L3 → L2 → L0", () => {
    let s: FitState = { level: 4, needs: { 0: 732, 2: 637, 3: 551, 4: 487 }, contentKey: "k" };
    const seen: HeaderLevel[] = [];
    for (let n = 0; n < 6; n++) {
      const d = decideFit(s, measure(I, s.level, 2000), ctxFor(I));
      if (d.action === "hold") break;
      expect(d.action).toBe("unfold");
      seen.push(d.state.level);
      s = d.state;
    }
    expect(seen).toEqual([3, 2, 0]);
  });

  it("unfolding skips inapplicable levels (no chip: L4 → L2 → L0)", () => {
    const noChip: Fixture = { ...I, hasChip: false };
    let s: FitState = { level: 4, needs: { 0: 732, 2: 637, 4: 487 }, contentKey: "k" };
    const seen: HeaderLevel[] = [];
    for (let n = 0; n < 6; n++) {
      const d = decideFit(s, measure(noChip, s.level, 2000), ctxFor(noChip));
      if (d.action === "hold") break;
      seen.push(d.state.level);
      s = d.state;
    }
    expect(seen).toEqual([2, 0]);
  });

  it("folding skips inapplicable levels (no chip: L2 → L4)", () => {
    const noChip: Fixture = { ...I, hasChip: false };
    const s: FitState = { level: 2, needs: {}, contentKey: "k" };
    const d = decideFit(s, measure(noChip, 2, 500), ctxFor(noChip));
    expect(d.action).toBe("fold");
    expect(d.state.level).toBe(4);
  });

  it("a single-mode header without a chip has only L0 and holds when it overflows", () => {
    const d = decideFit(initialFitState("k"), measure(R, 0, 320), ctxFor(R));
    expect(d.action).toBe("hold");
    expect(d.state.level).toBe(0);
  });

  it("L4 is terminal", () => {
    const s: FitState = { level: 4, needs: { 4: 487 }, contentKey: "k" };
    const d = decideFit(s, measure(I, 4, 400), ctxFor(I));
    expect(d.action).toBe("hold");
    expect(d.state).toBe(s);
  });

  it("popoverOpen blocks unfold but not fold", () => {
    const wide: FitState = { level: 3, needs: { 0: 732, 2: 637, 3: 551 }, contentKey: "k" };
    const blocked = decideFit(wide, measure(I, 3, 2000), ctxFor(I, { popoverOpen: true }));
    expect(blocked.action).toBe("hold");
    expect(blocked.state.level).toBe(3);

    const narrow: FitState = { level: 2, needs: { 2: 637 }, contentKey: "k" };
    const folded = decideFit(narrow, measure(I, 2, 600), ctxFor(I, { popoverOpen: true }));
    expect(folded.action).toBe("fold");
    expect(folded.state.level).toBe(3);
  });

  it("identical repeated input returns the same state object", () => {
    const first = decideFit(initialFitState("k"), measure(I, 0, 900), ctxFor(I));
    expect(first.action).toBe("hold");
    const again = decideFit(first.state, measure(I, 0, 900), ctxFor(I));
    expect(again.state).toBe(first.state);
    // Within 1px of the recorded need is also unchanged.
    const jitter = decideFit(first.state, { ...measure(I, 0, 900), rightWidth: 374 }, ctxFor(I));
    expect(jitter.state).toBe(first.state);
    // A real change records the new need.
    const grown = decideFit(first.state, { ...measure(I, 0, 900), rightWidth: 400 }, ctxFor(I));
    expect(grown.state).not.toBe(first.state);
    expect(grown.state.needs[0]).toBe(759);
  });
});

describe("headerNeed and applicableLevels", () => {
  it("counts three gaps with Back and two without; caps the title", () => {
    const base = { clientWidth: 1, titleScrollWidth: 50, backWidth: 0, modeWidth: 10, rightWidth: 20 };
    expect(headerNeed(base)).toBe(28 + 24 + 50 + 10 + 20);
    expect(headerNeed({ ...base, backWidth: 30, titleScrollWidth: 500 })).toBe(28 + 36 + 30 + 120 + 10 + 20);
  });

  it("lists applicable levels ascending", () => {
    expect(applicableLevels({ modeCount: 3, hasChip: true })).toEqual([0, 2, 3, 4]);
    expect(applicableLevels({ modeCount: 3, hasChip: false })).toEqual([0, 2, 4]);
    expect(applicableLevels({ modeCount: 1, hasChip: true })).toEqual([0, 3]);
    expect(applicableLevels({ modeCount: 0, hasChip: false })).toEqual([0]);
  });
});

describe("Files helpers", () => {
  const report = (over: Partial<HeaderFitReport> = {}): HeaderFitReport => ({
    wantFilesFolded: false,
    need0: 732,
    clientWidth: 1000,
    docOpen: true,
    ...over,
  });

  it("filesAutoRedockFits: false whenever nothing is measured", () => {
    expect(filesAutoRedockFits(null, 288)).toBe(false);
    expect(filesAutoRedockFits(report({ docOpen: false }), 288)).toBe(false);
    expect(filesAutoRedockFits(report({ clientWidth: 0 }), 288)).toBe(false);
    expect(filesAutoRedockFits(report({ need0: null }), 288)).toBe(false);
  });

  it("filesAutoRedockFits: needs need0 + hysteresis after giving back filesWidth − 40", () => {
    // 1000 − 248 = 752; 732 + 16 = 748 → fits.
    expect(filesAutoRedockFits(report(), 288)).toBe(true);
    // 995 − 248 = 747 < 748.
    expect(filesAutoRedockFits(report({ clientWidth: 995 }), 288)).toBe(false);
    expect(filesAutoRedockFits(report({ clientWidth: 996 }), 288)).toBe(true);
    // 1280/I: 813 with the edge tab → 565 < 748.
    expect(filesAutoRedockFits(report({ clientWidth: 813 }), 288)).toBe(false);
  });

  it("filesExplicitOpenDocks: docks whenever nothing is measured", () => {
    expect(filesExplicitOpenDocks(null, 288)).toBe(true);
    expect(filesExplicitOpenDocks(report({ docOpen: false }), 288)).toBe(true);
    expect(filesExplicitOpenDocks(report({ clientWidth: 0 }), 288)).toBe(true);
    expect(filesExplicitOpenDocks(report({ need0: null }), 288)).toBe(true);
  });

  it("filesExplicitOpenDocks: docks iff L0 fits beside the pane, no hysteresis", () => {
    expect(filesExplicitOpenDocks(report({ clientWidth: 980 }), 288)).toBe(true); // 732 ≥ 732
    expect(filesExplicitOpenDocks(report({ clientWidth: 979 }), 288)).toBe(false);
    expect(filesExplicitOpenDocks(report({ clientWidth: 813 }), 288)).toBe(false); // overlay
  });

  it("filesPaneDynamicMax: hardMax whenever nothing is measured", () => {
    expect(filesPaneDynamicMax(null, 288, 560)).toBe(560);
    expect(filesPaneDynamicMax(report({ docOpen: false }), 288, 560)).toBe(560);
    expect(filesPaneDynamicMax(report({ clientWidth: 0 }), 288, 560)).toBe(560);
    expect(filesPaneDynamicMax(report({ need0: null }), 288, 560)).toBe(560);
  });

  it("filesPaneDynamicMax: clamps to the header's slack, never below current, never above hardMax", () => {
    expect(filesPaneDynamicMax(report({ clientWidth: 800 }), 288, 560)).toBe(288 + 68);
    expect(filesPaneDynamicMax(report({ clientWidth: 700 }), 288, 560)).toBe(288); // no forced shrink
    expect(filesPaneDynamicMax(report({ clientWidth: 2000 }), 288, 560)).toBe(560);
  });
});
