// @vitest-environment jsdom
//
// TASK C — the comment pop-out: expand one annotation thread into a
// reading-width modal. Rendered through <AnnotationChip> (never in isolation)
// because the affordance, the open state and the focus return all live there.
//
// The pop-out portals to document.body while the chip stays mounted, so every
// query for a pop-out control is scoped with `within(dialog)` — the chip's own
// copy-link action is in the document at the same time.
//
// #406: Expand and Copy link are now MENUITEMS behind the chip's "..." button,
// not icon buttons in the chip header. Their accessible names and data hooks
// are unchanged ("Expand comment" / "Copy link to comment") — only where you
// click to reach them moved. Focus returns to the "..." button, which is the
// control that opened the dialog.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { AnnotationChip } from "../src/ui/annotation-chip";
import { CommentPopout } from "../src/ui/comment-popout";
import type { Annotation } from "@draftmesh/contracts";
import { MARKER_STAMP_FIXTURES } from "./fixtures/provenance-fixtures";
import { INSERT_6000, LONG_REASON, REPLACE } from "./fixtures/suggestion-fixtures";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const thread: Annotation = {
  type: "comment",
  id: "c-pop",
  author: "review-bot",
  principalKind: "agent",
  status: "open",
  anchor: "the retention clause",
  timestamp: "2026-08-20T10:00:00.000Z",
  replies: [
    { id: "r-1", author: "maya", text: "Agreed — see `docs/policy.md`." },
  ],
  payload: {
    text: "**Blocking:** the clause is unbounded.\n\n- narrow it to 90 days\n- cite `RETENTION_DAYS`\n",
  },
  spliceByteOffset: 12,
};

function openPopout(marker: Annotation = thread, extra: Record<string, unknown> = {}): {
  menuBtn: HTMLElement;
  dialog: HTMLElement;
} {
  render(<AnnotationChip marker={marker} {...extra} />);
  const menuBtn = screen.getByRole("button", { name: "Thread actions" });
  fireEvent.click(menuBtn);
  fireEvent.click(screen.getByRole("menuitem", { name: "Expand comment" }));
  return { menuBtn, dialog: screen.getByRole("dialog") };
}

describe("comment pop-out", () => {
  it("the menu's Expand row opens a modal dialog", () => {
    expect(screen.queryByRole("dialog")).toBeNull();
    const { dialog } = openPopout();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    // Labelled by its own heading, not by a stray aria-label.
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).toBe("dm-comment-popout-title-c-pop");
    expect(document.getElementById(labelledBy!)?.textContent).toBe("Comment");
  });

  it("renders the opening body and every reply as markdown", () => {
    const { dialog } = openPopout();
    const body = dialog.querySelector("[data-dm-popout-body]")!;
    expect(within(body as HTMLElement).getByText("Blocking:").tagName).toBe("STRONG");
    expect(within(body as HTMLElement).getAllByRole("listitem")).toHaveLength(2);

    const replyBody = dialog.querySelector("[data-dm-popout-reply-body]")!;
    expect(within(replyBody as HTMLElement).getByText("docs/policy.md").tagName).toBe("CODE");
    // Anchor snippet travels with the thread.
    expect(dialog.querySelector("[data-dm-popout-anchor]")?.textContent).toContain(
      "the retention clause"
    );
  });

  it("shows the anchor's words, not its markdown scaffolding (issue #208 part C)", () => {
    // The pop-out is a reading surface; the stored anchor stays raw source.
    const { dialog } = openPopout({
      ...thread,
      anchor: `- **R3.** Invitations <!-- @draftmesh{"type":"comment","id":"m1"} --> sent`,
    });
    const shown = dialog.querySelector("[data-dm-popout-anchor]")?.textContent ?? "";
    expect(shown).toContain("R3. Invitations sent");
    expect(shown).not.toContain("**");
    expect(shown).not.toContain("@draftmesh");
  });

  it("reads a table row-line anchor as its cells (#1294)", () => {
    const { dialog } = openPopout({ ...thread, anchor: "| Boss wall at port | 2.60 mm | | **TBD** |" });
    const shown = dialog.querySelector("[data-dm-popout-anchor]")?.textContent ?? "";
    expect(shown).toContain("Boss wall at port · 2.60 mm · TBD");
    expect(shown).not.toContain("|");
    expect(shown).not.toContain("**");
  });

  it("strips script from a pop-out body (sanitizer still applies at reading width)", () => {
    const hostile: Annotation = {
      ...thread,
      payload: { text: "before<script>alert(1)</script>after" },
      replies: [],
    };
    const { dialog } = openPopout(hostile);
    expect(dialog.querySelector("script")).toBeNull();
    expect(dialog.innerHTML).not.toContain("alert(1)");
  });

  it("Esc closes and returns focus to the control that opened it", () => {
    const { menuBtn, dialog } = openPopout();
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    // The live node, not a stale reference: assert identity against the button
    // still in the document.
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Thread actions" })
    );
    expect(document.activeElement).toBe(menuBtn);
  });

  it("Tab does not escape the dialog", () => {
    // Two focusable controls, so the wrap is OBSERVABLE (jsdom moves no focus
    // on a synthetic Tab by itself — a test with a single focusable would pass
    // even with the trap deleted).
    const { dialog } = openPopout(thread, { onCopyLink: vi.fn() });
    const copy = within(dialog).getByRole("button", { name: "Copy link to comment" });
    const close = within(dialog).getByRole("button", { name: "Close" });
    // Initial focus is Close, the LAST focusable: Tab must wrap to the first.
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(copy);
    // …and Shift+Tab off the first wraps back to the last.
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(close);
  });

  it("a click on the backdrop closes; a click inside does not", () => {
    const { dialog } = openPopout();
    fireEvent.click(dialog);
    expect(screen.queryByRole("dialog")).not.toBeNull();

    const backdrop = document.querySelector("[data-dm-comment-popout-backdrop]")!;
    fireEvent.click(backdrop);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("there is exactly one aria-modal in the document while open", () => {
    openPopout();
    expect(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).toHaveLength(1);
    // And the chip's own confirms stay INLINE — arming Resolve must not add a
    // second modal (connection-screens' global-shortcut gate counts these).
    cleanup();
    // …and a SUGGESTION pop-out, whose footer decides, keeps its Accept
    // confirm inline: arming it must not add a second modal (the
    // connection-screens global-shortcut gate counts these).
    render(
      <AnnotationChip
        marker={{ ...thread, id: "c-sug2", type: "suggestion", anchor: "old text", payload: { op: "replace", replacement: "new text" }, replies: [] }}
        onAccept={vi.fn()}
        onReject={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Show full change" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Accept suggestion" }));
    expect(within(dialog).getByText("Accept and apply?")).toBeTruthy();
    expect(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).toHaveLength(1);
  });

  it("carries the copy-link action when the chip has one, scoped to the dialog", () => {
    const onCopyLink = vi.fn();
    const { dialog } = openPopout(thread, { onCopyLink });
    // Two buttons with this name exist (chip + pop-out) — scope, then click.
    expect(dialog.querySelector("[data-dm-popout-copy-comment-link]")).not.toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy link to comment" }));
    expect(onCopyLink).toHaveBeenCalledWith("c-pop");
  });

  it("copying CLOSES the dialog, so the host's confirmation is visible", () => {
    // Review finding: the copy handler's feedback — both the "Comment link
    // copied" status and the clipboard-unavailable fallback field — is
    // rendered by document-view in the (non-portalled) document column, which
    // sits UNDER this dialog's `fixed inset-0 z-50` backdrop. With the dialog
    // left open the button looked inert on the success path and the fallback
    // URL was unreachable. Closing is what puts the user in front of it.
    const onCopyLink = vi.fn();
    const { dialog } = openPopout(thread, { onCopyLink });
    fireEvent.click(within(dialog).getByRole("button", { name: "Copy link to comment" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector("[data-dm-comment-popout-backdrop]")).toBeNull();
    // …and the chip's own "..." button takes focus back, exactly as on Esc.
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Thread actions" }));
  });

  it("omits the copy-link action when the chip has none", () => {
    const { dialog } = openPopout();
    expect(within(dialog).queryByRole("button", { name: "Copy link to comment" })).toBeNull();
  });

  it("#406: a SUGGESTION has a pop-out too, titled 'Suggestion in full'", () => {
    // It used to be the one type withheld from this surface. The chip's diff
    // is now a three-line summary, so "Show full change" has to lead
    // somewhere — and the menu's Expand reaches the same dialog.
    render(
      <AnnotationChip
        marker={{
          ...thread,
          id: "c-sug",
          type: "suggestion",
          anchor: "old",
          payload: { op: "replace", replacement: "new" },
          replies: [],
        }}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Expand comment" }));
    const dialog = screen.getByRole("dialog");
    expect(
      document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent
    ).toBe("Suggestion in full");
  });

  it("opens on a resolved thread too (reading is not gated on status or busy)", () => {
    render(<AnnotationChip marker={{ ...thread, status: "resolved" }} busy />);
    fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Expand comment" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  describe("provenance in the pop-out (#765)", () => {
    function headline(dialog: HTMLElement): HTMLElement {
      return dialog.querySelector('[aria-label="Author (display hint only)"]')!.parentElement as HTMLElement;
    }

    it("an agent stamp names the agent with the AI badge — never 'on behalf of'", () => {
      const stamp = MARKER_STAMP_FIXTURES.D1;
      const { dialog } = openPopout({
        ...thread,
        author: stamp.author as string,
        principalId: stamp.principalId as string,
        principalKind: "agent",
        replies: [],
      });
      const head = headline(dialog);
      expect(head.textContent).toContain("Claude");
      // Exactly one: the header once rendered "Claude [AI] [AI]".
      expect(within(head).getAllByText("AI")).toHaveLength(1);
      expect(within(head).queryByText("Human")).toBeNull();
      expect(dialog.textContent).not.toContain("on behalf of");
    });

    it("a guest stamp shows the guest badge exactly once", () => {
      const stamp = MARKER_STAMP_FIXTURES.G;
      const { dialog } = openPopout({
        ...thread,
        author: stamp.author as string,
        principalId: stamp.principalId as string,
        principalKind: "user",
        replies: [],
      });
      const head = headline(dialog);
      expect(head.textContent).toContain("Pat");
      expect(within(head).getAllByLabelText("guest, unverified")).toHaveLength(1);
      expect(within(head).queryByText("Human")).toBeNull();
    });

    it("an ordinary human stamp carries no kind badge, like the chip", () => {
      const { dialog } = openPopout({
        ...thread,
        author: "maya",
        principalId: "p_maya",
        principalKind: "user",
        replies: [],
      });
      const head = headline(dialog);
      expect(head.textContent).toContain("maya");
      expect(within(head).queryByText("Human")).toBeNull();
      expect(within(head).queryByText("AI")).toBeNull();
    });

    it("a stamp with no name (U) reads 'Unattributed' with no badge", () => {
      const stamp = MARKER_STAMP_FIXTURES.U;
      const { dialog } = openPopout({
        ...thread,
        author: undefined,
        principalId: stamp.principalId as string,
        // A kind with no name still earns no badge.
        principalKind: "agent",
        replies: [{ id: "r-u", author: undefined, principalId: "p_old_reply", text: "no name" }],
      } as unknown as Annotation);
      const head = headline(dialog);
      expect(head.textContent).toContain("Unattributed");
      expect(within(head).queryByText("AI")).toBeNull();
      expect(within(head).queryByText("Human")).toBeNull();
      const replies = within(dialog).getByRole("list", { name: "Replies" });
      expect(replies.textContent).toContain("Unattributed");
      expect(within(replies).queryByText("AI")).toBeNull();
      expect(within(replies).queryByText("Human")).toBeNull();
      expect(dialog.textContent).not.toMatch(/Unknown|Someone|on behalf of/);
    });
  });
});

// #762: the suggestion branch is the reason in full, then the change at the
// FULL budget with a Rendered | Source toggle in the header, over the
// unchanged decide footer. Rendered directly (not through the chip) so the
// `preferSource` default is pinned on the popout's own prop.
describe("suggestion in full (#762)", () => {
  function openSuggestion(
    marker: Annotation,
    extra: Partial<Parameters<typeof CommentPopout>[0]> = {}
  ): HTMLElement {
    render(<CommentPopout marker={marker} bodyText="" onClose={vi.fn()} {...extra} />);
    return screen.getByRole("dialog");
  }

  it("shows the reason, unclamped, before the change", () => {
    const dialog = openSuggestion(LONG_REASON);
    const note = dialog.querySelector("[data-dm-suggestion-note]") as HTMLElement;
    const change = dialog.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(note).not.toBeNull();
    expect(change).not.toBeNull();
    // All six numbered lines (a markdown list), none collapsed.
    expect(note.querySelectorAll("li")).toHaveLength(6);
    expect(note.querySelector("[data-dm-sc-collapsed]")).toBeNull();
    // Full budget: no More/Less clamp in the dialog.
    expect(within(note).queryByRole("button", { name: "More" })).toBeNull();
    expect(note.compareDocumentPosition(change) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(change.getAttribute("data-dm-sc-budget")).toBe("full");
  });

  it("defaults to Rendered, and the header toggle switches to Source with the exact bytes", () => {
    const dialog = openSuggestion(INSERT_6000);
    expect(
      document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent
    ).toBe("Suggestion in full");
    const toggle = within(dialog).getByRole("group", { name: "Change view" });
    const rendered = within(toggle).getByRole("button", { name: "Rendered" });
    const source = within(toggle).getByRole("button", { name: "Source" });
    expect(rendered.getAttribute("aria-pressed")).toBe("true");
    expect(source.getAttribute("aria-pressed")).toBe("false");
    const change = dialog.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(change.getAttribute("data-dm-sc-presentation")).toBe("rendered");
    // Rendered: the payload heading is a heading, not raw `##`.
    const ins = change.querySelector("ins") as HTMLElement;
    expect(ins.textContent).not.toContain("## 13.");

    fireEvent.click(source);
    expect(source.getAttribute("aria-pressed")).toBe("true");
    expect(rendered.getAttribute("aria-pressed")).toBe("false");
    const after = dialog.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(after.getAttribute("data-dm-sc-presentation")).toBe("source");
    const pre = after.querySelector("ins pre.dm-sc-src") as HTMLElement;
    const replacement = (INSERT_6000.payload as { replacement: string }).replacement;
    expect(pre.textContent).toBe(replacement);
    // Full budget: never clipped.
    expect(after.querySelector("[data-dm-sc-clipped]")).toBeNull();

    fireEvent.click(rendered);
    expect(
      (dialog.querySelector("[data-dm-suggestion-summary]") as HTMLElement).getAttribute(
        "data-dm-sc-presentation"
      )
    ).toBe("rendered");
  });

  it("honours preferSource: opens in Source (the document is in Code mode)", () => {
    const dialog = openSuggestion(INSERT_6000, { preferSource: true });
    expect(within(dialog).getByRole("button", { name: "Source" }).getAttribute("aria-pressed")).toBe("true");
    expect(
      (dialog.querySelector("[data-dm-suggestion-summary]") as HTMLElement).getAttribute(
        "data-dm-sc-presentation"
      )
    ).toBe("source");
  });

  it("a replace in Source keeps the exact bytes on both lanes", () => {
    const dialog = openSuggestion(REPLACE, { preferSource: true });
    const change = dialog.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(change.querySelector("del")?.getAttribute("data-dm-sc-raw")).toBe(REPLACE.anchor);
    expect(change.querySelector("ins")?.getAttribute("data-dm-sc-raw")).toBe(
      (REPLACE.payload as { replacement: string }).replacement
    );
  });

  it("keeps the decide footer, outside the scroller, with INSERT_6000", () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    const dialog = openSuggestion(INSERT_6000, { onAccept, onReject });
    const footer = dialog.querySelector("[data-dm-popout-decide-footer]") as HTMLElement;
    expect(footer).not.toBeNull();
    // A sibling of the scrolling body, never inside it.
    expect(footer.closest(".overflow-y-auto")).toBeNull();
    expect(within(footer).getByRole("button", { name: "Accept suggestion" })).toBeTruthy();
    expect(within(footer).getByRole("button", { name: "Reject suggestion" })).toBeTruthy();
    // Toggling is view state: no decide handler fires.
    fireEvent.click(within(dialog).getByRole("button", { name: "Source" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Rendered" }));
    expect(onAccept).not.toHaveBeenCalled();
    expect(onReject).not.toHaveBeenCalled();
  });

  it("#1171: Reject arms an inline reason step in the footer (still one aria-modal)", () => {
    const onReject = vi.fn();
    const onClose = vi.fn();
    const dialog = openSuggestion(INSERT_6000, { onAccept: vi.fn(), onReject, onClose });
    const footer = dialog.querySelector("[data-dm-popout-decide-footer]") as HTMLElement;
    fireEvent.click(within(footer).getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(footer.querySelector("[data-dm-popout-reject-armed]")).not.toBeNull();
    expect(within(footer).queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    const field = within(footer).getByRole("textbox", { name: "Reason for rejecting (optional)" });
    expect(document.activeElement).toBe(field);
    expect(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).toHaveLength(1);

    fireEvent.change(field, { target: { value: " Duplicates section 2 " } });
    fireEvent.click(footer.querySelector("[data-dm-reject-confirm]") as HTMLElement);
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledWith(INSERT_6000.id, "Duplicates section 2");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("#1171: a blank reason rejects with no reason; Escape in the step cancels it but keeps the dialog", () => {
    const onReject = vi.fn();
    const onClose = vi.fn();
    const dialog = openSuggestion(INSERT_6000, { onAccept: vi.fn(), onReject, onClose });
    const footer = dialog.querySelector("[data-dm-popout-decide-footer]") as HTMLElement;
    fireEvent.click(within(footer).getByRole("button", { name: "Reject suggestion" }));
    fireEvent.keyDown(within(footer).getByRole("textbox", { name: "Reason for rejecting (optional)" }), {
      key: "Escape",
    });
    // The step closed; the dialog did not.
    expect(onClose).not.toHaveBeenCalled();
    expect(footer.querySelector("[data-dm-popout-reject-armed]")).toBeNull();
    expect(onReject).not.toHaveBeenCalled();

    // Cancel also returns to the two decide buttons.
    fireEvent.click(within(footer).getByRole("button", { name: "Reject suggestion" }));
    fireEvent.click(within(footer).getByRole("button", { name: "Cancel" }));
    expect(within(footer).getByRole("button", { name: "Accept suggestion" })).toBeTruthy();

    fireEvent.click(within(footer).getByRole("button", { name: "Reject suggestion" }));
    fireEvent.click(footer.querySelector("[data-dm-reject-confirm]") as HTMLElement);
    expect(onReject.mock.calls).toEqual([[INSERT_6000.id]]);
  });

  it("#1171: the step disarms when onReject is withdrawn, so its return never steals focus", () => {
    const onReject = vi.fn();
    const editor = document.createElement("textarea");
    document.body.appendChild(editor);
    try {
      const onClose = vi.fn();
      const { rerender } = render(
        <CommentPopout
          marker={INSERT_6000}
          bodyText=""
          onClose={onClose}
          onAccept={vi.fn()}
          onReject={onReject}
        />
      );
      const footer = screen
        .getByRole("dialog")
        .querySelector("[data-dm-popout-decide-footer]") as HTMLElement;
      fireEvent.click(within(footer).getByRole("button", { name: "Reject suggestion" }));
      expect(footer.querySelector("[data-dm-popout-reject-armed]")).not.toBeNull();
      editor.focus();

      rerender(
        <CommentPopout marker={INSERT_6000} bodyText="" onClose={onClose} onAccept={vi.fn()} />
      );
      rerender(
        <CommentPopout
          marker={INSERT_6000}
          bodyText=""
          onClose={onClose}
          onAccept={vi.fn()}
          onReject={onReject}
        />
      );
      expect(document.activeElement).toBe(editor);
      expect(footer.querySelector("[data-dm-popout-reject-armed]")).toBeNull();
      expect(onReject).not.toHaveBeenCalled();
    } finally {
      editor.remove();
    }
  });

  it("a caller without decide handlers keeps the existing below-edit sentence", () => {
    const dialog = openSuggestion(INSERT_6000);
    expect(dialog.querySelector("[data-dm-popout-decide-denied]")?.textContent).toContain(
      "Only an editor can accept or reject this suggestion."
    );
  });

  it("a non-suggestion has no Change view toggle", () => {
    const { dialog } = openPopout();
    expect(within(dialog).queryByRole("group", { name: "Change view" })).toBeNull();
  });
});
