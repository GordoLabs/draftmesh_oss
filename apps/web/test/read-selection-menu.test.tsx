// @vitest-environment jsdom
//
// #406 Phase 2 — the rendered-surface selection menu's "Selection menu" target
// state. Component-level (the popup is otherwise exercised through the
// document-view flow tests) because what matters here is local: which verbs
// appear and in what order per mode, that a capability-blocked verb is ABSENT
// while a selection-blocked one is dimmed with a VISIBLE reason, and that the
// section actions live behind the row's own "⋯".
//
// Supersedes read-selection-menu-ask.test.tsx (#250), whose Ask cases are
// carried forward below against the new rules (aria-disabled, not `disabled`).

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReadSelectionMenu } from "../src/ui/read-selection-menu";

afterEach(() => {
  cleanup();
});

const POS = { top: 10, left: 20 };

function menu(): HTMLElement {
  const el = document.querySelector("[data-dm-read-selection-menu]");
  if (el === null) throw new Error("no selection menu");
  return el as HTMLElement;
}

/** Verb-row labels, in render order (the "⋯" carries no text). */
function verbNames(): string[] {
  return Array.from(menu().querySelectorAll("button"))
    .map((b) => b.getAttribute("aria-label") ?? "")
    .filter((n) => n !== "More");
}

describe("ReadSelectionMenu: verbs, ordered by mode", () => {
  it("Suggesting leads with Suggest edit, then Comment, then Ask", () => {
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        mode="suggest"
        onComment={vi.fn()}
        onAsk={vi.fn()}
        onSuggest={vi.fn()}
        commentDisabled={false}
      />
    );
    expect(verbNames()).toEqual([
      "Suggest edit",
      "Comment on this selection",
      "Ask a question about this selection",
    ]);
  });

  it("Viewing offers Comment and Ask only — suggesting an edit is a Suggest-mode act", () => {
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        mode="view"
        onComment={vi.fn()}
        onAsk={vi.fn()}
        onSuggest={vi.fn()}
        commentDisabled={false}
      />
    );
    expect(verbNames()).toEqual(["Comment on this selection", "Ask a question about this selection"]);
  });

  it("mode edit offers Comment and Ask only", () => {
    // #605: Editing has no Suggest verb — in Edit you just edit.
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        mode="edit"
        onComment={vi.fn()}
        onAsk={vi.fn()}
        onSuggest={vi.fn()}
        commentDisabled={false}
      />
    );
    expect(verbNames()).toEqual(["Comment on this selection", "Ask a question about this selection"]);
  });

  it("the Comment button carries the shortcut in title and aria-keyshortcuts", () => {
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        mode="view"
        onComment={vi.fn()}
        onAsk={vi.fn()}
        commentDisabled={false}
        commentShortcut="⌘⌥M"
      />
    );
    const comment = within(menu()).getByRole("button", { name: "Comment on this selection" });
    expect(comment.getAttribute("title")).toBe("Comment (⌘⌥M)");
    expect(comment.getAttribute("aria-keyshortcuts")).toBe("Meta+Alt+M");
    // Ask has no chord of its own.
    const ask = within(menu()).getByRole("button", { name: "Ask a question about this selection" });
    expect(ask.getAttribute("aria-keyshortcuts")).toBeNull();
    cleanup();

    // Off a Mac, and a dimmed Comment keeps its REASON as the tooltip.
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        onComment={vi.fn()}
        commentDisabled={true}
        commentDisabledReason="Save your edits first to annotate"
        commentShortcut="Ctrl+Alt+M"
      />
    );
    const dimmed = within(menu()).getByRole("button", { name: "Comment on this selection" });
    expect(dimmed.getAttribute("title")).toBe("Save your edits first to annotate");
    expect(dimmed.getAttribute("aria-keyshortcuts")).toBe("Control+Alt+M");
  });

  it("defaults to Viewing when no mode is given", () => {
    render(
      <ReadSelectionMenu position={POS} visible={true} onComment={vi.fn()} onSuggest={vi.fn()} commentDisabled={false} />
    );
    expect(verbNames()).toEqual(["Comment on this selection"]);
  });

  it("a verb whose handler is absent does not render (absent, not greyed)", () => {
    render(<ReadSelectionMenu position={POS} visible={true} mode="suggest" onComment={vi.fn()} commentDisabled={false} />);
    expect(verbNames()).toEqual(["Comment on this selection"]);
    expect(screen.queryByRole("button", { name: "Suggest edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask a question about this selection" })).toBeNull();
  });

  it("renders nothing at all when no verb and no section action is available", () => {
    const { container } = render(<ReadSelectionMenu position={POS} visible={true} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing when only section actions are available (they have other homes)", () => {
    const { container } = render(
      <ReadSelectionMenu position={POS} visible={true} onCopyLink={vi.fn()} />
    );
    expect(container.firstChild).toBeNull();
  });

  it("calls the verb it was asked for, and preserves the native selection on mousedown", () => {
    const onAsk = vi.fn();
    const onComment = vi.fn();
    render(
      <ReadSelectionMenu position={POS} visible={true} onComment={onComment} onAsk={onAsk} commentDisabled={false} />
    );
    const ask = screen.getByRole("button", { name: "Ask a question about this selection" });
    const evt = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    ask.dispatchEvent(evt);
    expect(evt.defaultPrevented).toBe(true);

    fireEvent.click(ask);
    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(onComment).not.toHaveBeenCalled();
  });
});

describe("ReadSelectionMenu: a selection-blocked verb is dimmed with a visible reason", () => {
  it("dims via aria-disabled (not the disabled attribute) so a keyboard user can still reach it", () => {
    const onSuggest = vi.fn();
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        mode="suggest"
        onComment={vi.fn()}
        onSuggest={onSuggest}
        commentDisabled={false}
        suggestDisabled={true}
        suggestDisabledReason="Select within a single block"
      />
    );
    const suggest = screen.getByRole("button", { name: "Suggest edit" });
    expect(suggest.getAttribute("aria-disabled")).toBe("true");
    expect(suggest.hasAttribute("disabled")).toBe(false);
    fireEvent.click(suggest);
    expect(onSuggest).not.toHaveBeenCalled();
  });

  it.each([
    ["Select within a single block", "Suggest needs a selection inside a single paragraph or list item."],
    ["Selection touches a comment marker", "Suggest can't start inside another comment's text."],
    ["This content can't be quoted", "This selection can't be quoted."],
  ])("maps %s to the board's sentence in the caption line", (reason, sentence) => {
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        mode="suggest"
        onComment={vi.fn()}
        onSuggest={vi.fn()}
        commentDisabled={false}
        suggestDisabled={true}
        suggestDisabledReason={reason}
      />
    );
    const caption = menu().querySelector("[data-dm-selection-caption]");
    expect(caption).not.toBeNull();
    expect(caption!.textContent).toBe(sentence);
  });

  it("prints an already-sentence reason verbatim, and never only in title=", () => {
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        mode="suggest"
        onComment={vi.fn()}
        onSuggest={vi.fn()}
        commentDisabled={false}
        suggestDisabled={true}
        suggestDisabledReason="Finish or move past your pending edit first"
      />
    );
    const caption = menu().querySelector("[data-dm-selection-caption]");
    expect(caption!.textContent).toBe("Finish or move past your pending edit first");
    expect(screen.getByRole("button", { name: "Suggest edit" }).getAttribute("title")).toBe(
      "Finish or move past your pending edit first"
    );
  });

  it("Ask shares Comment's blocked gate and the row carries ONE caption", () => {
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        onComment={vi.fn()}
        onAsk={vi.fn()}
        commentDisabled={true}
        commentDisabledReason="Save your edits first to annotate"
      />
    );
    const ask = screen.getByRole("button", { name: "Ask a question about this selection" });
    expect(ask.getAttribute("aria-disabled")).toBe("true");
    expect(menu().querySelectorAll("[data-dm-selection-caption]")).toHaveLength(1);
    expect(menu().querySelector("[data-dm-selection-caption]")!.textContent).toBe(
      "Save your edits first to annotate"
    );
  });

  it("no caption when nothing is blocked", () => {
    render(<ReadSelectionMenu position={POS} visible={true} onComment={vi.fn()} commentDisabled={false} />);
    expect(menu().querySelector("[data-dm-selection-caption]")).toBeNull();
    expect(menu().querySelector("[data-dm-selection-notice]")).toBeNull();
  });

  it("issue #434: a click notice is announced as a status line and takes the caption's place", () => {
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        onComment={vi.fn()}
        onAsk={vi.fn()}
        commentDisabled={true}
        commentDisabledReason="Save your edits first to annotate"
        notice="Couldn't attach a comment to this selection."
      />
    );
    const notice = within(menu()).getByRole("status");
    expect(notice.textContent).toBe("Couldn't attach a comment to this selection.");
    expect(notice.hasAttribute("data-dm-selection-notice")).toBe(true);
    // ONE line under the row: the notice replaces the blocked-verb caption.
    expect(menu().querySelector("[data-dm-selection-caption]")).toBeNull();
  });
});

describe("ReadSelectionMenu: the section actions live behind ⋯", () => {
  it("hides Copy link behind the overflow, and calls it from there", () => {
    const onCopyLink = vi.fn();
    render(
      <ReadSelectionMenu
        position={POS}
        visible={true}
        onComment={vi.fn()}
        commentDisabled={false}
        onCopyLink={onCopyLink}
      />
    );
    expect(screen.queryByRole("button", { name: "Copy link to section" })).toBeNull();

    const more = screen.getByRole("button", { name: "More" });
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    fireEvent.click(more);

    const sub = screen.getByRole("menu", { name: "Section actions" });
    // Copy link is the one section action; sharing a section is cut.
    expect(within(sub).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Copy link to section",
    ]);
    fireEvent.click(within(sub).getByRole("button", { name: "Copy link to section" }));
    expect(onCopyLink).toHaveBeenCalledTimes(1);
    // Activating an item retires the submenu.
    expect(screen.queryByRole("menu", { name: "Section actions" })).toBeNull();
  });

  it("offers only the section action that is wired", () => {
    render(
      <ReadSelectionMenu position={POS} visible={true} onComment={vi.fn()} commentDisabled={false} onCopyLink={vi.fn()} />
    );
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    const sub = screen.getByRole("menu", { name: "Section actions" });
    expect(within(sub).getByRole("button", { name: "Copy link to section" })).toBeTruthy();
    expect(within(sub).queryByRole("button", { name: "Share this section" })).toBeNull();
  });

  it("omits ⋯ entirely when no section action is available", () => {
    render(<ReadSelectionMenu position={POS} visible={true} onComment={vi.fn()} commentDisabled={false} />);
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
  });

  it("Escape closes the submenu first, leaving the popup up", () => {
    const onEscape = vi.fn();
    render(
      <div onKeyDown={onEscape}>
        <ReadSelectionMenu
          position={POS}
          visible={true}
          onComment={vi.fn()}
          commentDisabled={false}
          onCopyLink={vi.fn()}
        />
      </div>
    );
    fireEvent.click(screen.getByRole("button", { name: "More" }));
    fireEvent.keyDown(menu(), { key: "Escape" });
    expect(screen.queryByRole("menu", { name: "Section actions" })).toBeNull();
    expect(menu()).toBeTruthy();
    // The press did not reach the parent, which would have dismissed the popup.
    expect(onEscape).not.toHaveBeenCalled();

    // A second press is the parent's.
    fireEvent.keyDown(menu(), { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });
});

describe("ReadSelectionMenu: visibility", () => {
  it("renders nothing without a position or while the parent's gate is closed", () => {
    const { container, rerender } = render(
      <ReadSelectionMenu position={null} visible={true} onComment={vi.fn()} commentDisabled={false} />
    );
    expect(container.firstChild).toBeNull();
    rerender(<ReadSelectionMenu position={POS} visible={false} onComment={vi.fn()} commentDisabled={false} />);
    expect(container.firstChild).toBeNull();
  });
});
