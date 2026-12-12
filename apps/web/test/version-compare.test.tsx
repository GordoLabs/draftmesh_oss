// @vitest-environment jsdom
//
// VersionCompareDialog (epic #406 Phase 2) — "vN compared with current".
//
// The load-bearing assertion here is that a line which LOST words shows those
// words as a `del`. The obvious call, `buildSideBySide("", old, current)`,
// takes conflict-diff's direct arm, where `insOnlySegments` marks insertions
// only — a deletion would render as ordinary text and the reader would never
// learn something went. The dialog therefore passes the old version as its own
// base so the three-way arm runs; these tests guard that choice, not the
// diff engine (which has its own suite).

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  VersionCompareDialog,
  changePositionLabel,
  diffChanges,
  initialChangeIndex,
  versionCompareColumnLabel,
  versionCompareTitle,
} from "../src/ui/version-compare";
import { buildSideBySide } from "../src/ui/conflict-diff";

afterEach(cleanup);

const OLD = "Theo meets DraftMesh as an MCP server.\nUnchanged line.";
const CURRENT = "Theo meets DraftMesh through the Agent Skill.\nUnchanged line.";

function renderDialog(overrides?: {
  ordinal?: number | null;
  onClose?: () => void;
  onRestore?: (() => void) | undefined;
}): { onClose: () => void } {
  const onClose = overrides?.onClose ?? vi.fn();
  render(
    <VersionCompareDialog
      versionContent={OLD}
      currentContent={CURRENT}
      ordinal={overrides?.ordinal ?? 37}
      onClose={onClose}
      onRestore={overrides === undefined ? vi.fn() : overrides.onRestore}
    />
  );
  return { onClose };
}

describe("versionCompareTitle / versionCompareColumnLabel", () => {
  it("numbers the version when the ordinal is known", () => {
    expect(versionCompareTitle(37)).toBe("v37 compared with current");
    expect(versionCompareColumnLabel(37)).toBe("v37");
  });

  it("omits the number rather than guessing when the history is incomplete", () => {
    expect(versionCompareTitle(null)).toBe("This version compared with current");
    expect(versionCompareTitle(undefined)).toBe("This version compared with current");
    expect(versionCompareColumnLabel(null)).toBe("This version");
    // Never a placeholder number.
    expect(versionCompareTitle(null)).not.toMatch(/v\d|v\?/);
  });
});

describe("VersionCompareDialog", () => {
  it("is a modal dialog titled for the version under comparison", () => {
    renderDialog();
    const dialog = screen.getByRole("dialog", { name: "v37 compared with current" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    // Both column headings name their side.
    expect(screen.getByText("v37")).toBeTruthy();
    expect(screen.getByText("Current")).toBeTruthy();
  });

  it("marks the words a changed line lost as del and the words it gained as ins", () => {
    renderDialog();
    const dels = Array.from(document.querySelectorAll("del.dm-suggest-del")).map(
      (n) => n.textContent ?? ""
    );
    const inses = Array.from(document.querySelectorAll("ins.dm-suggest-ins")).map(
      (n) => n.textContent ?? ""
    );
    // The removed clause is struck…
    expect(dels.join(" ")).toContain("as an MCP server");
    // …and the replacement is marked as an insertion.
    expect(inses.join(" ")).toContain("through the Agent Skill");
  });

  it("leaves an unchanged line unmarked on both sides", () => {
    renderDialog();
    const sameRows = document.querySelectorAll('[data-dm-compare-row="same"]');
    expect(sameRows.length).toBeGreaterThan(0);
    const text = Array.from(sameRows)
      .map((r) => r.textContent ?? "")
      .join(" ");
    expect(text).toContain("Unchanged line.");
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on the Close button", () => {
    const onClose = vi.fn();
    renderDialog({ onClose });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hands restore back to the row: it closes first, then starts the flow — never a second modal", () => {
    const onClose = vi.fn();
    const onRestore = vi.fn();
    renderDialog({ onClose, onRestore });

    fireEvent.click(screen.getByRole("button", { name: "Restore this version…" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledTimes(1);
    // Nothing in here opened another aria-modal.
    expect(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).toHaveLength(1);
  });

  it("offers no restore verb at all when restoring is not available", () => {
    renderDialog({ onRestore: undefined });
    expect(screen.queryByRole("button", { name: "Restore this version…" })).toBeNull();
  });

  it("puts initial focus inside the dialog", () => {
    renderDialog();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
  });
});

describe("VersionCompareDialog — #741 sign-off overrides", () => {
  it("custom title, labels and status render; History's defaults unchanged", () => {
    render(
      <VersionCompareDialog
        versionContent={OLD}
        currentContent={CURRENT}
        ordinal={10}
        onClose={vi.fn()}
        title="Changes since your approval of v10"
        columnLabel="v10 · you approved"
        currentLabel="v14"
        status={<span data-testid="status-line">Only the text is compared.</span>}
      />
    );
    const dlg = screen.getByRole("dialog");
    expect(screen.getByRole("heading").textContent).toBe("Changes since your approval of v10");
    expect(dlg.textContent).toContain("v10 · you approved");
    expect(dlg.textContent).toContain("v14");
    expect(dlg.textContent).not.toContain("Current");
    expect(screen.getByTestId("status-line").textContent).toBe("Only the text is compared.");
    expect(dlg.querySelector("[data-dm-compare-status]")).toBeTruthy();
    // No onRestore: no footer verb.
    expect(screen.queryByRole("button", { name: "Restore this version…" })).toBeNull();
    cleanup();

    // History's call: none of the overrides — today's strings, no status row.
    renderDialog({ ordinal: 37 });
    const hist = screen.getByRole("dialog");
    expect(screen.getByRole("heading").textContent).toBe("v37 compared with current");
    expect(hist.textContent).toContain("Current");
    expect(hist.querySelector("[data-dm-compare-status]")).toBeNull();
  });
});

describe("VersionCompareDialog — #741 D14 stepping through changes", () => {
  it("groups consecutive changed rows into one change and counts removals and additions", () => {
    const a = "one\ntwo\nthree\nfour\nfive\nsix";
    const b = "one\nTWO\nTHREE\nfour\nsix\nseven";
    const { rows } = buildSideBySide(a, a, b);
    // two+three changed together; five removed; seven added.
    expect(diffChanges(rows)).toHaveLength(3);
    expect(diffChanges(buildSideBySide(a, a, a).rows)).toHaveLength(0);
  });

  it("labels the position, and a lone change needs no stepping", () => {
    expect(changePositionLabel(0, 3)).toBe("Change 1 of 3");
    expect(changePositionLabel(0, 1)).toBe("1 change");
  });

  it("scrolls the first change into view on open, and the next one on Next change", () => {
    const scrolled: string[] = [];
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.getAttribute("data-dm-compare-change") ?? "");
    };
    try {
      render(
        <VersionCompareDialog
          versionContent={"a\nb\nc\nd\ne"}
          currentContent={"A\nb\nc\nd\nE"}
          ordinal={1}
          onClose={vi.fn()}
        />
      );
      expect(scrolled).toEqual(["0"]);
      fireEvent.click(screen.getByRole("button", { name: "Next change" }));
      expect(scrolled).toEqual(["0", "1"]);
      // Focus still starts on Close, not on a stepper button.
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
    } finally {
      Element.prototype.scrollIntoView = original;
    }
  });

  it("a single change shows its count and no Previous or Next", () => {
    renderDialog();
    expect(screen.getByRole("dialog").querySelector("[data-dm-compare-position]")?.textContent).toBe("1 change");
    expect(screen.queryByRole("button", { name: "Next change" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Previous change" })).toBeNull();
  });
});

describe("initialChangeIndex — #741 D14 opening at a comment's paragraph", () => {
  const a = "Intro.\nThe term is 3 months.\nOutro.";
  const b = "Intro now.\nThe term is 6 months.\nOutro.";
  const { rows } = buildSideBySide(a, a, b);
  const changes = diffChanges(rows);

  it("opens at the change that holds the hint", () => {
    expect(changes).toHaveLength(1);
    const many = buildSideBySide("x\n\ny\n\nThe term is 3 months.", "x\n\ny\n\nThe term is 3 months.", "X\n\ny\n\nThe term is 6 months.");
    expect(initialChangeIndex(many.rows, diffChanges(many.rows), "The term is")).toBe(1);
  });

  it("falls back to the first change when the hint is absent, blank or unmatched", () => {
    expect(initialChangeIndex(rows, changes, undefined)).toBe(0);
    expect(initialChangeIndex(rows, changes, "  ")).toBe(0);
    expect(initialChangeIndex(rows, changes, "nowhere")).toBe(0);
  });

  it("a hard-wrapped paragraph: opens at the change in the quote's paragraph even when the quote's own line is unchanged", () => {
    const before = ["Top line.", "", "The term is three", "months, and the notice", "period is 30 days.", "", "End."].join("\n");
    const after = ["Top line edited.", "", "The term is three", "months, and the notice", "period is 60 days.", "", "End."].join("\n");
    const diff = buildSideBySide(before, before, after);
    const found = diffChanges(diff.rows);
    expect(found).toHaveLength(2);
    expect(initialChangeIndex(diff.rows, found, "The term is three\nmonths")).toBe(1);
  });

  it("matches the older side when the newer no longer holds the text", () => {
    const gone = buildSideBySide("A.\n\nB.\n\nOnly before.", "A.\n\nB.\n\nOnly before.", "A!\n\nB.\n\nNow different.");
    expect(initialChangeIndex(gone.rows, diffChanges(gone.rows), "Only before")).toBe(1);
  });
});
