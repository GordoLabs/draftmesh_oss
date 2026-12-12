// @vitest-environment jsdom
//
// Epic #406 Phase 2 (A5): the inspector rail's TAB ROW, on its own.
//
// The rail ships a roving tabIndex — exactly one tab is in the Tab order,
// which is the correct half of the WAI-ARIA tabs pattern and useless without
// the other half: with `tabIndex={-1}` on the rest, the arrows are the ONLY
// way a keyboard reaches them, and there was no key handler at all. Every tab
// but one was unreachable without a mouse.
//
// Component-level rather than through <App>: the behaviour under test is the
// row's own, the composition is already covered by
// document-view-inspector.test.tsx, and a keyboard contract deserves a file
// that reads as one.

import { useState, type JSX } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Inspector,
  asInspectorTab,
  getRememberedInspectorTab,
  rememberInspectorTab,
  resetInspectorTabMemoryForTests,
  type InspectorTab,
  type InspectorTabSpec,
} from "../src/ui/inspector";
import { HELP_OPEN_EVENT } from "../src/ui/help-link";

const TABS: InspectorTabSpec[] = [
  { id: "comments", label: "Comments" },
  { id: "history", label: "History" },
];

/**
 * Renders the rail and re-renders it on every selection, the way the document
 * does — a tab row whose `activeTab` never moves would make "focus follows
 * selection" untestable, because the roving tabIndex would never rove.
 */
function renderRail(initial: InspectorTab = "comments"): {
  onSelectTab: ReturnType<typeof vi.fn<(tab: InspectorTab) => void>>;
} {
  const onSelectTab = vi.fn<(tab: InspectorTab) => void>();
  function Harness(): JSX.Element {
    const [active, setActive] = useState<InspectorTab>(initial);
    return (
      <Inspector
        tabs={TABS}
        activeTab={active}
        onSelectTab={(tab) => {
          onSelectTab(tab);
          setActive(tab);
        }}
      >
        <p>{active} body</p>
      </Inspector>
    );
  }
  render(<Harness />);
  return { onSelectTab };
}

function tablist(): HTMLElement {
  return screen.getByRole("tablist", { name: "Inspector" });
}

function tab(name: string): HTMLElement {
  return within(tablist()).getByRole("tab", { name });
}

function selectedTab(): string | null {
  const selected = screen
    .getAllByRole("tab")
    .find((t) => t.getAttribute("aria-selected") === "true");
  return selected?.textContent ?? null;
}

/** Press a key ON the tab row, from the tab that currently holds focus. */
function press(key: string): void {
  fireEvent.keyDown(tablist(), { key });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("the inspector tab row's keyboard", () => {
  it("ArrowRight moves to the next tab and selects it", () => {
    const { onSelectTab } = renderRail("comments");
    press("ArrowRight");

    expect(onSelectTab).toHaveBeenCalledTimes(1);
    expect(onSelectTab).toHaveBeenCalledWith("history");
    expect(selectedTab()).toBe("History");
    expect(document.activeElement).toBe(tab("History"));
  });

  it("ArrowLeft moves to the previous tab and selects it", () => {
    const { onSelectTab } = renderRail("history");
    press("ArrowLeft");

    expect(onSelectTab).toHaveBeenCalledWith("comments");
    expect(selectedTab()).toBe("Comments");
    expect(document.activeElement).toBe(tab("Comments"));
  });

  it("wraps around at both ends", () => {
    renderRail("history");
    press("ArrowRight");
    expect(selectedTab()).toBe("Comments");

    press("ArrowLeft");
    expect(selectedTab()).toBe("History");
  });

  it("Home and End go to the row's edges", () => {
    renderRail("comments");
    press("End");
    expect(selectedTab()).toBe("History");
    expect(document.activeElement).toBe(tab("History"));

    press("Home");
    expect(selectedTab()).toBe("Comments");
    expect(document.activeElement).toBe(tab("Comments"));
  });

  it("leaves every other key alone", () => {
    const { onSelectTab } = renderRail("comments");
    for (const key of ["ArrowDown", "ArrowUp", "a", "Enter", "Escape", "Tab"]) {
      press(key);
    }
    expect(onSelectTab).not.toHaveBeenCalled();
    expect(selectedTab()).toBe("Comments");
  });

  it("keeps the roving tabIndex and the aria wiring the arrows are for", () => {
    renderRail("comments");
    const inOrder = screen.getAllByRole("tab").filter((t) => t.getAttribute("tabindex") === "0");
    expect(inOrder.length).toBe(1);
    expect(inOrder[0]?.textContent).toBe("Comments");

    press("ArrowRight");

    const afterMove = screen.getAllByRole("tab").filter((t) => t.getAttribute("tabindex") === "0");
    expect(afterMove.length).toBe(1);
    expect(afterMove[0]?.textContent).toBe("History");
    // Each tab still points at the one body, and the body names the tab it is
    // showing — the arrows move the selection, they do not rewire the panel.
    expect(tab("History").getAttribute("aria-controls")).toBe("inspector-body");
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(
      "inspector-tab-history"
    );
  });

  it("does nothing on a row with a single tab — the arrow cannot move anywhere", () => {
    const onSelectTab = vi.fn<(tab: InspectorTab) => void>();
    render(
      <Inspector
        tabs={[{ id: "comments", label: "Comments" }]}
        activeTab="comments"
        onSelectTab={onSelectTab}
      >
        <p>body</p>
      </Inspector>
    );
    fireEvent.keyDown(screen.getByRole("tablist", { name: "Inspector" }), { key: "ArrowRight" });
    // The wraparound lands back on the tab that is already selected, so the
    // row must not report a selection nobody made.
    expect(onSelectTab).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Epic #406 Phase 3 — the rail deep-links to the guide
// ---------------------------------------------------------------------------

describe("Help link", () => {
  /** Capture the topic id the link asks for, not the label it renders. */
  function captureTopic(): { topics: string[]; stop: () => void } {
    const topics: string[] = [];
    const listener = (e: Event): void => {
      topics.push((e as CustomEvent<{ topicId: string }>).detail.topicId);
    };
    window.addEventListener(HELP_OPEN_EVENT, listener);
    return { topics, stop: () => window.removeEventListener(HELP_OPEN_EVENT, listener) };
  }

  function helpLink(): HTMLElement {
    return screen.getByRole("button", { name: /^Help: / });
  }

  it("is a sibling of the tablist, never a tab inside it", () => {
    renderRail();
    // A button inside `role="tablist"` is both an ARIA violation (a tablist
    // owns tabs) and a live bug — the row's arrow handler would swallow its
    // keys.
    expect(within(tablist()).queryByRole("button", { name: /^Help: / })).toBeNull();
    expect(within(tablist()).getAllByRole("tab")).toHaveLength(2);
    expect(helpLink()).toBeTruthy();
  });

  it("gives the 13px '?' a 24px hit area without a bigger visual (#778)", () => {
    renderRail();
    expect(helpLink().textContent).toBe("?");
    expect(helpLink().classList).toContain("dm-hit-target");
  });

  for (const [tabId, topicId] of [
    ["comments", "comments-and-review"],
    ["history", "history-and-search"],
  ] as const) {
    it(`asks for ${topicId} while the ${tabId} tab is active`, () => {
      const captured = captureTopic();
      try {
        renderRail(tabId);
        fireEvent.click(helpLink());
        expect(captured.topics).toEqual([topicId]);
      } finally {
        captured.stop();
      }
    });
  }

  it("follows the tab the reader moves to", () => {
    const captured = captureTopic();
    try {
      renderRail("comments");
      fireEvent.click(tab("History"));
      fireEvent.click(helpLink());
      expect(captured.topics).toEqual(["history-and-search"]);
    } finally {
      captured.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// The rail draws Comments and History only — a stale tab value is not one
// ---------------------------------------------------------------------------

describe("withdrawn tab values", () => {
  afterEach(() => {
    resetInspectorTabMemoryForTests();
  });

  it("asInspectorTab keeps comments and history and drops anything else", () => {
    expect(asInspectorTab("comments")).toBe("comments");
    expect(asInspectorTab("history")).toBe("history");
    for (const stale of ["share", "agents", "", "Comments", null, undefined, 3]) {
      expect(asInspectorTab(stale)).toBeUndefined();
    }
  });

  it("a remembered share or agents tab reads back as no memory at all", () => {
    rememberInspectorTab("01WSTABMEM00000000000000A", "a.md", "share" as unknown as InspectorTab);
    rememberInspectorTab("01WSTABMEM00000000000000A", "b.md", "agents" as unknown as InspectorTab);
    rememberInspectorTab("01WSTABMEM00000000000000A", "c.md", "history");
    expect(getRememberedInspectorTab("01WSTABMEM00000000000000A", "a.md")).toBeUndefined();
    expect(getRememberedInspectorTab("01WSTABMEM00000000000000A", "b.md")).toBeUndefined();
    expect(getRememberedInspectorTab("01WSTABMEM00000000000000A", "c.md")).toBe("history");
  });
});

describe("Inspector — phone width", () => {
  it("stacks full width below sm instead of a fixed 340px rail beside the document", () => {
    renderRail();
    const aside = document.getElementById("inspector");
    expect(aside).not.toBeNull();
    expect(aside!.className).toContain("w-[340px]");
    expect(aside!.className).toContain("max-sm:w-full");
    expect(aside!.className).toContain("max-sm:static");
  });
});
