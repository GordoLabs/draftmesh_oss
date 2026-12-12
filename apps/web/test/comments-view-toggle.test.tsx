// @vitest-environment jsdom
//
// Unit tests for the Comments panel's layout control in isolation.
//
// REWRITTEN for epic #406. This file used to assert a permanently-drawn text
// button reading "View: List" that flipped to "View: In-place" — a visible
// word for a choice almost nobody changes, at the top of the panel where the
// panel's own business belongs. The board demotes it to a "⋯" at the right of
// the filter-chip row holding two menu items with the current one ticked.
// Those old ACs describe a control that no longer exists, so they are gone
// rather than kept alive beside the new ones; what SURVIVED the move is
// asserted here in its new form:
//
//   * the `data-dm-comments-view-toggle` hook (document-view-html-format.test
//     asserts the control's absence for an HTML document by that attribute —
//     the affordance moved, it did not change identity);
//   * the accessible name for the control ("Comment layout");
//   * which mode is current, now `aria-checked` on a `menuitemradio` rather
//     than `aria-pressed` on a toggle;
//   * "In place unavailable" saying WHY, which is the half of the old
//     aria-disabled behaviour worth keeping;
//   * the polite announcement of the RENDERED mode, so an auto-fallback to
//     List is still spoken.
//
// Does NOT import the full App — component-level isolation only.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommentsLayoutMenu,
  IN_PLACE_UNAVAILABLE_REASON,
} from "../src/ui/comments-view-toggle";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** The "⋯" trigger. Queried by its accessible name, which is the contract. */
function trigger(): HTMLElement {
  return screen.getByRole("button", { name: "Comment layout" });
}

function openMenu(): HTMLElement {
  fireEvent.click(trigger());
  return screen.getByRole("menu", { name: "Comment layout" });
}

// ---------------------------------------------------------------------------
// The trigger
// ---------------------------------------------------------------------------

describe("CommentsLayoutMenu: the trigger", () => {
  it("keeps the data-dm-comments-view-toggle hook the host gates on", () => {
    render(<CommentsLayoutMenu mode="list" onChange={vi.fn()} />);
    expect(document.querySelector("[data-dm-comments-view-toggle]")).toBe(trigger());
  });

  it("is a real button naming itself, with no menu open until it is pressed", () => {
    render(<CommentsLayoutMenu mode="list" onChange={vi.fn()} />);
    const btn = trigger();
    expect(btn.tagName).toBe("BUTTON");
    expect(btn.getAttribute("aria-haspopup")).toBe("menu");
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("opens and closes on repeated presses, flipping aria-expanded", () => {
    render(<CommentsLayoutMenu mode="list" onChange={vi.fn()} />);
    openMenu();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(trigger());
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });
});

// ---------------------------------------------------------------------------
// Which mode is current
// ---------------------------------------------------------------------------

describe("CommentsLayoutMenu: the current mode is ticked", () => {
  it("marks List checked in list mode and In place unchecked", () => {
    render(<CommentsLayoutMenu mode="list" onChange={vi.fn()} />);
    const menu = openMenu();
    expect(within(menu).getByRole("menuitemradio", { name: "List" }).getAttribute("aria-checked")).toBe("true");
    expect(
      within(menu).getByRole("menuitemradio", { name: "In place" }).getAttribute("aria-checked")
    ).toBe("false");
  });

  it("marks In place checked in inplace mode", () => {
    render(<CommentsLayoutMenu mode="inplace" onChange={vi.fn()} />);
    const menu = openMenu();
    expect(
      within(menu).getByRole("menuitemradio", { name: "In place" }).getAttribute("aria-checked")
    ).toBe("true");
    expect(within(menu).getByRole("menuitemradio", { name: "List" }).getAttribute("aria-checked")).toBe("false");
  });
});

// ---------------------------------------------------------------------------
// Picking a mode
// ---------------------------------------------------------------------------

describe("CommentsLayoutMenu: picking a mode", () => {
  it("picking the OTHER mode calls onChange with it and closes the menu", () => {
    const onChange = vi.fn();
    render(<CommentsLayoutMenu mode="list" onChange={onChange} />);
    fireEvent.click(within(openMenu()).getByRole("menuitemradio", { name: "In place" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("inplace");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("picking the CURRENT mode is a no-op write — it only closes", () => {
    // Re-selecting what is already selected must not push a redundant change
    // through the host's mode store, which persists it per document.
    const onChange = vi.fn();
    render(<CommentsLayoutMenu mode="list" onChange={onChange} />);
    fireEvent.click(within(openMenu()).getByRole("menuitemradio", { name: "List" }));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("switching back from In place to List works the same way", () => {
    const onChange = vi.fn();
    render(<CommentsLayoutMenu mode="inplace" onChange={onChange} />);
    fireEvent.click(within(openMenu()).getByRole("menuitemradio", { name: "List" }));
    expect(onChange).toHaveBeenCalledWith("list");
  });
});

// ---------------------------------------------------------------------------
// In place unavailable — omitted, and SAID
// ---------------------------------------------------------------------------

describe("CommentsLayoutMenu: In place unavailable", () => {
  it("omits the In place row from list mode and explains why", () => {
    // ADR-007: never render a dead control. The old button stayed focusable
    // while aria-disabled so a screen-reader user could hear the reason; the
    // menu prints that reason for everyone instead.
    render(<CommentsLayoutMenu mode="list" onChange={vi.fn()} disabled />);
    const menu = openMenu();
    expect(within(menu).queryByRole("menuitemradio", { name: "In place" })).toBeNull();
    expect(
      menu.querySelector("[data-dm-comments-layout-unavailable]")?.textContent
    ).toBe(IN_PLACE_UNAVAILABLE_REASON);
  });

  it("still offers List as the way BACK when the viewer is already in place", () => {
    // A narrow pane must never strand a reader in the margin.
    const onChange = vi.fn();
    render(<CommentsLayoutMenu mode="inplace" onChange={onChange} disabled />);
    const menu = openMenu();
    expect(within(menu).getByRole("menuitemradio", { name: "In place" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "List" }));
    expect(onChange).toHaveBeenCalledWith("list");
  });

  it("offers both rows when nothing is unavailable", () => {
    render(<CommentsLayoutMenu mode="list" onChange={vi.fn()} />);
    const menu = openMenu();
    expect(within(menu).getAllByRole("menuitemradio")).toHaveLength(2);
    expect(menu.querySelector("[data-dm-comments-layout-unavailable]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Dismissal
// ---------------------------------------------------------------------------

describe("CommentsLayoutMenu: dismissal", () => {
  it("Escape closes the menu and does not bubble to the document view", () => {
    // The document view binds Escape for its own dismissals; a menu must not
    // close two things at once.
    const onDocEscape = vi.fn();
    document.addEventListener("keydown", onDocEscape);
    try {
      render(<CommentsLayoutMenu mode="list" onChange={vi.fn()} />);
      const menu = openMenu();
      fireEvent.keyDown(menu, { key: "Escape" });
      expect(screen.queryByRole("menu")).toBeNull();
      expect(onDocEscape).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("keydown", onDocEscape);
    }
  });

  it("a mousedown outside closes it", () => {
    render(<CommentsLayoutMenu mode="list" onChange={vi.fn()} />);
    openMenu();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The rendered mode is announced (unchanged AC, new home)
// ---------------------------------------------------------------------------

describe("CommentsLayoutMenu: the rendered mode is announced", () => {
  it("renders a polite live region naming the current (List) mode", () => {
    render(<CommentsLayoutMenu mode="list" onChange={vi.fn()} />);
    const live = screen.getByRole("status");
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.textContent).toContain("List");
  });

  it("reflects In-place, and stays neutral (never an error) on a fallback to List", () => {
    const { rerender } = render(<CommentsLayoutMenu mode="inplace" onChange={vi.fn()} />);
    expect(screen.getByRole("status").textContent).toContain("In-place");

    // The pane narrowed and the host fell the effective mode back to List.
    rerender(<CommentsLayoutMenu mode="list" onChange={vi.fn()} disabled />);
    const live = screen.getByRole("status");
    expect(live.textContent).toContain("List");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
