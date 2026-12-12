// @vitest-environment jsdom
//
// Unit tests for the in-app user guide (HelpPanel) and its Settings entry.
//
// Covered:
//   1. The panel renders the topic nav and the first topic's content.
//   2. Clicking a topic switches the rendered content and marks it current.
//   3. Escape and the Close button call onClose.
//   4. SettingsMenu offers "Help & user guide…" and opens the panel from it.
//   5. The guide is text only: no topic carries an image.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HELP_TOPICS } from "../src/help";
import { HelpPanel } from "../src/ui/help-panel";
import { SettingsMenu } from "../src/ui/settings-menu";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("HelpPanel", () => {
  it("renders the topic nav and the first topic's content", () => {
    render(<HelpPanel onClose={() => {}} />);

    expect(screen.getByRole("dialog", { name: "Help & user guide" })).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Help topics" });
    for (const topic of HELP_TOPICS) {
      expect(nav.textContent).toContain(topic.title);
    }
    // First topic is shown by default.
    expect(screen.getByRole("heading", { level: 1, name: "Getting started" })).toBeTruthy();
  });

  it("the topic nav ends with the support contact as a mailto", () => {
    render(<HelpPanel onClose={() => {}} />);

    const nav = screen.getByRole("navigation", { name: "Help topics" });
    expect(nav.textContent).toContain("Guide doesn't cover it?");
    const link = screen.getByRole("link", { name: /email support@draftmesh\.com/i });
    expect(link.getAttribute("href")).toBe("mailto:support@draftmesh.com");
    expect(nav.contains(link)).toBe(true);
  });

  it("shows the connected build in the guide footer when known", () => {
    render(<HelpPanel buildLabel="0.3.11+abcdef01" onClose={() => {}} />);
    expect(screen.getByTestId("help-build").textContent).toBe("DraftMesh 0.3.11+abcdef01");
  });

  it("switches content when a topic is clicked and marks it current", () => {
    render(<HelpPanel onClose={() => {}} />);

    const target = screen.getByRole("button", { name: "Agents" });
    fireEvent.click(target);

    expect(target.getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("heading", { level: 1, name: "Agents" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1, name: "Getting started" })).toBeNull();
  });

  it("renders the name placeholders in Comments & review", () => {
    render(<HelpPanel initialTopicId="comments-and-review" onClose={() => {}} />);

    const dialog = screen.getByRole("dialog", { name: "Help & user guide" });
    expect(within(dialog).getByText("Answered by <name>").tagName).toBe("STRONG");
    expect(within(dialog).getByText("Re-send to <name>").tagName).toBe("STRONG");
  });

  // A HelpLink opens the guide BY ID. The named topic is what renders, and an
  // id nobody recognizes (a retired one included) still lands on a readable
  // guide rather than a blank pane.
  it("opens at initialTopicId when one is given", () => {
    render(<HelpPanel initialTopicId="roles-and-policy" onClose={() => {}} />);

    expect(
      screen.getByRole("heading", { level: 1, name: "People, roles and policy" })
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "People, roles and policy" }).getAttribute("aria-current")
    ).toBe("page");
    expect(screen.queryByRole("heading", { level: 1, name: "Getting started" })).toBeNull();
  });

  it("falls back to the first topic for a retired topic id", () => {
    render(<HelpPanel initialTopicId="administration" onClose={() => {}} />);

    expect(screen.getByRole("heading", { level: 1, name: "Getting started" })).toBeTruthy();
  });

  it("falls back to the first topic for an unknown initialTopicId", () => {
    render(<HelpPanel initialTopicId="no-such-topic" onClose={() => {}} />);

    expect(screen.getByRole("heading", { level: 1, name: "Getting started" })).toBeTruthy();
  });

  it("still opens on the first topic when no initialTopicId is given", () => {
    render(<HelpPanel onClose={() => {}} />);

    expect(screen.getByRole("heading", { level: 1, name: "Getting started" })).toBeTruthy();
  });

  it("closes on Escape and on the Close button", () => {
    const onClose = vi.fn();
    render(<HelpPanel onClose={onClose} />);

    fireEvent.keyDown(screen.getByRole("dialog", { name: "Help & user guide" }), {
      key: "Escape",
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  // -------------------------------------------------------------------------
  // Epic #406 Phase 3 (A1) — the guide paints ABOVE the modal that opened it
  // -------------------------------------------------------------------------
  //
  // The guide is rendered from SettingsMenu, which lives inside the shell's
  // <header>. Every other modal is either a later sibling in <main> (the
  // New-document dialog) or portalled to <body> (ConnectAgentDialog) — so at
  // an equal z-50 the guide, opened from a HelpLink INSIDE one of them,
  // mounted underneath it: invisible, holding focus, and its backdrop ate the
  // next click, which destroyed the dialog (a typed document name with it).

  it("portals the overlay to <body>, above a later fixed z-50 modal", () => {
    // A stand-in for NewDocumentDialog: a fixed z-50 modal mounted AFTER the
    // guide in the same tree, which is exactly the losing arrangement.
    render(
      <>
        <HelpPanel onClose={() => {}} />
        <div data-testid="later-modal" className="fixed inset-0 z-50" />
      </>
    );

    const guide = screen.getByRole("dialog", { name: "Help & user guide" });
    const overlay = guide.parentElement!;

    // Portalled: a direct child of <body>, not of the render container.
    expect(overlay.parentElement).toBe(document.body);
    expect(overlay.className).toContain("z-[70]");
    expect(overlay.className).not.toContain("z-50");

    // …and therefore after the modal in document order, which is what settles
    // the paint order between two `fixed` elements of different z-index.
    const later = screen.getByTestId("later-modal");
    expect(
      later.compareDocumentPosition(overlay) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("offers no bug-report row: the guide ends with the support address only", () => {
    render(<HelpPanel onClose={() => {}} />);
    const nav = screen.getByRole("navigation", { name: "Help topics" });
    expect(nav.textContent).not.toMatch(/report a bug/i);
    expect(within(nav).getAllByRole("link")).toHaveLength(1);
  });

  it("does not let Escape leak to the surface underneath", () => {
    // A React portal still propagates SYNTHETIC events up the React tree, so
    // the guide's own stopPropagation is what stops one press from closing the
    // guide and the dialog it is floating over.
    const parentKeyDown = vi.fn();
    render(
      <div onKeyDown={parentKeyDown}>
        <HelpPanel onClose={() => {}} />
      </div>
    );

    fireEvent.keyDown(screen.getByRole("dialog", { name: "Help & user guide" }), {
      key: "Escape",
    });

    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  it("is text only: no topic carries an image, and none are bundled under public/help/", () => {
    for (const topic of HELP_TOPICS) {
      expect(topic.content, `${topic.id} has an image`).not.toMatch(/!\[[^\]]*\]\(/);
    }
    const bundled = Object.keys(import.meta.glob("../public/help/*", { query: "?url" }));
    expect(bundled).toEqual([]);
  });

  it("renders no <img> in any topic", () => {
    for (const topic of HELP_TOPICS) {
      cleanup();
      render(<HelpPanel initialTopicId={topic.id} onClose={() => {}} />);
      const dialog = screen.getByRole("dialog", { name: "Help & user guide" });
      expect(dialog.querySelectorAll("img"), topic.id).toHaveLength(0);
    }
  });
});

describe("SettingsMenu → Help & user guide", () => {
  it("offers the entry with no stores wired and opens the panel", async () => {
    render(<SettingsMenu />);

    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    fireEvent.click(screen.getByRole("button", { name: "Help & user guide" }));

    expect(await screen.findByRole("dialog", { name: "Help & user guide" })).toBeTruthy();
  });

  it("closing the panel returns to the app (panel unmounts)", async () => {
    render(<SettingsMenu />);

    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    fireEvent.click(screen.getByRole("button", { name: "Help & user guide" }));
    // The settings popover has its own "Close"; target the panel's.
    const dialog = await screen.findByRole("dialog", { name: "Help & user guide" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));

    expect(screen.queryByRole("dialog", { name: "Help & user guide" })).toBeNull();
  });
});

describe("HelpPanel — phone width", () => {
  it("stacks the topic list above the guide below sm", () => {
    render(<HelpPanel onClose={() => {}} />);
    const nav = screen.getByRole("button", { name: HELP_TOPICS[0]!.title }).closest(".w-56");
    expect(nav).not.toBeNull();
    expect(nav!.className).toContain("max-sm:w-full");
    expect(nav!.parentElement!.className).toContain("max-sm:flex-col");
  });
});
