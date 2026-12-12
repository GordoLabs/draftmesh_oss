// @vitest-environment jsdom
//
// Component tests for WEB-012: FormReplyDialog.
//
// Tests correspond to the spec acceptance criteria:
//   1. Happy path (offline): open dialog, "mine" scope, prompt contains both
//      comments (doc / quote / note fields), Copy writes to clipboard, no
//      network request fires.
//   2. Scope toggle: "all_open" includes open+authors, excludes resolved;
//      switching back to "mine" filters to local author; body + count update.
//   3. Empty state: no in-scope comments → empty-state copy, Copy disabled,
//      no prompt body.
//   4. Clipboard fallback: writeText rejects → textarea selected + manual-copy
//      hint appears; text remains available.
//   5. Accessibility: dialog has role="dialog", aria-modal, aria-labelledby;
//      Esc closes; scope toggle is aria-pressed; copy has aria-live
//      confirmation.
//   6. Focus trap: Tab wraps inside dialog; focus restores on close.
//   7. Telemetry: open emitted on mount; scope emitted on toggle; copy
//      outcome emitted on copy. NO content in tags.
//   8. No network: assert navigator.clipboard is the ONLY output channel.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import type { Telemetry, WebTelemetryEvent, TelemetryTags, TagsFor } from "../src/connection/telemetry";
import { FormReplyDialog } from "../src/ui/form-reply-dialog";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const WS = "01WSWEB012000000000000AA";
const DOC_PATH = "plan.md";
const LOCAL_AUTHOR = "maya";

function makeComment(over?: Partial<Annotation>): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "maya",
    status: "open",
    replies: [],
    payload: { text: "This needs more detail" },
    spliceByteOffset: 0,
    anchor: "ship by Q3",
    ...over,
  };
}

// ---------------------------------------------------------------------------
// Recording telemetry stub
// ---------------------------------------------------------------------------

type RecordedEvent = { event: WebTelemetryEvent; tags: TelemetryTags | undefined };

function makeRecordingTelemetry(): { telemetry: Telemetry; events: RecordedEvent[] } {
  const events: RecordedEvent[] = [];
  const telemetry: Telemetry = {
    emit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
      events.push({ event, tags: tags as TelemetryTags | undefined });
    },
  };
  return { telemetry, events };
}

// ---------------------------------------------------------------------------
// Clipboard helpers
// ---------------------------------------------------------------------------

function stubClipboardSuccess(): void {
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
    writable: true,
    configurable: true,
  });
}

function stubClipboardFailure(): void {
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: vi.fn().mockRejectedValue(new DOMException("Permission denied", "NotAllowedError")),
    },
    writable: true,
    configurable: true,
  });
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. Happy path: open dialog, my comments, copy to clipboard, no network
// ---------------------------------------------------------------------------

describe("FormReplyDialog — happy path (mine, clipboard)", () => {
  it("renders two of Maya's open comments in the prompt textarea", async () => {
    const m1 = makeComment({ id: "c-1", anchor: "ship by Q3", payload: { text: "Why Q3?" } });
    const m2 = makeComment({ id: "c-2", anchor: "Other content", payload: { text: "Please expand" } });
    const other = makeComment({ id: "c-3", author: "alice", payload: { text: "Alice's note" } });

    render(
      <FormReplyDialog
        markers={[m1, m2, other]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const textarea = await screen.findByRole("textbox", { name: /agent handoff prompt/i });
    expect(textarea).toBeDefined();
    const value = (textarea as HTMLTextAreaElement).value;

    // Both of Maya's comments are present.
    expect(value).toContain("Why Q3?");
    expect(value).toContain("Please expand");
    expect(value).toContain("ship by Q3");
    expect(value).toContain("Other content");
    // Alice's comment is excluded (not Maya's).
    expect(value).not.toContain("Alice's note");
    // Doc path and scope label present.
    expect(value).toContain("Document: plan.md");
    expect(value).toContain("Scope: My comments");
  });

  it("Copy button writes the textarea content to the clipboard", async () => {
    stubClipboardSuccess();
    const m1 = makeComment({ id: "c-1" });

    render(
      <FormReplyDialog
        markers={[m1]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const copyBtn = await screen.findByRole("button", { name: /copy prompt/i });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1);
    const written = (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as string;
    expect(typeof written).toBe("string");
    expect(written.length).toBeGreaterThan(0);
    // The written text should match the textarea value.
    const textarea = screen.getByRole("textbox", { name: /agent handoff prompt/i });
    expect(written).toBe((textarea as HTMLTextAreaElement).value);
  });

  it("the prompt textarea is editable: a user edit persists and is exactly what Copy writes", async () => {
    stubClipboardSuccess();
    const m1 = makeComment({ id: "c-1", payload: { text: "original note" } });

    render(
      <FormReplyDialog
        markers={[m1]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const textarea = (await screen.findByRole("textbox", {
      name: /agent handoff prompt/i,
    })) as HTMLTextAreaElement;

    // Seeded with the generated prompt.
    const seeded = textarea.value;
    expect(seeded).toContain("original note");

    // The user edits the prompt: append an instruction line. The keystroke
    // must PERSIST (controlled textarea bound to draft state, not a no-op).
    const edited = seeded + "\n\nPlease prioritize the Q3 item.";
    await act(async () => {
      fireEvent.change(textarea, { target: { value: edited } });
    });

    // The edit stuck — the field did NOT revert to the seeded prompt.
    expect(textarea.value).toBe(edited);
    expect(textarea.value).toContain("Please prioritize the Q3 item.");

    // Copy writes the edited draft (user-owned), not the original generated text.
    const copyBtn = screen.getByRole("button", { name: /copy prompt/i });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    const written = (navigator.clipboard.writeText as ReturnType<typeof vi.fn>)
      .mock.calls[0]?.[0] as string;
    expect(written).toBe(edited);
    expect(written).toContain("Please prioritize the Q3 item.");
  });

  it("re-seeds the prompt when scope changes, discarding the prior draft", async () => {
    const maya = makeComment({ id: "c-1", author: "maya", payload: { text: "Maya note" } });
    const alice = makeComment({ id: "c-2", author: "alice", payload: { text: "Alice note" } });

    render(
      <FormReplyDialog
        markers={[maya, alice]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const textarea = (await screen.findByRole("textbox", {
      name: /agent handoff prompt/i,
    })) as HTMLTextAreaElement;

    // Edit the "mine"-scope draft.
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "scratch edit" } });
    });
    expect(textarea.value).toBe("scratch edit");

    // Switching scope regenerates from current state — the draft is re-seeded
    // to the new generated prompt, not the stale "scratch edit".
    const allOpenBtn = screen.getByRole("button", { name: /all open comments/i });
    await act(async () => {
      fireEvent.click(allOpenBtn);
    });

    const after = screen.getByRole("textbox", {
      name: /agent handoff prompt/i,
    }) as HTMLTextAreaElement;
    expect(after.value).not.toBe("scratch edit");
    expect(after.value).toContain("Maya note");
    expect(after.value).toContain("Alice note");
  });

  it("shows aria-live confirmation after successful copy", async () => {
    stubClipboardSuccess();
    const m1 = makeComment({ id: "c-1" });

    render(
      <FormReplyDialog
        markers={[m1]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const copyBtn = await screen.findByRole("button", { name: /copy prompt/i });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    // Confirmation appears (aria-live region content).
    await waitFor(() => {
      expect(screen.getByText(/copied to clipboard/i)).toBeDefined();
    });
  });

  it("makes NO network request when Copy is clicked", async () => {
    stubClipboardSuccess();
    // Spy on fetch to assert it is never called.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const m1 = makeComment({ id: "c-1" });

    render(
      <FormReplyDialog
        markers={[m1]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const copyBtn = await screen.findByRole("button", { name: /copy prompt/i });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("is the clipboard surface only: no Send to agent row and no agent picker", async () => {
    render(
      <FormReplyDialog
        markers={[makeComment({ id: "c-1" })]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    await screen.findByRole("button", { name: /copy prompt/i });
    expect(screen.queryByText(/send to agent/i)).toBeNull();
    expect(screen.queryByRole("combobox", { name: /agent to send/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^send$/i })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. Scope toggle
// ---------------------------------------------------------------------------

describe("FormReplyDialog — scope toggle", () => {
  it("all_open includes every open comment with author, excludes resolved", async () => {
    const maya = makeComment({ id: "c-1", author: "maya", status: "open", anchor: "section A", payload: { text: "Maya's note" } });
    const alice = makeComment({ id: "c-2", author: "alice", status: "open", anchor: "section B", payload: { text: "Alice's note" } });
    const resolved = makeComment({ id: "c-3", author: "maya", status: "resolved", anchor: "section C", payload: { text: "Resolved note" } });

    render(
      <FormReplyDialog
        markers={[maya, alice, resolved]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    // Switch to "All open comments".
    const allOpenBtn = await screen.findByRole("button", { name: /all open comments/i });
    await act(async () => {
      fireEvent.click(allOpenBtn);
    });

    const textarea = screen.getByRole("textbox", { name: /agent handoff prompt/i });
    const value = (textarea as HTMLTextAreaElement).value;

    expect(value).toContain("Maya's note");
    expect(value).toContain("Alice's note");
    expect(value).not.toContain("Resolved note");
    // Author is shown in all_open scope.
    expect(value).toContain("Author: maya");
    expect(value).toContain("Author: alice");
    // Count reflects 2 open comments.
    expect(value).toContain("Comments: 2");
  });

  it("switching back to 'mine' filters to local author only", async () => {
    const maya = makeComment({ id: "c-1", author: "maya", payload: { text: "Maya's note" } });
    const alice = makeComment({ id: "c-2", author: "alice", payload: { text: "Alice's note" } });

    render(
      <FormReplyDialog
        markers={[maya, alice]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    // Switch to all_open first.
    const allOpenBtn = await screen.findByRole("button", { name: /all open comments/i });
    await act(async () => {
      fireEvent.click(allOpenBtn);
    });

    // Switch back to mine.
    const mineBtn = screen.getByRole("button", { name: /my comments/i });
    await act(async () => {
      fireEvent.click(mineBtn);
    });

    const textarea = screen.getByRole("textbox", { name: /agent handoff prompt/i });
    const value = (textarea as HTMLTextAreaElement).value;
    expect(value).toContain("Maya's note");
    expect(value).not.toContain("Alice's note");
  });

  it("scope toggle updates the comment count display", async () => {
    const maya = makeComment({ id: "c-1", author: "maya" });
    const alice = makeComment({ id: "c-2", author: "alice" });

    render(
      <FormReplyDialog
        markers={[maya, alice]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    // In "mine" scope: 1 comment (maya's only).
    await waitFor(() => {
      expect(screen.getByText(/1 comment/i)).toBeDefined();
    });

    // Switch to "all open": 2 comments.
    const allOpenBtn = screen.getByRole("button", { name: /all open comments/i });
    await act(async () => {
      fireEvent.click(allOpenBtn);
    });

    await waitFor(() => {
      expect(screen.getByText(/2 comments/i)).toBeDefined();
    });
  });

  it("scope toggle buttons use aria-pressed to indicate selected scope", async () => {
    render(
      <FormReplyDialog
        markers={[makeComment()]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const mineBtn = await screen.findByRole("button", { name: /my comments/i });
    const allOpenBtn = screen.getByRole("button", { name: /all open comments/i });

    // Default: "mine" is pressed.
    expect(mineBtn.getAttribute("aria-pressed")).toBe("true");
    expect(allOpenBtn.getAttribute("aria-pressed")).toBe("false");

    await act(async () => { fireEvent.click(allOpenBtn); });

    expect(mineBtn.getAttribute("aria-pressed")).toBe("false");
    expect(allOpenBtn.getAttribute("aria-pressed")).toBe("true");
  });
});

// ---------------------------------------------------------------------------
// 3. Empty state
// ---------------------------------------------------------------------------

describe("FormReplyDialog — empty state", () => {
  it("shows empty-state copy and disables Copy when mine has no comments", async () => {
    // No comments by maya.
    const alice = makeComment({ id: "c-2", author: "alice", payload: { text: "Alice's note" } });

    render(
      <FormReplyDialog
        markers={[alice]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    // No textarea rendered (empty state).
    expect(screen.queryByRole("textbox", { name: /agent handoff prompt/i })).toBeNull();

    // Empty state text shown — the container div has role="status".
    await waitFor(() => {
      const statusEls = screen.getAllByRole("status");
      // At least one status element contains the empty state message.
      const hasEmptyState = statusEls.some((el) =>
        (el.textContent ?? "").toLowerCase().includes("comment")
      );
      expect(hasEmptyState).toBe(true);
    });

    // Copy button is disabled.
    const copyBtn = screen.getByRole("button", { name: /copy prompt/i });
    expect(copyBtn.hasAttribute("disabled")).toBe(true);
    expect(copyBtn.getAttribute("aria-disabled")).toBe("true");
  });

  it("shows empty-state copy and disables Copy when all_open has no open comments", async () => {
    const resolved = makeComment({ id: "c-1", status: "resolved", payload: { text: "Resolved" } });

    render(
      <FormReplyDialog
        markers={[resolved]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    // Switch to all_open.
    const allOpenBtn = await screen.findByRole("button", { name: /all open comments/i });
    await act(async () => {
      fireEvent.click(allOpenBtn);
    });

    // No textarea rendered.
    expect(screen.queryByRole("textbox", { name: /agent handoff prompt/i })).toBeNull();

    // Copy disabled.
    const copyBtn = screen.getByRole("button", { name: /copy prompt/i });
    expect(copyBtn.hasAttribute("disabled")).toBe(true);
  });

  it("shows no-identity note when localAuthor is null and scope is mine", async () => {
    const m = makeComment({ author: "maya" });

    render(
      <FormReplyDialog
        markers={[m]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={null}
        onClose={vi.fn()}
      />
    );

    // Empty state should mention the need to sign in / set identity.
    await waitFor(() => {
      const body = document.body.textContent ?? "";
      expect(body).toMatch(/identity|sign in/i);
    });

    const copyBtn = screen.getByRole("button", { name: /copy prompt/i });
    expect(copyBtn.hasAttribute("disabled")).toBe(true);
  });

  it("does NOT generate an empty/garbage prompt — no textarea when empty", async () => {
    render(
      <FormReplyDialog
        markers={[]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    // No textarea — no garbage prompt.
    expect(screen.queryByRole("textbox", { name: /agent handoff prompt/i })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 4. Clipboard fallback
// ---------------------------------------------------------------------------

describe("FormReplyDialog — clipboard fallback", () => {
  it("shows manual-copy hint when clipboard.writeText rejects", async () => {
    stubClipboardFailure();
    const m = makeComment({ id: "c-1" });

    render(
      <FormReplyDialog
        markers={[m]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const copyBtn = await screen.findByRole("button", { name: /copy prompt/i });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    // Manual-copy hint appears.
    await waitFor(() => {
      const body = document.body.textContent ?? "";
      expect(body).toMatch(/clipboard unavailable|press.*⌘.*ctrl/i);
    });
  });

  it("text remains available in textarea after clipboard failure", async () => {
    stubClipboardFailure();
    const m = makeComment({ id: "c-1", payload: { text: "My important note" } });

    render(
      <FormReplyDialog
        markers={[m]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const copyBtn = await screen.findByRole("button", { name: /copy prompt/i });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    // Text is still in the textarea.
    const textarea = screen.getByRole("textbox", { name: /agent handoff prompt/i });
    expect((textarea as HTMLTextAreaElement).value).toContain("My important note");
  });

  it("does NOT silently fail — hint is visible text, not an exception", async () => {
    stubClipboardFailure();
    const m = makeComment({ id: "c-1" });

    let threw = false;
    render(
      <FormReplyDialog
        markers={[m]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    try {
      const copyBtn = await screen.findByRole("button", { name: /copy prompt/i });
      await act(async () => {
        fireEvent.click(copyBtn);
      });
    } catch {
      threw = true;
    }

    expect(threw).toBe(false);
    // Fallback hint is shown.
    await waitFor(() => {
      const body = document.body.textContent ?? "";
      expect(body).toMatch(/clipboard unavailable|press.*C/i);
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Accessibility: dialog roles + Esc close
// ---------------------------------------------------------------------------

describe("FormReplyDialog — accessibility", () => {
  it("has role=dialog with aria-modal and a labelled heading", async () => {
    render(
      <FormReplyDialog
        markers={[makeComment()]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-labelledby")).toBeTruthy();

    // Epic #406 (an owner decision, settled by the boards): the dialog is
    // titled for what it produces — "Agent handoff" — because the verb that
    // opens it is now "Copy agent handoff prompt" in the document's overflow.
    const labelId = dialog.getAttribute("aria-labelledby")!;
    const heading = document.getElementById(labelId);
    expect(heading).toBeTruthy();
    expect(heading!.textContent).toMatch(/agent handoff/i);
  });

  it("Esc key calls onClose", async () => {
    const onClose = vi.fn();
    render(
      <FormReplyDialog
        markers={[makeComment()]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={onClose}
      />
    );

    const dialog = await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("clicking outside the dialog (on the backdrop) calls onClose", async () => {
    const onClose = vi.fn();
    render(
      <FormReplyDialog
        markers={[makeComment()]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={onClose}
      />
    );

    // The backdrop is the presentation-role div that wraps the dialog.
    await screen.findByRole("dialog");
    // Click the fixed backdrop at the document body level.
    const backdrop = document.querySelector("[role=presentation]");
    expect(backdrop).toBeTruthy();
    await act(async () => {
      fireEvent.click(backdrop!);
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Close button calls onClose", async () => {
    const onClose = vi.fn();
    render(
      <FormReplyDialog
        markers={[makeComment()]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={onClose}
      />
    );

    const closeBtn = await screen.findByRole("button", { name: /close agent handoff dialog/i });
    await act(async () => {
      fireEvent.click(closeBtn);
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("empty state message is real text (not just an icon / invisible)", async () => {
    render(
      <FormReplyDialog
        markers={[]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    await waitFor(() => {
      // There should be readable text in the empty state.
      const body = document.body.textContent ?? "";
      expect(body.length).toBeGreaterThan(20);
      // No "undefined" or "null" visible.
      expect(body).not.toContain("undefined");
      expect(body).not.toContain(" null");
    });
  });
});

// ---------------------------------------------------------------------------
// 6. Focus trap
// ---------------------------------------------------------------------------

describe("FormReplyDialog — focus trap", () => {
  it("Tab key wraps focus to the last element when on the first element", async () => {
    render(
      <FormReplyDialog
        markers={[makeComment()]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    const dialog = await screen.findByRole("dialog");
    // Tab on the first focusable element.
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), textarea:not([disabled])'
      )
    );
    expect(focusable.length).toBeGreaterThan(0);
    const last = focusable[focusable.length - 1]!;
    // The dialog schedules its initial focus in a mount rAF; let that land
    // BEFORE taking focus ourselves, or (under a congested event loop) it
    // fires between focus() and the Tab below and the wrap assertion races.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });
    last.focus();

    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Tab" });
    });

    // Focus should have wrapped to the first element.
    expect(document.activeElement).toBe(focusable[0]);
  });
});

// ---------------------------------------------------------------------------
// 7. Telemetry
// ---------------------------------------------------------------------------

describe("FormReplyDialog — telemetry", () => {
  it("emits web.handoff.open on mount with ws tag", async () => {
    const { telemetry, events } = makeRecordingTelemetry();

    render(
      <FormReplyDialog
        markers={[makeComment()]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        telemetry={telemetry}
        onClose={vi.fn()}
      />
    );

    await screen.findByRole("dialog");
    const openEvents = events.filter((e) => e.event === "web.handoff.open");
    expect(openEvents).toHaveLength(1);
    expect((openEvents[0]!.tags as { ws: string }).ws).toBe(WS);
  });

  it("emits web.handoff.scope when the scope toggle is clicked", async () => {
    const { telemetry, events } = makeRecordingTelemetry();
    const m1 = makeComment({ id: "c-1", author: "maya" });
    const m2 = makeComment({ id: "c-2", author: "alice" });

    render(
      <FormReplyDialog
        markers={[m1, m2]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        telemetry={telemetry}
        onClose={vi.fn()}
      />
    );

    const allOpenBtn = await screen.findByRole("button", { name: /all open comments/i });
    await act(async () => {
      fireEvent.click(allOpenBtn);
    });

    const scopeEvents = events.filter((e) => e.event === "web.handoff.scope");
    expect(scopeEvents.length).toBeGreaterThanOrEqual(1);
    const last = scopeEvents[scopeEvents.length - 1]!.tags as { scope: string; ws: string; commentCountBucket: string };
    expect(last.scope).toBe("all_open");
    expect(last.ws).toBe(WS);
    expect(typeof last.commentCountBucket).toBe("string");
  });

  it("emits web.handoff.copy with outcome=success on successful copy", async () => {
    stubClipboardSuccess();
    const { telemetry, events } = makeRecordingTelemetry();

    render(
      <FormReplyDialog
        markers={[makeComment()]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        telemetry={telemetry}
        onClose={vi.fn()}
      />
    );

    const copyBtn = await screen.findByRole("button", { name: /copy prompt/i });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    const copyEvents = events.filter((e) => e.event === "web.handoff.copy");
    expect(copyEvents).toHaveLength(1);
    expect((copyEvents[0]!.tags as { outcome: string }).outcome).toBe("success");
  });

  it("emits web.handoff.copy with outcome=fallback on clipboard failure", async () => {
    stubClipboardFailure();
    const { telemetry, events } = makeRecordingTelemetry();

    render(
      <FormReplyDialog
        markers={[makeComment()]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        telemetry={telemetry}
        onClose={vi.fn()}
      />
    );

    const copyBtn = await screen.findByRole("button", { name: /copy prompt/i });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    const copyEvents = events.filter((e) => e.event === "web.handoff.copy");
    expect(copyEvents).toHaveLength(1);
    expect((copyEvents[0]!.tags as { outcome: string }).outcome).toBe("fallback");
  });

  it("telemetry tags contain NO comment text or prompt body", async () => {
    const { telemetry, events } = makeRecordingTelemetry();
    const sensitiveText = "very sensitive comment content that must not leak";

    render(
      <FormReplyDialog
        markers={[makeComment({ payload: { text: sensitiveText } })]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        telemetry={telemetry}
        onClose={vi.fn()}
      />
    );

    await screen.findByRole("dialog");

    // Inspect all emitted tag values — none should contain the sensitive text.
    for (const recorded of events) {
      if (recorded.tags) {
        const tagJson = JSON.stringify(recorded.tags);
        expect(tagJson).not.toContain(sensitiveText);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 8. No network
// ---------------------------------------------------------------------------

describe("FormReplyDialog — no network", () => {
  it("mounting and using the dialog never calls fetch", async () => {
    stubClipboardSuccess();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}"));
    const m = makeComment({ id: "c-1" });

    render(
      <FormReplyDialog
        markers={[m]}
        docPath={DOC_PATH}
        ws={WS}
        localAuthor={LOCAL_AUTHOR}
        onClose={vi.fn()}
      />
    );

    // Toggle scope.
    const allOpenBtn = await screen.findByRole("button", { name: /all open comments/i });
    await act(async () => {
      fireEvent.click(allOpenBtn);
    });

    // Click copy.
    const mineBtn = screen.getByRole("button", { name: /my comments/i });
    await act(async () => { fireEvent.click(mineBtn); });

    const copyBtn = screen.getByRole("button", { name: /copy prompt/i });
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// 9. IDENT-004: principalId-first scope filtering and empty/degraded states
// ---------------------------------------------------------------------------

describe("FormReplyDialog — IDENT-004 principalId-first filtering", () => {
  it("filters 'mine' by currentPrincipal.principalId when provided", async () => {
    const principal = {
      principalId: "p-maya",
      displayName: "maya",
      email: null,
      principalKind: "user" as const,
    };
    const ownComment = makeComment({
      id: "c-own",
      principalId: "p-maya",
      author: "maya",
      payload: { text: "Maya's own comment" },
    });
    const otherComment = makeComment({
      id: "c-other",
      principalId: "p-alice",
      author: "alice",
      payload: { text: "Alice's comment" },
    });

    render(
      <FormReplyDialog
        markers={[ownComment, otherComment]}
        docPath={DOC_PATH}
        ws={WS}
        currentPrincipal={principal}
        onClose={vi.fn()}
      />
    );

    const textarea = await screen.findByRole("textbox", { name: /agent handoff prompt/i });
    const value = (textarea as HTMLTextAreaElement).value;
    expect(value).toContain("Maya's own comment");
    expect(value).not.toContain("Alice's comment");
  });

  it("principalId beats name collision: same author string, different principalId", async () => {
    const principal = {
      principalId: "p-maya-real",
      displayName: "maya",
      email: null,
      principalKind: "user" as const,
    };
    // Both markers have author="maya" but only one has the real principalId
    const realComment = makeComment({
      id: "c-real",
      principalId: "p-maya-real",
      author: "maya",
      payload: { text: "My real comment" },
    });
    const collisionComment = makeComment({
      id: "c-collision",
      principalId: "p-imposter",
      author: "maya",              // same display name, different principal
      payload: { text: "Imposter comment" },
    });

    render(
      <FormReplyDialog
        markers={[realComment, collisionComment]}
        docPath={DOC_PATH}
        ws={WS}
        currentPrincipal={principal}
        onClose={vi.fn()}
      />
    );

    const textarea = await screen.findByRole("textbox", { name: /agent handoff prompt/i });
    const value = (textarea as HTMLTextAreaElement).value;
    expect(value).toContain("My real comment");
    expect(value).not.toContain("Imposter comment");
  });

  it("honest empty state: principal exists but no matching open comments", async () => {
    const principal = {
      principalId: "p-maya",
      displayName: "maya",
      email: null,
      principalKind: "user" as const,
    };
    // Alice's comment only — maya has nothing
    const aliceComment = makeComment({
      id: "c-alice",
      principalId: "p-alice",
      author: "alice",
    });

    render(
      <FormReplyDialog
        markers={[aliceComment]}
        docPath={DOC_PATH}
        ws={WS}
        currentPrincipal={principal}
        onClose={vi.fn()}
      />
    );

    // No textarea — empty scope.
    expect(screen.queryByRole("textbox", { name: /agent handoff prompt/i })).toBeNull();

    // Empty state text is visible, has aria-live, mentions "comments".
    await waitFor(() => {
      const statusEls = screen.getAllByRole("status");
      const hasEmptyText = statusEls.some((el) =>
        (el.textContent ?? "").toLowerCase().includes("comment")
      );
      expect(hasEmptyText).toBe(true);
    });

    // The empty state container has aria-live="polite".
    const statusEls = screen.getAllByRole("status");
    const emptyContainer = statusEls.find((el) =>
      (el.textContent ?? "").toLowerCase().includes("no open comments") ||
      (el.textContent ?? "").toLowerCase().includes("no comments in scope")
    );
    expect(emptyContainer?.getAttribute("aria-live")).toBe("polite");

    // Copy button is disabled.
    const copyBtn = screen.getByRole("button", { name: /copy prompt/i });
    expect(copyBtn.hasAttribute("disabled")).toBe(true);
  });

  it("degraded no-identity state: currentPrincipal null and no localAuthor — shows explained message", async () => {
    const m = makeComment({ author: "maya" });

    render(
      <FormReplyDialog
        markers={[m]}
        docPath={DOC_PATH}
        ws={WS}
        currentPrincipal={null}
        // No localAuthor either — truly no identity
        onClose={vi.fn()}
      />
    );

    // Shows the "identity needed" explanation, not a silently empty list.
    await waitFor(() => {
      const body = document.body.textContent ?? "";
      expect(body).toMatch(/identity|sign in/i);
    });

    // Copy is disabled — never returns everything when identity is missing.
    const copyBtn = screen.getByRole("button", { name: /copy prompt/i });
    expect(copyBtn.hasAttribute("disabled")).toBe(true);

    // Textarea must NOT appear — we don't accidentally show all comments.
    expect(screen.queryByRole("textbox", { name: /agent handoff prompt/i })).toBeNull();
  });

  it("degraded state: no identity at all — scope 'mine' returns nothing, not everything", () => {
    // When both currentPrincipal and localAuthor are absent, scope "mine" → empty.
    render(
      <FormReplyDialog
        markers={[makeComment({ author: "maya", status: "open" })]}
        docPath={DOC_PATH}
        ws={WS}
        // no currentPrincipal, no localAuthor
        onClose={vi.fn()}
      />
    );

    // No textarea — filtering returned nothing (not everything).
    expect(screen.queryByRole("textbox", { name: /agent handoff prompt/i })).toBeNull();
  });
});
