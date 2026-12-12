// @vitest-environment jsdom
//
// The suggestion card, rebuilt for epic #406.
//
// What changed, and why each of these cases exists:
//   - #762 (suggestion-card-anatomy-design): the card reads headline, then
//     the suggester's REASON, then the CHANGE as whole −/+ lanes (the shared
//     `SuggestionChange`, at most 6 lines, clipped lanes marked
//     `data-dm-sc-clipped`), then the actions. No separate anchor quote: the
//     anchor is inside the change. "Show full change" sits at the change's
//     foot on every suggestion, once.
//   - Accept is the card's primary (still arm→confirm: it rewrites prose) and
//     Reject (#762) is a secondary button beside it, no longer a "⋯" row.
//     #447: a stale suggestion that can only be rejected shows Reject as its
//     primary. Resolve is never offered here.
//   - #1171: every Reject control ARMS an inline reason step
//     (`RejectReasonForm`); only its "Reject suggestion" confirm fires
//     `onReject`, with the trimmed reason or none when the box is blank.
//   - the pop-out is the full change (reason + whole change + Rendered |
//     Source), with a decide footer that says in words why there are no
//     buttons when the host gave it no handlers.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { AnnotationChip } from "../src/ui/annotation-chip";
import {
  mergeWordDiff,
  suggestionBeforeAfter,
  suggestionDiffPreview,
} from "../src/ui/suggestion-diff";
import type { Annotation, PrincipalKind } from "@draftmesh/contracts";
import { MARKER_STAMP_FIXTURES, SASHA } from "./fixtures/provenance-fixtures";
import { INSERT_6000, ORPHANED, PAYLOAD_INVALID } from "./fixtures/suggestion-fixtures";
import type { MarkerStampInput } from "../src/ui/provenance";
import { tableSuggestionView } from "../src/ui/suggestion-table";
import { tableSuggestionFixture } from "./fixtures/table-suggestion-fixture";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function suggestion(over?: Partial<Annotation>): Annotation {
  return {
    type: "suggestion",
    id: "s-1",
    author: "Aria",
    principalKind: "agent",
    status: "open",
    replies: [],
    anchor: "ship by Q3",
    payload: { op: "replace", replacement: "ship by Q4" },
    spliceByteOffset: 10,
    ...over,
  };
}

function openMenu(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
  return screen.getByRole("menu", { name: "Thread actions" });
}

// ---------------------------------------------------------------------------
// The projection itself
// ---------------------------------------------------------------------------

describe("suggestion-diff projection", () => {
  it("before/after follows the op — delete empties after, insert empties before", () => {
    expect(suggestionBeforeAfter({ anchor: "a b", payload: { op: "delete" } })).toEqual({
      before: "a b",
      after: "",
      op: "delete",
    });
    expect(
      suggestionBeforeAfter({ anchor: "", payload: { op: "insert", replacement: "new" } })
    ).toEqual({ before: "", after: "new", op: "insert" });
    expect(
      suggestionBeforeAfter({ anchor: "old", payload: { op: "replace", replacement: "new" } })
    ).toEqual({ before: "old", after: "new", op: "replace" });
  });

  it("merges the two halves into one reading: shared context once, del then ins", () => {
    const segs = mergeWordDiff("the quick brown fox", "the slow brown fox");
    expect(segs.map((s) => [s.kind, s.text.trim()])).toEqual([
      ["same", "the"],
      ["del", "quick"],
      ["ins", "slow"],
      ["same", "brown fox"],
    ]);
  });

  it("keeps only the changed span plus a context window, elided on both sides", () => {
    const before =
      "Theo works alone against files on disk and never signs in and meets DraftMesh as an MCP server, and keeps every document on his own machine forever and ever.";
    const after = before.replace("as an MCP server", "through the Agent Skill");
    const segs = suggestionDiffPreview(before, after, 20);
    const text = segs.map((s) => s.text).join("");
    // The change survives…
    expect(text).toContain("as an MCP server");
    expect(text).toContain("through the Agent Skill");
    // …the far ends do not.
    expect(text).not.toContain("Theo works alone");
    expect(text).not.toContain("forever and ever");
    expect(text.startsWith("…")).toBe(true);
    expect(text.endsWith("…")).toBe(true);
    // Exactly one removed run and one inserted run, both marked.
    expect(segs.filter((s) => s.kind === "del")).toHaveLength(1);
    expect(segs.filter((s) => s.kind === "ins")).toHaveLength(1);
  });

  it("a one-sided op produces only that side's mark", () => {
    expect(suggestionDiffPreview("drop this", "", 20).map((s) => s.kind)).toEqual(["del"]);
    expect(suggestionDiffPreview("", "add this", 20).map((s) => s.kind)).toEqual(["ins"]);
  });

  it("identical before/after marks nothing", () => {
    expect(suggestionDiffPreview("same", "same", 20).every((s) => s.kind === "same")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The chip's diff box
// ---------------------------------------------------------------------------

describe("suggestion card: the change block", () => {
  it("keeps its data hooks and draws a replace as two whole lanes carrying the raw bytes", () => {
    const { container } = render(<AnnotationChip marker={suggestion()} />);
    const box = container.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(box).toBeTruthy();
    expect(box.getAttribute("data-dm-suggestion-op")).toBe("replace");
    // Whole lanes (#762), not a word-level mark of the changed span: the −
    // lane is the raw anchor and the + lane the raw replacement.
    expect(box.querySelectorAll("del")).toHaveLength(1);
    expect(box.querySelectorAll("ins")).toHaveLength(1);
    expect(box.querySelector("del")?.getAttribute("data-dm-sc-raw")).toBe("ship by Q3");
    expect(box.querySelector("ins")?.getAttribute("data-dm-sc-raw")).toBe("ship by Q4");
    // The card budget: 3 lines per lane for a replace, enforced as a CSS
    // budget — not the old `line-clamp-3` utility on the box.
    expect(box.getAttribute("style") ?? "").toContain("--dm-sc-lines: 3");
    expect(box.querySelector(".line-clamp-3")).toBeNull();
    // Short lanes are not clipped.
    expect(box.querySelector("[data-dm-sc-clipped]")).toBeNull();
  });

  it("delete shows only the removed lane; insert only the added lane, after its context row", () => {
    const { container: del } = render(
      <AnnotationChip marker={suggestion({ payload: { op: "delete" } })} />
    );
    const delBox = del.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(delBox.getAttribute("data-dm-suggestion-op")).toBe("delete");
    expect(delBox.querySelector("del")?.getAttribute("data-dm-sc-raw")).toBe("ship by Q3");
    expect(delBox.querySelector("ins")).toBeNull();
    cleanup();

    const { container: ins } = render(
      <AnnotationChip marker={suggestion({ payload: { op: "insert", replacement: " a new clause" } })} />
    );
    const insBox = ins.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(insBox.getAttribute("data-dm-suggestion-op")).toBe("insert");
    expect(insBox.querySelector("ins")?.getAttribute("data-dm-sc-raw")).toBe(" a new clause");
    expect(insBox.querySelector("del")).toBeNull();
    // An insert never strikes its anchor: it is the muted context row.
    expect(insBox.querySelector(".dm-sc-context")?.textContent).toContain("ship by Q3");
  });

  it("INSERT_6000 is clipped to the card budget and shows no raw markdown", () => {
    const { container } = render(<AnnotationChip marker={INSERT_6000} />);
    const box = container.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(box.getAttribute("style") ?? "").toContain("--dm-sc-lines: 6");
    const lane = box.querySelector("ins") as HTMLElement;
    expect(lane.hasAttribute("data-dm-sc-clipped")).toBe(true);
    // Rendered, not source: the "## 13." heading is a heading, not "##" text.
    expect(lane.textContent).not.toContain("##");
    expect(lane.textContent).not.toContain("**");
    // The raw bytes are still on the lane, whole.
    const payload = INSERT_6000.payload as { replacement: string };
    expect(lane.getAttribute("data-dm-sc-raw")).toBe(payload.replacement);
  });

  it("renders the reason (payload.text) BEFORE the change, and no reason slot without one", () => {
    const { container } = render(
      <AnnotationChip
        marker={suggestion({ payload: { op: "replace", replacement: "ship by Q4", text: "slipping a quarter" } })}
      />
    );
    const note = container.querySelector("[data-dm-suggestion-note]") as HTMLElement;
    expect(note.textContent).toContain("slipping a quarter");
    const change = container.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(note.compareDocumentPosition(change) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    cleanup();
    const { container: bare } = render(<AnnotationChip marker={suggestion()} />);
    expect(bare.querySelector("[data-dm-suggestion-note]")).toBeNull();
    cleanup();
    const { container: blank } = render(
      <AnnotationChip marker={suggestion({ payload: { op: "replace", replacement: "x", text: "   " } })} />
    );
    expect(blank.querySelector("[data-dm-suggestion-note]")).toBeNull();
  });

  it("renders NO anchor quote: the anchor is inside the change", () => {
    for (const marker of [suggestion(), suggestion({ payload: { op: "delete" } }), INSERT_6000, ORPHANED]) {
      const { container } = render(<AnnotationChip marker={marker} />);
      expect(container.querySelector("[data-dm-chip-quote]")).toBeNull();
      cleanup();
    }
  });

  it("reads headline < reason < change < actions in DOM order", () => {
    const { container } = render(
      <AnnotationChip marker={INSERT_6000} onAccept={vi.fn()} onReject={vi.fn()} />
    );
    const order = [
      container.querySelector("[data-dm-chip-headline]"),
      container.querySelector("[data-dm-suggestion-note]"),
      container.querySelector("[data-dm-suggestion-summary]"),
      screen.getByRole("button", { name: "Accept suggestion" }),
      screen.getByRole("button", { name: "Reject suggestion" }),
    ];
    for (const el of order) expect(el).not.toBeNull();
    for (let i = 1; i < order.length; i++) {
      expect(
        order[i - 1]!.compareDocumentPosition(order[i]!) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
  });

  it("draws mentions and replies AFTER the actions, so a thread never pushes the decision down", () => {
    const { container } = render(
      <AnnotationChip
        marker={suggestion({
          mentions: [{ name: "Maya", principalId: "p-maya" }],
          replies: [{ id: "r-1", author: "Maya", text: "Looks right.", timestamp: "2026-10-01T12:00:00.000Z" }],
        })}
        onAccept={vi.fn()}
        onReject={vi.fn()}
      />
    );
    const reject = screen.getByRole("button", { name: "Reject suggestion" });
    const replies = screen.getByRole("list", { name: "Replies" });
    const mentions = container.querySelector('[aria-label="Mentions"]') as HTMLElement;
    expect(reject.compareDocumentPosition(mentions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(reject.compareDocumentPosition(replies) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("offers 'Show full change' exactly once, at the change's foot, on every suggestion", () => {
    for (const marker of [suggestion(), INSERT_6000, ORPHANED, PAYLOAD_INVALID]) {
      const { container } = render(
        <AnnotationChip marker={marker} onAccept={vi.fn()} onReject={vi.fn()} />
      );
      const buttons = screen.getAllByRole("button", { name: "Show full change" });
      expect(buttons).toHaveLength(1);
      const box = container.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
      expect(box.contains(buttons[0]!)).toBe(true);
      cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Accept / Reject
// ---------------------------------------------------------------------------

describe("suggestion card: Accept is the primary, Reject a secondary on the card", () => {
  it("a decider gets Accept AND Reject as card buttons; the ⋯ holds no Reject", () => {
    const { container } = render(
      <AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={vi.fn()} />
    );
    expect(screen.getByRole("button", { name: "Accept suggestion" })).toBeTruthy();
    const reject = screen.getByRole("button", { name: "Reject suggestion" });
    // Secondary: outlined, red text — not the filled primary look.
    expect(reject.className).toContain("border-red-200");
    expect(reject.className).toContain("text-red-700");
    expect(container.querySelectorAll("[data-dm-chip-reject]")).toHaveLength(1);
    expect(
      within(openMenu()).queryByRole("menuitem", { name: "Reject suggestion" })
    ).toBeNull();
  });

  it("Accept keeps its two-step confirm ('Accept and apply?' → 'Confirm accept')", () => {
    const onAccept = vi.fn();
    render(<AnnotationChip marker={suggestion()} onAccept={onAccept} onReject={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept suggestion" }));
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.getByText("Accept and apply?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm accept" }));
    expect(onAccept).toHaveBeenCalledWith("s-1");
  });

  it("#741 D12: on a signed document Accept's confirm carries the out-of-date line", () => {
    const { unmount } = render(
      <AnnotationChip
        marker={suggestion()}
        onAccept={vi.fn()}
        onReject={vi.fn()}
        acceptStalesLine="Accepting will put 2 approvals out of date."
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Accept suggestion" }));
    expect(screen.getByText("Accepting will put 2 approvals out of date.")).toBeTruthy();
    unmount();
    render(<AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept suggestion" }));
    expect(document.querySelector("[data-dm-accept-stales]")).toBeNull();
  });

  it("Accept confirm can be cancelled without calling onAccept", () => {
    const onAccept = vi.fn();
    render(<AnnotationChip marker={suggestion()} onAccept={onAccept} onReject={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Accept suggestion" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.queryByText("Accept and apply?")).toBeNull();
  });

  it("#1171: the secondary Reject arms the reason step; nothing fires until its confirm", () => {
    const onReject = vi.fn();
    const onAccept = vi.fn();
    const { container } = render(
      <AnnotationChip marker={suggestion()} onAccept={onAccept} onReject={onReject} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).not.toHaveBeenCalled();
    const field = screen.getByRole("textbox", { name: "Reason for rejecting (optional)" });
    expect(document.activeElement).toBe(field);
    expect(screen.getByText("Saved in this document's History.")).toBeTruthy();
    // The card's arming buttons give way to the step (as Accept's confirm does).
    expect(container.querySelector("[data-dm-chip-actions]")).toBeNull();

    fireEvent.change(field, { target: { value: "  Out of scope for v1  " } });
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledWith("s-1", "Out of scope for v1");
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.queryByText("Accept and apply?")).toBeNull();
    expect(container.querySelector("[data-dm-reject-reason-form]")).toBeNull();
  });

  it("#1171: a blank reason confirms with no reason argument at all", () => {
    const onReject = vi.fn();
    render(<AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={onReject} />);
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Reason for rejecting (optional)" }), {
      target: { value: "   " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0]).toEqual(["s-1"]);
  });

  it("#1171: Cancel and Escape leave the step without rejecting", () => {
    const onReject = vi.fn();
    const { container } = render(
      <AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={onReject} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(container.querySelector("[data-dm-reject-reason-form]")).toBeNull();
    expect(screen.getByRole("button", { name: "Accept suggestion" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Reason for rejecting (optional)" }), {
      key: "Escape",
    });
    expect(container.querySelector("[data-dm-reject-reason-form]")).toBeNull();
    expect(onReject).not.toHaveBeenCalled();
  });

  it("#1171: the step disarms when onReject is withdrawn, so its return never steals focus", () => {
    // Edit mode withdraws `onReject` while the buffer is dirty and restores it
    // when autosave lands. A step left armed across that gap would remount a
    // fresh form whose mount focus pulls the caret out of the editor.
    const onReject = vi.fn();
    const editor = document.createElement("textarea");
    editor.setAttribute("data-testid", "stand-in-editor");
    document.body.appendChild(editor);
    try {
      const { container, rerender } = render(
        <AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={onReject} />
      );
      fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
      const field = screen.getByRole("textbox", { name: "Reason for rejecting (optional)" });
      fireEvent.change(field, { target: { value: "Half-typed" } });
      editor.focus();
      expect(document.activeElement).toBe(editor);

      rerender(<AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={undefined} />);
      expect(container.querySelector("[data-dm-reject-reason-form]")).toBeNull();
      rerender(<AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={onReject} />);

      expect(document.activeElement).toBe(editor);
      expect(container.querySelector("[data-dm-reject-reason-form]")).toBeNull();
      expect(screen.getByRole("button", { name: "Reject suggestion" })).toBeTruthy();
      expect(onReject).not.toHaveBeenCalled();
    } finally {
      editor.remove();
    }
  });

  it("#1171: the step also disarms across a busy spell rather than remounting", () => {
    const editor = document.createElement("textarea");
    document.body.appendChild(editor);
    try {
      const onReject = vi.fn();
      const { container, rerender } = render(
        <AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={onReject} />
      );
      fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
      editor.focus();
      rerender(<AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={onReject} busy />);
      rerender(<AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={onReject} />);
      expect(document.activeElement).toBe(editor);
      expect(container.querySelector("[data-dm-reject-reason-form]")).toBeNull();
    } finally {
      editor.remove();
    }
  });

  it("#1171: Accept's confirm and Reject's step are mutually exclusive", () => {
    const { container } = render(
      <AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={vi.fn()} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Accept suggestion" }));
    expect(screen.getByText("Accept and apply?")).toBeTruthy();
    expect(container.querySelector("[data-dm-reject-reason-form]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(container.querySelector("[data-dm-reject-reason-form]")).not.toBeNull();
    expect(screen.queryByText("Accept and apply?")).toBeNull();
  });

  it("#1171: the ⋯ row (a non-open suggestion) closes the menu and arms the card's step", () => {
    const onReject = vi.fn();
    const { container } = render(
      <AnnotationChip marker={suggestion({ status: "resolved" })} onReject={onReject} />
    );
    const row = within(openMenu()).getByRole("menuitem", { name: "Reject suggestion" });
    expect(row.getAttribute("data-dm-chip-reject")).toBe("s-1");
    fireEvent.click(row);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onReject).not.toHaveBeenCalled();
    expect(container.querySelector("[data-dm-reject-reason-form]")).not.toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Reason for rejecting (optional)" }), {
      target: { value: "Superseded" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).toHaveBeenCalledWith("s-1", "Superseded");
  });

  it("Reject without Accept (no onAccept) still sits on the card, beside the Reply primary", () => {
    render(
      <AnnotationChip marker={suggestion()} onReject={vi.fn()} onReply={vi.fn(async () => {})} />
    );
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reject suggestion" })).toBeTruthy();
    expect(within(openMenu()).queryByRole("menuitem", { name: "Reject suggestion" })).toBeNull();
  });

  // #447: a suggestion that can no longer be accepted says "it can only be
  // rejected" — so Reject is the card's one primary there, not a dead Accept
  // with the real verb hidden in the "⋯".
  it("orphaned: Reject is the visible primary, Accept is absent, the reason stays", () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    const { container } = render(
      <AnnotationChip marker={suggestion({ orphaned: true })} onAccept={onAccept} onReject={onReject} />
    );

    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(screen.getByText("The original text has changed")).toBeTruthy();
    const rejectBtn = screen.getByRole("button", { name: "Reject suggestion" }) as HTMLButtonElement;
    expect(rejectBtn.disabled).toBe(false);
    expect(rejectBtn.getAttribute("title")).toBe("The original text has changed");
    expect(container.querySelectorAll("[data-dm-chip-reject]")).toHaveLength(1);

    // #1171: the primary Reject arms the reason step too.
    fireEvent.click(rejectBtn);
    expect(onReject).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject.mock.calls[0]).toEqual(["s-1"]);
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.queryByText("Accept and apply?")).toBeNull();

    // Exactly one Reject control: the menu no longer duplicates it.
    const menu = openMenu();
    expect(within(menu).queryByRole("menuitem", { name: "Reject suggestion" })).toBeNull();
    expect(within(menu).getByRole("menuitem", { name: "Expand comment" })).toBeTruthy();
  });

  it("payloadInvalid: its own reason, and Reject is the visible primary", () => {
    const onReject = vi.fn();
    render(<AnnotationChip marker={suggestion({ payloadInvalid: true })} onAccept={vi.fn()} onReject={onReject} />);
    expect(
      screen.getByText("This suggestion's stored change is malformed — it can only be rejected.")
    ).toBeTruthy();
    expect(screen.queryByText("The original text has changed")).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    const rejectBtn = screen.getByRole("button", { name: "Reject suggestion" });
    expect(rejectBtn.getAttribute("title")).toBe(
      "This suggestion's stored change is malformed — it can only be rejected."
    );
    fireEvent.click(rejectBtn);
    expect(onReject).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: "Reason for rejecting (optional)" }), {
      target: { value: "Broken payload" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).toHaveBeenCalledWith("s-1", "Broken payload");
    expect(within(openMenu()).queryByRole("menuitem", { name: "Reject suggestion" })).toBeNull();
  });

  it("a stale suggestion with no onReject (e.g. annotating paused) draws no Reject anywhere", () => {
    // The host strips onAccept/onReject while annotating is disabled (dirty
    // buffer, editing locked, posting). Transient disablement must not
    // promote a Reject that isn't there.
    render(<AnnotationChip marker={suggestion({ orphaned: true })} />);
    expect(screen.queryByRole("button", { name: "Reject suggestion" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(within(openMenu()).queryByRole("menuitem", { name: "Reject suggestion" })).toBeNull();
  });

  it("a stale suggestion that is busy draws no Reject button", () => {
    render(
      <AnnotationChip marker={suggestion({ orphaned: true })} onAccept={vi.fn()} onReject={vi.fn()} busy />
    );
    expect(screen.queryByRole("button", { name: "Reject suggestion" })).toBeNull();
  });

  it("a stale suggestion offered Accept but not Reject keeps the disabled Accept and its reason", () => {
    const onAccept = vi.fn();
    render(<AnnotationChip marker={suggestion({ payloadInvalid: true })} onAccept={onAccept} />);
    const acceptBtn = screen.getByRole("button", { name: "Accept suggestion" }) as HTMLButtonElement;
    expect(acceptBtn.disabled).toBe(true);
    fireEvent.click(acceptBtn);
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Reject suggestion" })).toBeNull();
  });

  it("both flags set: the orphaned reason wins", () => {
    render(
      <AnnotationChip marker={suggestion({ orphaned: true, payloadInvalid: true })} onAccept={vi.fn()} onReject={vi.fn()} />
    );
    expect(screen.getByText("The original text has changed")).toBeTruthy();
    expect(
      screen.queryByText("This suggestion's stored change is malformed — it can only be rejected.")
    ).toBeNull();
  });

  it("without onAccept the primary falls back to Reply, and Accept is absent", () => {
    render(<AnnotationChip marker={suggestion()} onReply={vi.fn(async () => {})} />);
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
  });

  it("with no handlers at all there is no primary, only 'Show full change'", () => {
    render(<AnnotationChip marker={suggestion()} />);
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(screen.getByRole("button", { name: "Show full change" })).toBeTruthy();
  });

  it("'Show full change' keeps its text-link look but a 24px hit area (#778)", () => {
    render(<AnnotationChip marker={suggestion()} />);
    expect(screen.getByRole("button", { name: "Show full change" }).classList).toContain("dm-hit-target");
  });

  // Issue #652: a viewer below `edit` — a Suggest grantee, a Reviewer seat —
  // was handed Accept anyway, and every click ended in a 403 and an audit
  // row. `canEdit: false` is the host's word that neither verb can succeed.
  it("canEdit: false draws neither Accept nor Reject, and says why (#652)", () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    render(
      <AnnotationChip
        marker={suggestion()}
        onAccept={onAccept}
        onReject={onReject}
        onReply={vi.fn(async () => {})}
        canEdit={false}
      />
    );
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject suggestion" })).toBeNull();
    expect(within(openMenu()).queryByRole("menuitem", { name: "Reject suggestion" })).toBeNull();
    expect(document.querySelector("[data-dm-suggestion-awaiting-editor]")?.textContent).toBe(
      "Only an editor can accept or reject this suggestion."
    );
    // Reply is still the viewer's — commenting on a suggestion needs no edit.
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
  });

  it("canEdit: false reaches the pop-out too — its footer says why, with no dead buttons", () => {
    render(<AnnotationChip marker={suggestion()} onAccept={vi.fn()} onReject={vi.fn()} canEdit={false} />);
    fireEvent.click(screen.getByRole("button", { name: "Show full change" }));
    const footer = screen
      .getByRole("dialog")
      .querySelector("[data-dm-popout-decide-footer]") as HTMLElement;
    expect(footer.textContent).toContain("Only an editor can accept or reject this suggestion.");
    expect(within(footer).queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(within(footer).queryByRole("button", { name: "Reject suggestion" })).toBeNull();
  });

  it("canEdit: false on a stale suggestion keeps the staleness reason and still offers no Reject", () => {
    render(
      <AnnotationChip marker={suggestion({ orphaned: true })} onAccept={vi.fn()} onReject={vi.fn()} canEdit={false} />
    );
    expect(screen.queryByRole("button", { name: "Reject suggestion" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(document.querySelector("[data-dm-suggestion-orphaned-reason]")).not.toBeNull();
  });

  it("canEdit: true (or absent) keeps Accept as the primary — the gate is the host's explicit no", () => {
    render(<AnnotationChip marker={suggestion()} onAccept={vi.fn()} canEdit={true} />);
    expect(screen.getByRole("button", { name: "Accept suggestion" })).toBeTruthy();
    expect(document.querySelector("[data-dm-suggestion-awaiting-editor]")).toBeNull();
  });

  it("never offers Resolve, even with onResolve passed", () => {
    render(<AnnotationChip marker={suggestion()} onResolve={vi.fn()} onAccept={vi.fn()} />);
    expect(within(openMenu()).queryByRole("menuitem", { name: "Resolve" })).toBeNull();
  });

  it("Reply is gated off on an orphaned suggestion (existing orphaned gating applies)", () => {
    render(<AnnotationChip marker={suggestion({ orphaned: true })} onReply={vi.fn(async () => {})} />);
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// "Show full change" → the pop-out
// ---------------------------------------------------------------------------

describe("suggestion pop-out: the full change", () => {
  const long = suggestion({
    anchor: "Theo meets DraftMesh as an MCP server, and keeps every document on his own machine.",
    payload: {
      op: "replace",
      replacement:
        "Theo meets DraftMesh through the Agent Skill, and keeps every document on his own machine.",
    },
  });

  it("'Show full change' opens the dialog with the WHOLE change", () => {
    render(<AnnotationChip marker={long} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show full change" }));
    const dialog = screen.getByRole("dialog");
    expect(
      document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent
    ).toBe("Suggestion in full");

    // The full budget: whole lanes, unclipped, each carrying the whole passage.
    const box = dialog.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(box.getAttribute("data-dm-suggestion-op")).toBe("replace");
    expect(box.querySelector("del")?.getAttribute("data-dm-sc-raw")).toBe(long.anchor);
    expect(box.querySelector("ins")?.getAttribute("data-dm-sc-raw")).toBe(
      (long.payload as { replacement: string }).replacement
    );
    expect(box.querySelector("[data-dm-sc-clipped]")).toBeNull();
  });

  it("the footer decides, with Accept confirming INLINE (never a second aria-modal)", () => {
    const onAccept = vi.fn();
    const onReject = vi.fn();
    render(<AnnotationChip marker={long} onAccept={onAccept} onReject={onReject} />);
    fireEvent.click(screen.getByRole("button", { name: "Show full change" }));
    const dialog = screen.getByRole("dialog");
    const footer = dialog.querySelector("[data-dm-popout-decide-footer]") as HTMLElement;

    fireEvent.click(within(footer).getByRole("button", { name: "Accept suggestion" }));
    expect(onAccept).not.toHaveBeenCalled();
    expect(document.querySelectorAll('[aria-modal="true"]')).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Confirm accept" }));
    expect(onAccept).toHaveBeenCalledWith("s-1");
  });

  it("#1171: Reject in the footer arms an inline reason step; its confirm fires once and closes", () => {
    const onReject = vi.fn();
    render(<AnnotationChip marker={long} onAccept={vi.fn()} onReject={onReject} />);
    fireEvent.click(screen.getByRole("button", { name: "Show full change" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByRole("textbox", { name: "Reason for rejecting (optional)" }), {
      target: { value: "Not this release" },
    });
    fireEvent.click(dialog.querySelector("[data-dm-reject-confirm]") as HTMLElement);
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledWith("s-1", "Not this release");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("with no decide handlers the footer says why, and shows no dead buttons", () => {
    render(<AnnotationChip marker={long} />);
    fireEvent.click(screen.getByRole("button", { name: "Show full change" }));
    const footer = screen
      .getByRole("dialog")
      .querySelector("[data-dm-popout-decide-footer]") as HTMLElement;
    expect(footer.textContent).toContain(
      "Only an editor can accept or reject this suggestion."
    );
    expect(within(footer).queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    expect(within(footer).queryByRole("button", { name: "Reject suggestion" })).toBeNull();
  });

  it("the ⋯ menu's Expand opens the same dialog", () => {
    render(<AnnotationChip marker={long} />);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Expand comment" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// #765 — a suggestion card names the marker's recorded actor (spec §4.4, §8)
// ---------------------------------------------------------------------------

function stampFields(stamp: MarkerStampInput): Partial<Annotation> {
  const out: Partial<Annotation> = { author: stamp.author ?? null, principalKind: undefined };
  if (typeof stamp.principalId === "string") out.principalId = stamp.principalId;
  if (typeof stamp.principalKind === "string") out.principalKind = stamp.principalKind as PrincipalKind;
  return out;
}

describe("suggestion card: provenance (#765)", () => {
  it.each(["D1", "D2", "L2"] as const)(
    "%s: names the agent with 'AI', never the person who connected or pushed it",
    (key) => {
      const stamp = MARKER_STAMP_FIXTURES[key];
      const { container } = render(
        <AnnotationChip marker={suggestion(stampFields(stamp))} onAccept={vi.fn()} onReject={vi.fn()} />
      );
      const who = container.querySelector("[data-dm-chip-headline-who]") as HTMLElement;
      expect(who.querySelector("[data-dm-chip-author]")?.textContent).toBe(stamp.author);
      expect(who.textContent).toContain("AI");
      expect(container.textContent).not.toContain(SASHA.name);
      expect(container.textContent).not.toContain("on behalf of");
    }
  );

  it("H: a human suggestion carries no AI badge", () => {
    const { container } = render(
      <AnnotationChip marker={suggestion(stampFields(MARKER_STAMP_FIXTURES.H))} />
    );
    const who = container.querySelector("[data-dm-chip-headline-who]") as HTMLElement;
    expect(who.querySelector("[data-dm-chip-author]")?.textContent).toBe("Dana");
    expect(who.textContent).not.toContain("AI");
  });

  it("U: 'Unattributed', no avatar, and Copy author ID in '⋯'", () => {
    const { container } = render(
      <AnnotationChip marker={suggestion(stampFields(MARKER_STAMP_FIXTURES.U))} onAccept={vi.fn()} onReject={vi.fn()} />
    );
    expect(container.querySelector("[data-dm-chip-author]")?.textContent).toBe("Unattributed");
    expect(container.querySelector("[data-dm-chip-avatar]")).toBeNull();
    expect(container.textContent).not.toContain("Someone");
    const menu = openMenu();
    expect(within(menu).getByRole("menuitem", { name: "Copy author ID" })).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// #1172 Unit 3 (invariant 5): the table lane keeps the protected slots.
// ---------------------------------------------------------------------------

describe("suggestion card: a change on a table's rows", () => {
  const { content, marker } = tableSuggestionFixture();
  const view = tableSuggestionView(content, marker);

  function expectProtectedSlots(root: HTMLElement): void {
    // The reason, with its cited source as a live link.
    const note = root.querySelector("[data-dm-suggestion-note]") as HTMLElement;
    expect(note.textContent).toContain("Matches the retention policy");
    expect(note.querySelector("a")?.getAttribute("href")).toBe("https://example.com/policy");
    // The change, as a table, after the reason.
    const change = root.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    expect(change.getAttribute("data-dm-sc-table-view")).toBe("change");
    expect(change.querySelectorAll("tbody tr")).toHaveLength(2);
    expect(note.compareDocumentPosition(change) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }

  it("the card draws the table lane under the AI headline and the reason", () => {
    const { container } = render(<AnnotationChip marker={marker} suggestionTable={view} onAccept={vi.fn()} onReject={vi.fn()} />);
    const headline = container.querySelector("[data-dm-chip-headline]") as HTMLElement;
    expect(headline.textContent).toContain("Aria");
    expect(headline.textContent).toContain("AI");
    expectProtectedSlots(container);
    // The decision still follows the change.
    const change = container.querySelector("[data-dm-suggestion-summary]") as HTMLElement;
    const accept = screen.getByRole("button", { name: "Accept suggestion" });
    expect(change.compareDocumentPosition(accept) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("the full change opens on the same table, and its notices keep their place", () => {
    render(<AnnotationChip marker={marker} suggestionTable={view} />);
    fireEvent.click(screen.getByRole("button", { name: "Show full change" }));
    const dialog = screen.getByRole("dialog");
    expectProtectedSlots(dialog);
    expect(dialog.textContent).toContain("Aria");
  });

  it("without a view the card keeps its lanes", () => {
    const { container } = render(<AnnotationChip marker={marker} />);
    expect(container.querySelector("[data-dm-sc-table-view]")).toBeNull();
    expect(container.querySelector("table")).toBeNull();
  });
});
