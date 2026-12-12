// @vitest-environment jsdom
//
// Component tests for CombineView — the disk-conflict "compare and combine"
// surface (storage#281).
//
// The view is pure over its props (base / ours / theirs), so these tests need
// no store, no daemon and no App wrapper: render it, click, read the DOM.
//
// Scenarios:
//   (1) one card per region kind, per spec §2's table
//   (2) one-sided cards carry the word-level marks on THEIR OWN side only
//   (3) a deletion-only disk change is shown as a deletion, not as silence
//   (4) the five verbs relabelled by the column labels
//   (5) Apply is impossible until every conflict carries a valid choice
//   (6) bulk verbs set every choice and never apply
//   (7) the consequence line is computed from the ACTUAL choices (#75)
//   (8) onApply receives exactly assembleThreeWay's output
//   (9) the no-overlap case: Apply is enabled immediately
//  (10) Close and Cancel both leave through onClose
//  (11) invariants: no git vocabulary, no <time>, region text is TEXT
//  (14) no empty Unchanged box; an append is an added block (issue #468)

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assembleThreeWay,
  buildThreeWayRegions,
} from "../src/ui/three-way-regions";
import type { ChoiceState } from "../src/ui/conflict-panel";
import { COMBINE_MAX_LINES, CombineView, appendedTail, describeCombineConsequence } from "../src/ui/combine-view";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DOC_PATH = "plan.md";

/**
 * Five unchanged lines, then one line only OURS changed, then one only THEIRS
 * changed, then one both changed IDENTICALLY, then one both changed
 * DIFFERENTLY. Two unchanged lines sit between every pair of edits so the hunks
 * stay separate (adjacent hunks are pulled into one region by design).
 */
const BASE_LINES = [
  "s1",
  "s2",
  "s3",
  "s4",
  "s5",
  "alpha",
  "gap a",
  "gap b",
  "gamma",
  "gap c",
  "gap d",
  "both-line",
  "gap e",
  "gap f",
  "tail",
];

function withEdits(edits: Record<number, string>): string {
  const copy = [...BASE_LINES];
  for (const [index, text] of Object.entries(edits)) copy[Number(index)] = text;
  return copy.join("\n");
}

const BASE = BASE_LINES.join("\n");
// Issue #468: the one-sided edits REWRITE their line rather than append to it —
// an append renders as an added block (case 14), not as the word diff (2) pins.
const OURS = withEdits({ 5: "my edited alpha", 11: "both-new", 14: "tail mine" });
const THEIRS = withEdits({ 8: "the agent's gamma", 11: "both-new", 14: "tail disk" });

/** Three conflicting passages, nothing else — for consequence-copy mixes. */
const MULTI_BASE = ["c1", "x", "y", "c2", "p", "q", "c3"].join("\n");
const MULTI_OURS = ["c1 mine", "x", "y", "c2 mine", "p", "q", "c3 mine"].join("\n");
const MULTI_THEIRS = ["c1 disk", "x", "y", "c2 disk", "p", "q", "c3 disk"].join("\n");

/** No overlap: ours changes the head, disk changes the tail. */
const CLEAN_BASE = ["head", "a", "b", "c", "tail"].join("\n");
const CLEAN_OURS = ["head mine", "a", "b", "c", "tail"].join("\n");
const CLEAN_THEIRS = ["head", "a", "b", "c", "tail from the agent"].join("\n");

function renderView(
  over?: Partial<{
    base: string;
    ours: string;
    theirs: string;
    onApply: (combined: string) => void;
    onClose: () => void;
  }>
): { onApply: (combined: string) => void; onClose: () => void } {
  const onApply = over?.onApply ?? vi.fn();
  const onClose = over?.onClose ?? vi.fn();
  render(
    <CombineView
      docPath={DOC_PATH}
      base={over?.base ?? BASE}
      ours={over?.ours ?? OURS}
      theirs={over?.theirs ?? THEIRS}
      onApply={onApply}
      onClose={onClose}
    />
  );
  return { onApply, onClose };
}

function card(title: string): HTMLElement {
  const el = document.querySelector(`[data-dm-combine-card="${title}"]`);
  expect(el).not.toBeNull();
  return el as HTMLElement;
}

function marksOn(scope: HTMLElement, side: "ours" | "theirs"): number {
  return scope.querySelectorAll(
    `[data-dm-diff-side="${side}"] ins, [data-dm-diff-side="${side}"] del`
  ).length;
}

function applyButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Apply combined version" }) as HTMLButtonElement;
}

function chooseEverywhere(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// (1) one card per region kind
// ---------------------------------------------------------------------------

describe("(1) region kinds render per the spec table", () => {
  it("renders Unchanged, You changed this, Changed on disk, Same change on both sides", () => {
    renderView();

    // The long unchanged run collapses; the short ones stay inline.
    expect(
      screen.getByRole("button", { name: /Unchanged — 5 lines/ })
    ).toBeTruthy();
    expect(screen.getAllByText("Unchanged").length).toBeGreaterThan(0);

    expect(card("You changed this")).toBeTruthy();
    expect(card("Changed on disk")).toBeTruthy();
    const both = card("Same change on both sides");
    expect(both.textContent).toContain("both-new");

    // The conflict passage renders the shared conflict card.
    expect(document.querySelectorAll("[data-dm-conflict-region]")).toHaveLength(1);
  });

  it("collapsed Unchanged expands to show its text", () => {
    renderView();
    const disclosure = screen.getByRole("button", { name: /Unchanged — 5 lines/ });
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.textContent).not.toContain("s3");
    fireEvent.click(disclosure);
    expect(document.body.textContent).toContain("s3");
  });

  it("the header states the situation and the progress", () => {
    renderView();
    expect(document.body.textContent).toContain("Compare and combine — plan.md");
    expect(document.body.textContent).toContain(
      "1 passage changed in both places needs a decision."
    );
    expect(document.body.textContent).toContain("0 of 1 decided");
  });

  it("the progress figure follows the choices", () => {
    renderView({ base: MULTI_BASE, ours: MULTI_OURS, theirs: MULTI_THEIRS });
    expect(document.body.textContent).toContain(
      "3 passages changed in both places need a decision."
    );
    expect(document.body.textContent).toContain("0 of 3 decided");
    fireEvent.click(screen.getAllByRole("radio", { name: "Use Your edits" })[0]!);
    expect(document.body.textContent).toContain("1 of 3 decided");
  });
});

// ---------------------------------------------------------------------------
// (2) one-sided marks land on one side only
// ---------------------------------------------------------------------------

describe("(2) one-sided cards mark only the side that changed", () => {
  it("'You changed this' has marks in the left column only", () => {
    renderView();
    const mine = card("You changed this");
    expect(marksOn(mine, "ours")).toBeGreaterThan(0);
    expect(marksOn(mine, "theirs")).toBe(0);
    expect(mine.textContent).toContain("my edited alpha");
  });

  it("'Changed on disk' has marks in the right column only", () => {
    renderView();
    const disk = card("Changed on disk");
    expect(marksOn(disk, "theirs")).toBeGreaterThan(0);
    expect(marksOn(disk, "ours")).toBe(0);
    expect(disk.textContent).toContain("the agent's gamma");
  });

  it("a row that changed is tagged as changed", () => {
    renderView();
    const disk = card("Changed on disk");
    expect(disk.querySelectorAll('[data-dm-diff-row="changed"]').length).toBeGreaterThan(0);
  });

  it("a pure insertion on disk shows the added text, never a deletion claim", () => {
    // Disk inserted two lines after "a"; nothing was removed on either side.
    renderView({
      base: ["a", "b"].join("\n"),
      ours: ["a", "b"].join("\n"),
      theirs: ["a", "new one", "new two", "b"].join("\n"),
    });
    const disk = card("Changed on disk");
    expect(disk.textContent).toContain("new one");
    expect(disk.textContent).toContain("new two");
    expect(disk.querySelector('[data-dm-combine-added="theirs"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("Deleted in this version");
  });

  it("filling in a BLANK base line is an insertion too, not a deletion", () => {
    // The guard is countLines(base), not the region's line count: a base span
    // of one blank line has baseLines === 1 but no text at all, and the diff
    // view would then claim the untouched side had deleted something.
    renderView({
      base: ["a", "", "b"].join("\n"),
      ours: ["a", "", "b"].join("\n"),
      theirs: ["a", "the agent filled this in", "b"].join("\n"),
    });
    const disk = card("Changed on disk");
    expect(disk.textContent).toContain("the agent filled this in");
    expect(disk.querySelector('[data-dm-combine-added="theirs"]')).not.toBeNull();
    expect(document.body.textContent).not.toContain("Deleted in this version");
  });
});

// ---------------------------------------------------------------------------
// (3) deletion-only disk change
// ---------------------------------------------------------------------------

describe("(3) a deletion-only disk change is visible", () => {
  it("renders the removed line under the left column and marks the disk column deleted", () => {
    renderView({
      base: ["keep", "doomed", "also keep"].join("\n"),
      ours: ["keep", "doomed", "also keep"].join("\n"),
      theirs: ["keep", "also keep"].join("\n"),
    });
    const disk = card("Changed on disk");
    // The base text is still readable on the side that kept it…
    const ourCells = [...disk.querySelectorAll('[data-dm-diff-side="ours"]')];
    expect(ourCells.map((el) => el.textContent).join("\n")).toContain("doomed");
    // …and the disk column says the passage is gone rather than saying nothing.
    const diskCells = [...disk.querySelectorAll('[data-dm-diff-side="theirs"]')];
    expect(diskCells.map((el) => el.textContent).join("\n")).toContain(
      "Deleted in this version"
    );
    expect(diskCells.map((el) => el.textContent).join("\n")).not.toContain("doomed");
  });
});

// ---------------------------------------------------------------------------
// (4) verb labels
// ---------------------------------------------------------------------------

describe("(4) the five verbs are relabelled by the column labels", () => {
  it("offers exactly the combine-view labels", () => {
    renderView();
    for (const label of [
      "Use Your edits",
      "Use On disk",
      "Keep both — Your edits first",
      "Keep both — On disk first",
      "Write custom text",
    ]) {
      expect(screen.getByRole("radio", { name: label })).toBeTruthy();
    }
    expect(screen.getAllByRole("radio")).toHaveLength(5);
  });

  it("names the two columns Your edits and On disk", () => {
    renderView();
    const region = document.querySelector("[data-dm-conflict-region]") as HTMLElement;
    expect(region.textContent).toContain("Your edits");
    expect(region.textContent).toContain("On disk");
  });
});

// ---------------------------------------------------------------------------
// (5) the Apply gate
// ---------------------------------------------------------------------------

describe("(5) Apply is impossible until every conflict is decided", () => {
  it("is disabled with nothing chosen and enabled once every conflict has a verb", () => {
    renderView({ base: MULTI_BASE, ours: MULTI_OURS, theirs: MULTI_THEIRS });
    expect(applyButton().disabled).toBe(true);
    const radios = screen.getAllByRole("radio", { name: "Use Your edits" });
    fireEvent.click(radios[0]!);
    fireEvent.click(radios[1]!);
    expect(applyButton().disabled).toBe(true);
    fireEvent.click(radios[2]!);
    expect(applyButton().disabled).toBe(false);
  });

  it("custom with empty text keeps Apply disabled until text is typed", () => {
    const { onApply } = renderView();
    fireEvent.click(screen.getByRole("radio", { name: "Write custom text" }));
    const textarea = screen.getByLabelText("Custom text (required)");
    expect(applyButton().disabled).toBe(true);

    // Whitespace is not text.
    fireEvent.change(textarea, { target: { value: "   " } });
    expect(applyButton().disabled).toBe(true);

    fireEvent.change(textarea, { target: { value: "a line I wrote" } });
    expect(applyButton().disabled).toBe(false);

    fireEvent.click(applyButton());
    expect(onApply).toHaveBeenCalledTimes(1);
    expect((onApply as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toContain(
      "a line I wrote"
    );
  });

  it("clicking a disabled Apply applies nothing", () => {
    const { onApply } = renderView();
    fireEvent.click(applyButton());
    expect(onApply).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// (6) bulk verbs
// ---------------------------------------------------------------------------

describe("(6) bulk verbs set every choice and never apply", () => {
  it("'Use your edits everywhere' decides all three conflicts", () => {
    const { onApply } = renderView({
      base: MULTI_BASE,
      ours: MULTI_OURS,
      theirs: MULTI_THEIRS,
    });
    chooseEverywhere("Use your edits everywhere");
    expect(document.body.textContent).toContain("3 of 3 decided");
    expect(applyButton().disabled).toBe(false);
    expect(onApply).not.toHaveBeenCalled();
    expect(screen.getAllByRole("radio", { name: "Use Your edits" }).every((r) =>
      (r as HTMLInputElement).checked
    )).toBe(true);
  });

  it("'Use what's on disk everywhere' overwrites earlier picks", () => {
    renderView({ base: MULTI_BASE, ours: MULTI_OURS, theirs: MULTI_THEIRS });
    fireEvent.click(screen.getAllByRole("radio", { name: "Use Your edits" })[0]!);
    chooseEverywhere("Use what's on disk everywhere");
    expect(screen.getAllByRole("radio", { name: "Use On disk" }).every((r) =>
      (r as HTMLInputElement).checked
    )).toBe(true);
  });

  it("offers no bulk verbs when nothing conflicts", () => {
    renderView({ base: CLEAN_BASE, ours: CLEAN_OURS, theirs: CLEAN_THEIRS });
    expect(screen.queryByRole("button", { name: "Use your edits everywhere" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Use what's on disk everywhere" })
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// (7) the consequence line
// ---------------------------------------------------------------------------

describe("(7) describeCombineConsequence — pure", () => {
  const TAIL =
    "The combined version replaces your edits in the editor and is saved to disk.";

  function choicesOf(...verbs: ChoiceState["verb"][]): Map<string, ChoiceState> {
    const map = new Map<string, ChoiceState>();
    verbs.forEach((verb, i) => map.set(`c${i + 1}`, { verb, customText: "" }));
    return map;
  }

  it("counts each verb over the conflict regions, plus the one-sided keeps", () => {
    const { regions } = buildThreeWayRegions(BASE, OURS, THEIRS);
    const sentence = describeCombineConsequence(choicesOf("take_ours"), regions);
    expect(sentence).toBe(
      `Your edits will be used for 1 passage; 3 other changes are kept from both sides. ${TAIL}`
    );
  });

  it("reads as the spec's example for a mixed set of choices", () => {
    const { regions } = buildThreeWayRegions(MULTI_BASE, MULTI_OURS, MULTI_THEIRS);
    const sentence = describeCombineConsequence(
      choicesOf("take_ours", "take_ours", "take_theirs"),
      regions
    );
    expect(sentence).toBe(
      `Your edits will be used for 2 passages and what's on disk for 1. ${TAIL}`
    );
  });

  it("collapses the two keep-both verbs into one count and names custom text", () => {
    const { regions } = buildThreeWayRegions(MULTI_BASE, MULTI_OURS, MULTI_THEIRS);
    const sentence = describeCombineConsequence(
      choicesOf("take_both_ours_first", "take_both_theirs_first", "custom"),
      regions
    );
    expect(sentence).toBe(
      `Both versions will be used for 2 passages and your custom text for 1. ${TAIL}`
    );
  });

  it("describes only what is settled while nothing is decided", () => {
    const { regions } = buildThreeWayRegions(BASE, OURS, THEIRS);
    expect(describeCombineConsequence(new Map(), regions)).toBe(
      `3 changes are kept from both sides. ${TAIL}`
    );
  });

  it("uses the no-conflict form, counting the changes from disk", () => {
    const { regions } = buildThreeWayRegions(CLEAN_BASE, CLEAN_OURS, CLEAN_THEIRS);
    expect(describeCombineConsequence(new Map(), regions)).toBe(
      `Your edits and 1 change from disk are combined. ${TAIL}`
    );
  });

  it("falls back to the vague form when nothing came from disk", () => {
    const { regions } = buildThreeWayRegions(
      ["a", "b"].join("\n"),
      ["a mine", "b"].join("\n"),
      ["a", "b"].join("\n")
    );
    expect(describeCombineConsequence(new Map(), regions)).toBe(
      `Your edits and what's on disk are combined. ${TAIL}`
    );
  });

  it("never claims anything is kept in history, and never says the m-word", () => {
    const { regions } = buildThreeWayRegions(MULTI_BASE, MULTI_OURS, MULTI_THEIRS);
    for (const choices of [
      new Map<string, ChoiceState>(),
      choicesOf("take_ours", "take_theirs", "custom"),
    ]) {
      expect(describeCombineConsequence(choices, regions)).not.toMatch(
        /\b(history|merge|commit|branch)\b/i
      );
    }
  });

  it("is what the footer renders, live", () => {
    renderView({ base: MULTI_BASE, ours: MULTI_OURS, theirs: MULTI_THEIRS });
    const line = document.querySelector("[data-dm-combine-consequence]") as HTMLElement;
    chooseEverywhere("Use what's on disk everywhere");
    expect(line.textContent).toBe(
      `What's on disk will be used for 3 passages. ${TAIL}`
    );
  });
});

// ---------------------------------------------------------------------------
// (8) onApply receives assembleThreeWay's output
// ---------------------------------------------------------------------------

describe("(8) onApply hands back exactly the engine's combined text", () => {
  it("matches assembleThreeWay for the chosen verbs", () => {
    const onApply = vi.fn();
    renderView({ onApply });
    fireEvent.click(screen.getByRole("radio", { name: "Keep both — On disk first" }));
    fireEvent.click(applyButton());

    const { regions } = buildThreeWayRegions(BASE, OURS, THEIRS);
    const conflictId = regions.find((r) => r.kind === "conflict")!.id as string;
    const expected = assembleThreeWay(
      regions,
      new Map([[conflictId, { verb: "take_both_theirs_first" as const, customText: "" }]])
    );

    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0]![0]).toBe(expected);
    // Both writers' one-sided lines survive — that is the point of the feature.
    expect(onApply.mock.calls[0]![0]).toContain("my edited alpha");
    expect(onApply.mock.calls[0]![0]).toContain("the agent's gamma");
    expect(onApply.mock.calls[0]![0]).toContain("tail disk");
    expect(onApply.mock.calls[0]![0]).toContain("tail mine");
  });

  it("bulk 'use what's on disk' applies the disk side of every conflict", () => {
    const onApply = vi.fn();
    renderView({ base: MULTI_BASE, ours: MULTI_OURS, theirs: MULTI_THEIRS, onApply });
    chooseEverywhere("Use what's on disk everywhere");
    fireEvent.click(applyButton());
    expect(onApply.mock.calls[0]![0]).toBe(MULTI_THEIRS);
  });
});

// ---------------------------------------------------------------------------
// (9) nothing overlaps
// ---------------------------------------------------------------------------

describe("(9) the no-overlap case", () => {
  it("states it, offers no decisions, and enables Apply immediately", () => {
    const onApply = vi.fn();
    renderView({ base: CLEAN_BASE, ours: CLEAN_OURS, theirs: CLEAN_THEIRS, onApply });

    expect(document.body.textContent).toContain(
      "No overlapping changes. Your edits and the changes on disk can be combined as they are — review, then apply."
    );
    expect(document.body.textContent).not.toContain("decided");
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    expect(applyButton().disabled).toBe(false);

    fireEvent.click(applyButton());
    expect(onApply).toHaveBeenCalledWith(
      ["head mine", "a", "b", "c", "tail from the agent"].join("\n")
    );
  });
});

// ---------------------------------------------------------------------------
// (10) leaving
// ---------------------------------------------------------------------------

describe("(10) Close and Cancel", () => {
  it("the ✕ is named for what it closes and calls onClose", () => {
    const onClose = vi.fn();
    renderView({ onClose });
    expect(screen.queryByRole("button", { name: "Close conflicts" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close compare" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Cancel calls onClose and applies nothing", () => {
    const onClose = vi.fn();
    const onApply = vi.fn();
    renderView({ onClose, onApply });
    chooseEverywhere("Use your edits everywhere");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onApply).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// (11) invariants
// ---------------------------------------------------------------------------

describe("(11) DOM invariants", () => {
  it("no git vocabulary anywhere, including with the custom textarea open", () => {
    renderView();
    fireEvent.click(screen.getByRole("radio", { name: "Write custom text" }));
    fireEvent.click(screen.getByRole("button", { name: /Unchanged — 5 lines/ }));
    for (const disclosure of screen.getAllByRole("button", {
      name: /Show common ancestor/,
    })) {
      fireEvent.click(disclosure);
    }
    expect(document.body.textContent ?? "").not.toMatch(
      /\b(commit|branch|merge|checkout|reset|rebase|oid|sha)\b/i
    );
  });

  it("renders no <time> element — the compared bytes have no honest timestamp", () => {
    renderView();
    expect(document.querySelectorAll("time")).toHaveLength(0);
  });

  it("region text is display-only: markup in the document is text, never executed", () => {
    const payload = "<script>alert(1)</script>";
    renderView({
      base: ["a", "b", "c"].join("\n"),
      ours: ["a", payload, "c"].join("\n"),
      theirs: ["a", "b other", "c"].join("\n"),
    });
    const region = document.querySelector("[data-dm-conflict-region]") as HTMLElement;
    expect(within(region).getAllByText(payload, { exact: false }).length).toBeGreaterThan(0);
    expect(document.querySelectorAll("script")).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// (12) verify follow-ups: choices never outlive their regions; a size cap
// ---------------------------------------------------------------------------

describe("(12) choices are reset when the comparison is rebuilt", () => {
  it("a decision made against one comparison is not re-keyed onto the next", () => {
    // First comparison: the conflict is on line 3; second: on line 6. Both
    // mint "c1", so a surviving choice would silently decide a passage the
    // user never saw.
    const base = ["a", "b", "c", "d", "e", "f", "g"].join("\n");
    const ours = ["a", "b", "c mine", "d", "e", "f mine", "g"].join("\n");
    const theirsA = ["a", "b", "c disk", "d", "e", "f", "g"].join("\n");
    const theirsB = ["a", "b", "c", "d", "e", "f disk", "g"].join("\n");
    const onApply = vi.fn();
    const { rerender } = render(
      <CombineView docPath={DOC_PATH} base={base} ours={ours} theirs={theirsA} onApply={onApply} onClose={vi.fn()} />
    );
    chooseEverywhere("Use what's on disk everywhere");
    expect(applyButton().disabled).toBe(false);

    rerender(
      <CombineView docPath={DOC_PATH} base={base} ours={ours} theirs={theirsB} onApply={onApply} onClose={vi.fn()} />
    );
    expect(applyButton().disabled).toBe(true);
    expect(screen.getByText("0 of 1 decided")).not.toBeNull();
    expect(document.body.textContent).not.toMatch(/will be used/);
  });
});

describe("(13) documents past the line cap are refused, not frozen", () => {
  it("says so, offers only Cancel, and never calls onApply", () => {
    const long = Array.from({ length: COMBINE_MAX_LINES + 1 }, (_, i) => `line ${i}`).join("\n");
    const { onApply, onClose } = renderView({ base: long, ours: long + "\nmine", theirs: long + "\ndisk" });
    expect(document.querySelector("[data-dm-combine-too-large]")).not.toBeNull();
    expect(document.body.textContent).toContain("too long to compare here");
    expect(screen.queryByRole("button", { name: "Apply combined version" })).toBeNull();
    expect(screen.queryByRole("button", { name: /everywhere/ })).toBeNull();
    expect(document.querySelectorAll("[data-dm-conflict-region]").length).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onApply).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(
      /\b(commit|branch|merge|checkout|reset|rebase|oid|sha)\b/i
    );
  });

  it("a document exactly at the cap still compares", () => {
    const atCap = Array.from({ length: COMBINE_MAX_LINES }, (_, i) => `line ${i}`).join("\n");
    renderView({ base: atCap, ours: atCap.replace("line 0", "line 0 mine"), theirs: atCap });
    expect(document.querySelector("[data-dm-combine-too-large]")).toBeNull();
    expect(applyButton().disabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// (14) Issue #468: no empty Unchanged box, and an append reads as an addition
// ---------------------------------------------------------------------------

describe("(14) blank unchanged runs and appends (issue #468)", () => {
  it("renders no Unchanged box for a region that is only a blank line", () => {
    // Maya's repro shape: my edit, one blank line, the agent's new paragraph.
    const base = ["# Scoped tokens", "", "Each worker writes only to its branch."].join("\n") + "\n";
    const ours = ["# Scoped tokens", "", "Each worker writes only to its branch. MAYA-LINE-2."].join("\n") + "\n";
    const theirs = base + "\nAGENT-DISK-LINE.\n";
    const regions = buildThreeWayRegions(base, ours, theirs).regions;
    // The precondition: the engine does produce a blank `same` region here.
    expect(regions.some((r) => r.kind === "same" && r.text.trim() === "")).toBe(true);

    renderView({ base, ours, theirs });
    const boxes = Array.from(document.querySelectorAll("p, button")).filter((el) =>
      (el.textContent ?? "").startsWith("Unchanged")
    );
    // One real Unchanged run (the heading), and no box for the blank line.
    expect(boxes).toHaveLength(1);
    for (const pre of Array.from(document.querySelectorAll("pre"))) {
      expect((pre.textContent ?? "").trim()).not.toBe("");
    }
  });

  it("shows an in-line append as the base plus an added tail, not a word diff", () => {
    const base = ["intro", "", "Each worker writes only to its branch.", "", "outro"].join("\n");
    const ours = ["intro", "", "Each worker writes only to its branch. MAYA-LINE-2.", "", "outro"].join("\n");
    renderView({ base, ours, theirs: base });

    const mine = card("You changed this");
    const added = mine.querySelector('[data-dm-combine-added="ours"]');
    expect(added).not.toBeNull();
    expect(added!.hasAttribute("data-dm-combine-append")).toBe(true);
    expect(added!.textContent).toBe("Each worker writes only to its branch. MAYA-LINE-2.");
    // Only the tail is marked, and nothing is struck.
    const ins = added!.querySelectorAll("ins");
    expect(ins).toHaveLength(1);
    expect(ins[0]!.textContent).toBe(" MAYA-LINE-2.");
    expect(mine.querySelectorAll("del")).toHaveLength(0);
    expect(document.body.textContent).not.toContain("Deleted in this version");
  });

  it("appendedTail — pure", () => {
    expect(appendedTail("branch.", "branch. more")).toBe(" more");
    expect(appendedTail("a\nb", "a\nb\nc")).toBe("\nc");
    expect(appendedTail("branch.", "Branch. more")).toBeNull();
    expect(appendedTail("branch.", "branch.")).toBeNull();
    expect(appendedTail("branch.", "branch.  ")).toBeNull();
    expect(appendedTail("", "new")).toBeNull();
  });
});
