// @vitest-environment jsdom
//
// ENH-3e/3f: unit tests for the floating bubble toolbar (selection-bubble.tsx).
// Builds a REAL `EditorView` (SPIKE-ER-01 — CM6 selection is driven
// imperatively under jsdom, never via the DOM Selection API), mirroring the
// `viewWith` helper in test/editor/editor-state.test.ts, and renders
// `SelectionBubble` against it via React Testing Library.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { SelectionBubble } from "../src/ui/selection-bubble";
import { cmViewAccess } from "../src/editor/cm-view-access";
import { SELECTION_SETTLE_MS } from "../src/ui/selection-settle";

/** A live, mounted `EditorView` with the given selection applied at creation
 *  — mirrors editor-state.test.ts's own `viewWith` helper. Mounted under
 *  `document.body` so `coordsAtPos`/`scrollDOM` calls resolve real DOM nodes
 *  (jsdom still can't lay out text, so `coordsAtPos` itself is expected to
 *  return null — see selection-bubble.tsx's own fallback for why that's fine). */
function viewWith(doc: string, from: number, to: number): EditorView {
  const state = EditorState.create({ doc, selection: EditorSelection.single(from, to) });
  return new EditorView({ state, parent: document.body });
}

/** Render the bubble and end the selection gesture.
 *
 *  The bubble deliberately stays hidden until the selection gesture is over
 *  (src/ui/selection-settle.ts), so a bare render shows nothing — releasing
 *  the pointer is the timer-free way to say "the drag finished". Harmless for
 *  the cases that expect no bubble: those are gated on props, not on this. */
function renderSettled(ui: Parameters<typeof render>[0]): ReturnType<typeof render> {
  const result = render(ui);
  act(() => {
    document.dispatchEvent(new Event("pointerup"));
  });
  return result;
}

afterEach(() => {
  cleanup();
});

describe("SelectionBubble visibility", () => {
  it("renders the toolbar with all 5 buttons when visible over a non-empty selection", () => {
    const view = viewWith("hello world", 0, 5);
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    const toolbar = screen.getByRole("toolbar", { name: "Text formatting" });
    expect(toolbar).not.toBeNull();
    expect(screen.getByRole("button", { name: "Bold" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Italic" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Inline code" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Link" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Comment on selection" })).not.toBeNull();
    view.destroy();
  });

  it("renders null when visible is false", () => {
    const view = viewWith("hello world", 0, 5);
    const { container } = renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={false}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    expect(container.querySelector("[data-dm-bubble-toolbar]")).toBeNull();
    view.destroy();
  });

  it("renders null when the selection is empty (from === to)", () => {
    const view = viewWith("hello world", 3, 3);
    const { container } = renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 3, to: 3 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    expect(container.querySelector("[data-dm-bubble-toolbar]")).toBeNull();
    view.destroy();
  });

  it("renders null when selection is null", () => {
    const view = viewWith("hello world", 0, 5);
    const { container } = renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={null}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    expect(container.querySelector("[data-dm-bubble-toolbar]")).toBeNull();
    view.destroy();
  });

  it("renders null when view is null", () => {
    const { container } = renderSettled(
      <SelectionBubble
        view={null}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    expect(container.querySelector("[data-dm-bubble-toolbar]")).toBeNull();
  });
});

// The behaviour these lock in is the whole point of selection-settle.ts: a
// user selects text by DRAGGING, and a bubble that appears on the first
// intermediate selection sits under the moving cursor for the rest of the
// drag.
describe("SelectionBubble waits for the selection gesture to end", () => {
  const bubbleProps = {
    selection: { from: 0, to: 5 },
    visible: true,
    onComment: () => {},
    commentDisabled: false,
  };

  it("stays hidden through a drag, however long the user pauses mid-drag, and appears on release", () => {
    vi.useFakeTimers();
    try {
      const view = viewWith("hello world", 0, 5);
      const { container } = render(<SelectionBubble view={cmViewAccess(view)} {...bubbleProps} />);
      // Press to begin a drag. This must also cancel the settle already
      // scheduled by the mount — otherwise the bubble pops up mid-drag on a
      // timer the press was supposed to have invalidated.
      act(() => {
        document.dispatchEvent(new Event("pointerdown"));
      });
      expect(container.querySelector("[data-dm-bubble-toolbar]")).toBeNull();

      // Pausing mid-drag must not summon it either — the pointer gate is not
      // a timer, so no amount of waiting shows the bubble while the button is
      // still down.
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(container.querySelector("[data-dm-bubble-toolbar]")).toBeNull();

      act(() => {
        document.dispatchEvent(new Event("pointerup"));
      });
      expect(container.querySelector("[data-dm-bubble-toolbar]")).not.toBeNull();
      view.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("appears without any pointer event once the selection settles (touch drag-handles, shift+arrow)", () => {
    vi.useFakeTimers();
    try {
      const view = viewWith("hello world", 0, 5);
      const { container } = render(<SelectionBubble view={cmViewAccess(view)} {...bubbleProps} />);
      expect(container.querySelector("[data-dm-bubble-toolbar]")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(container.querySelector("[data-dm-bubble-toolbar]")).not.toBeNull();
      view.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not blink when an unrelated control outside the prose is pressed", () => {
    // Regression: the gate listens on `document`, so before the control
    // filter, pressing ANY button elsewhere in the app (a mode toggle, a
    // panel control) read as "a new selection drag started" and the bubble
    // vanished for as long as the button was held.
    const view = viewWith("hello world", 0, 5);
    const { container } = renderSettled(<SelectionBubble view={cmViewAccess(view)} {...bubbleProps} />);
    const unrelated = document.createElement("button");
    document.body.appendChild(unrelated);
    act(() => {
      fireEvent.pointerDown(unrelated);
    });
    expect(container.querySelector("[data-dm-bubble-toolbar]")).not.toBeNull();
    unrelated.remove();
    view.destroy();
  });

  it("does not hide itself when one of its OWN buttons is pressed", () => {
    // Regression guard: the gate listens on `document`, so without the
    // popup-origin exclusion a pointerdown on Bold would unmount the toolbar
    // between pointerdown and click — the button would vanish under the
    // cursor and never fire.
    const view = viewWith("hello world", 0, 5);
    const { container } = renderSettled(<SelectionBubble view={cmViewAccess(view)} {...bubbleProps} />);
    const bold = screen.getByRole("button", { name: "Bold" });
    act(() => {
      fireEvent.pointerDown(bold);
    });
    expect(container.querySelector("[data-dm-bubble-toolbar]")).not.toBeNull();
    fireEvent.click(bold);
    expect(view.state.doc.toString()).toContain("**hello**");
    view.destroy();
  });
});

describe("SelectionBubble formatting buttons", () => {
  it("Bold wraps the selection in ** on the live view", () => {
    const view = viewWith("hello world", 0, 5); // "hello"
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Bold" }));
    expect(view.state.doc.toString()).toBe("**hello** world");
    view.destroy();
  });

  it("Italic wraps the selection in * on the live view", () => {
    const view = viewWith("hello world", 0, 5); // "hello"
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Italic" }));
    expect(view.state.doc.toString()).toBe("*hello* world");
    view.destroy();
  });

  it("Inline code wraps the selection in backticks on the live view", () => {
    const view = viewWith("hello world", 0, 5); // "hello"
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Inline code" }));
    expect(view.state.doc.toString()).toBe("`hello` world");
    view.destroy();
  });

  it("Link wraps the selection as a markdown link placeholder on the live view", () => {
    const view = viewWith("hello world", 0, 5); // "hello"
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    expect(view.state.doc.toString()).toBe("[hello](url) world");
    view.destroy();
  });
});

describe("SelectionBubble comment button", () => {
  it("calls onComment exactly once when clicked", () => {
    const view = viewWith("hello world", 0, 5);
    const onComment = vi.fn();
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={onComment}
        commentDisabled={false}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Comment on selection" }));
    expect(onComment).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("is disabled with the given title when commentDisabled is true", () => {
    const view = viewWith("hello world", 0, 5);
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={true}
        commentDisabledReason="Save your edits first to annotate"
      />
    );
    const btn = screen.getByRole("button", { name: "Comment on selection" }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("title")).toBe("Save your edits first to annotate");
    view.destroy();
  });

  it("#605: names the Comment chord in its tooltip unless a disabled reason owns it", () => {
    const view = viewWith("hello world", 0, 5);
    const { rerender } = renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
        commentShortcut="Ctrl+Alt+M"
      />
    );
    const btn = screen.getByRole("button", { name: "Comment on selection" });
    expect(btn.getAttribute("title")).toBe("Comment (Ctrl+Alt+M)");
    rerender(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={true}
        commentDisabledReason="Save your edits first to annotate"
        commentShortcut="Ctrl+Alt+M"
      />
    );
    expect(screen.getByRole("button", { name: "Comment on selection" }).getAttribute("title")).toBe(
      "Save your edits first to annotate"
    );
    view.destroy();
  });
});

describe("SelectionBubble mousedown preserves editor focus/selection", () => {
  it("every button preventDefaults on mousedown", () => {
    const view = viewWith("hello world", 0, 5);
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    for (const name of ["Bold", "Italic", "Inline code", "Link", "Comment on selection"]) {
      const btn = screen.getByRole("button", { name });
      const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      btn.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    }
    view.destroy();
  });
});

// ---------------------------------------------------------------------------
// #250 D1: Ask
// ---------------------------------------------------------------------------

describe("SelectionBubble Ask (#250)", () => {
  it("shows no Ask button when onAsk is not wired", () => {
    const view = viewWith("hello world", 0, 5);
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        commentDisabled={false}
      />
    );
    expect(screen.queryByRole("button", { name: "Ask a question about selection" })).toBeNull();
    view.destroy();
  });

  it("renders Ask beside Comment and calls onAsk", () => {
    const view = viewWith("hello world", 0, 5);
    const onAsk = vi.fn();
    const onComment = vi.fn();
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={onComment}
        onAsk={onAsk}
        commentDisabled={false}
      />
    );
    expect(screen.getByRole("button", { name: "Comment on selection" })).not.toBeNull();
    const ask = screen.getByRole("button", { name: "Ask a question about selection" });
    fireEvent.click(ask);
    expect(onAsk).toHaveBeenCalledTimes(1);
    expect(onComment).not.toHaveBeenCalled();
    view.destroy();
  });

  it("is disabled with the same reason as Comment when commenting is disabled", () => {
    const view = viewWith("hello world", 0, 5);
    const onAsk = vi.fn();
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        onAsk={onAsk}
        commentDisabled={true}
        commentDisabledReason="Save your changes first"
      />
    );
    const ask = screen.getByRole("button", { name: "Ask a question about selection" });
    expect(ask.hasAttribute("disabled")).toBe(true);
    expect(ask.getAttribute("title")).toBe("Save your changes first");
    view.destroy();
  });

  it("preserves the editor selection on mousedown (preventDefault)", () => {
    const view = viewWith("hello world", 0, 5);
    renderSettled(
      <SelectionBubble
        view={cmViewAccess(view)}
        selection={{ from: 0, to: 5 }}
        visible={true}
        onComment={() => {}}
        onAsk={() => {}}
        commentDisabled={false}
      />
    );
    const ask = screen.getByRole("button", { name: "Ask a question about selection" });
    const evt = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    ask.dispatchEvent(evt);
    expect(evt.defaultPrevented).toBe(true);
    view.destroy();
  });
});
