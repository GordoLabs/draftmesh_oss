// @vitest-environment jsdom
//
// Epic #406 Phase 0+1 — the chip is a SUMMARY.
//
// This suite owns the new anatomy: the headline (avatar · name · AI/guest
// badge · verb phrase · relative time · "⋯"), the two-line clamped quote, the
// single primary verb, one-click Resolve with Undo, and the muted
// `ResolvedThreadRow` the panel's "Resolved (N)" disclosure renders.
//
// Every relative time is asserted against a FIXED `now` prop, never the wall
// clock: the chip defaults to `Date.now()` only so the many suites that render
// it bare keep working.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within, act } from "@testing-library/react";
import {
  AnnotationChip,
  ResolvedThreadRow,
  chipInitials,
  chipVerbPhrase,
  RESOLVE_UNDO_MS,
} from "../src/ui/annotation-chip";
import { QUOTE_DISPLAY_MAX } from "../src/ui/comment-composer";
import type { Annotation, PrincipalKind } from "@draftmesh/contracts";
import { MARKER_STAMP_FIXTURES, SASHA } from "./fixtures/provenance-fixtures";
import type { MarkerStampInput } from "../src/ui/provenance";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 2026-08-20T12:00:00Z — every fixture timestamp is relative to this. */
const NOW = Date.parse("2026-08-20T12:00:00.000Z");

function comment(over: Partial<Annotation> = {}): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "Maya Chen",
    status: "open",
    replies: [],
    payload: { text: "This reads ambiguously." },
    spliceByteOffset: 0,
    ...over,
  };
}

/** A shared #765 marker stamp as Annotation fields. */
function stampFields(stamp: MarkerStampInput): Partial<Annotation> {
  const out: Partial<Annotation> = { author: stamp.author ?? null };
  if (typeof stamp.principalId === "string") out.principalId = stamp.principalId;
  if (typeof stamp.principalKind === "string") out.principalKind = stamp.principalKind as PrincipalKind;
  return out;
}

function openMenu(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
  return screen.getByRole("menu", { name: "Thread actions" });
}

// ---------------------------------------------------------------------------
// Headline
// ---------------------------------------------------------------------------

describe("chip headline", () => {
  it("draws an initials avatar, the bold display name and the verb phrase", () => {
    const { container } = render(<AnnotationChip marker={comment()} now={NOW} />);
    expect(container.querySelector("[data-dm-chip-avatar]")?.textContent).toBe("MC");
    expect(container.querySelector("[data-dm-chip-author]")?.textContent).toBe("Maya Chen");
    expect(container.querySelector("[data-dm-chip-verb]")?.textContent).toBe("commented");
  });

  it("reads a muted 'Unattributed' with NO avatar when the marker carries no author (#765)", () => {
    const { container } = render(<AnnotationChip marker={comment({ author: null })} now={NOW} />);
    const author = container.querySelector("[data-dm-chip-author]") as HTMLElement;
    expect(author.textContent).toBe("Unattributed");
    expect(author.hasAttribute("data-dm-unattributed")).toBe(true);
    expect(author.className).toContain("text-zinc-500");
    expect(container.querySelector("[data-dm-chip-avatar]")).toBeNull();
    expect(container.textContent).not.toContain("Unknown");
    expect(container.textContent).not.toContain("Someone");
  });

  it("badges an agent 'AI' but leaves an ordinary human unbadged", () => {
    const { container: agent } = render(
      <AnnotationChip marker={comment({ author: "Aria", principalKind: "agent" })} now={NOW} />
    );
    expect(within(agent).getByText("AI")).toBeTruthy();
    cleanup();
    const { container: human } = render(
      <AnnotationChip marker={comment({ principalKind: "user" })} now={NOW} />
    );
    expect(within(human).queryByText("Human")).toBeNull();
  });

  it("keeps the guest badge", () => {
    const { container } = render(
      <AnnotationChip
        marker={comment({ author: "Elena Ruiz", principalId: "gl_abc", principalKind: "user" })}
        now={NOW}
      />
    );
    expect(within(container).getByText("Guest · unverified")).toBeTruthy();
    expect(within(container).queryByText("AI")).toBeNull();
  });

  it("prints the relative time with the long form in title=", () => {
    const { container } = render(
      <AnnotationChip
        marker={comment({ timestamp: "2026-08-20T10:00:00.000Z" })}
        now={NOW}
      />
    );
    const time = container.querySelector("[data-dm-chip-time]") as HTMLElement;
    expect(time.textContent).toBe("2h");
    expect(time.getAttribute("title")).toBe("2 hours ago");
  });

  it("renders NO time element at all without a timestamp", () => {
    const { container } = render(<AnnotationChip marker={comment()} now={NOW} />);
    expect(container.querySelector("[data-dm-chip-time]")).toBeNull();
  });

  it("verb phrase follows the type, and a suggestion's follows its op", () => {
    expect(chipVerbPhrase(comment())).toBe("commented");
    expect(chipVerbPhrase(comment({ type: "question", payload: { prompt: "?" } }))).toBe(
      "asked a question"
    );
    expect(chipVerbPhrase(comment({ type: "answer", payload: { questionId: "q-1", free: "x" } }))).toBe("answered");
    expect(chipVerbPhrase(comment({ type: "suggestion", payload: { op: "delete" } }))).toBe(
      "suggested deleting"
    );
    expect(chipVerbPhrase(comment({ type: "suggestion", payload: { op: "insert" } }))).toBe(
      "suggested inserting"
    );
    expect(chipVerbPhrase(comment({ type: "suggestion", payload: { op: "replace" } }))).toBe(
      "suggested an edit"
    );
  });

  it("initials take the first and last word, and nothing from a blank name", () => {
    expect(chipInitials("Maya Chen")).toBe("MC");
    expect(chipInitials("aria")).toBe("A");
    expect(chipInitials("Ana Maria de Souza")).toBe("AS");
    expect(chipInitials("  ")).toBe("");
    expect(chipInitials(null)).toBe("");
  });

  it("the assignee is a quiet second line, and says so when it names the viewer", () => {
    const { container } = render(
      <AnnotationChip
        marker={comment({ assignedTo: { name: "Maya Chen", principalId: "p_maya" } })}
        self={{
          principalId: "p_maya",
          displayName: "Maya Chen",
          email: null,
          principalKind: "user",
          aliases: [],
        }}
        now={NOW}
      />
    );
    const line = screen.getByLabelText("Assigned to Maya Chen");
    expect(line.getAttribute("data-dm-chip-assignee")).not.toBeNull();
    expect(line.textContent).toContain("Maya Chen");
    expect(line.textContent).toContain("assigned to you");
    // …and it is NOT in the headline row.
    expect(container.querySelector("[data-dm-chip-verb]")?.parentElement?.contains(line)).toBe(false);
  });

  // #651: one row held avatar, name, badge, verb, time and "⋯", and the two
  // `truncate`s split what the fixed-width rail left over — "sasha.h.harper+dr…
  // sugge…" at 1920px. jsdom has no layout, so these pin the STRUCTURE that
  // makes both readable: who on one row, what and when on the next, and only
  // the name allowed to ellipse.
  describe("two-row headline (#651)", () => {
    const LONG_AUTHOR = "sasha.h.harper+draftmesh@mail.test";

    function suggestion(over: Partial<Annotation> = {}): Annotation {
      return comment({
        type: "suggestion",
        id: "s-1",
        author: LONG_AUTHOR,
        timestamp: "2026-08-20T10:00:00.000Z",
        anchor: "ship by Q3",
        payload: { op: "replace", replacement: "ship by Q4" },
        ...over,
      });
    }

    it("puts the name and the verb phrase on separate rows of one headline", () => {
      const { container } = render(<AnnotationChip marker={suggestion()} chipNumber={1} now={NOW} />);
      const headline = container.querySelector("[data-dm-chip-headline]") as HTMLElement;
      const who = headline.querySelector("[data-dm-chip-headline-who]") as HTMLElement;
      const what = headline.querySelector("[data-dm-chip-headline-what]") as HTMLElement;
      expect(who).toBeTruthy();
      expect(what).toBeTruthy();
      expect(who.contains(what)).toBe(false);
      expect(what.contains(who)).toBe(false);

      // Row one: the name and the "⋯"; row two: the verb and the time.
      expect(who.querySelector("[data-dm-chip-author]")?.textContent).toBe(LONG_AUTHOR);
      expect(who.querySelector("[data-dm-chip-menu-btn]")).toBeTruthy();
      expect(who.querySelector("[data-dm-chip-verb]")).toBeNull();
      expect(what.querySelector("[data-dm-chip-verb]")?.textContent).toBe("suggested an edit");
      expect(what.querySelector("[data-dm-chip-time]")?.textContent).toBe("2h");
      expect(what.querySelector("[data-dm-chip-author]")).toBeNull();

      // The number badge and avatar sit beside BOTH rows, not inside row one,
      // so row two lines up under the name.
      expect(who.querySelector("[data-dm-chip-nav-btn]")).toBeNull();
      expect(who.querySelector("[data-dm-chip-avatar]")).toBeNull();
      expect(headline.querySelector("[data-dm-chip-nav-btn]")).toBeTruthy();
      expect(headline.querySelector("[data-dm-chip-avatar]")?.textContent).toBe("S");
    });

    it("never truncates the verb phrase, and gives it a title", () => {
      const { container } = render(<AnnotationChip marker={suggestion()} now={NOW} />);
      const verb = container.querySelector("[data-dm-chip-verb]") as HTMLElement;
      expect(verb.classList.contains("truncate")).toBe(false);
      expect(verb.getAttribute("title")).toBe("suggested an edit");
      // Its row wraps rather than clipping when a card is too narrow for it.
      const what = verb.closest("[data-dm-chip-headline-what]") as HTMLElement;
      expect(what.classList.contains("flex-wrap")).toBe(true);
    });

    it("lets only the name ellipse, and keeps its hover title", () => {
      const { container } = render(<AnnotationChip marker={suggestion()} now={NOW} />);
      const author = container.querySelector("[data-dm-chip-author]") as HTMLElement;
      expect(author.classList.contains("truncate")).toBe(true);
      expect(author.getAttribute("title")).toBe(LONG_AUTHOR);
      const headline = container.querySelector("[data-dm-chip-headline]") as HTMLElement;
      const truncating = headline.querySelectorAll(".truncate");
      expect(truncating).toHaveLength(1);
      expect(truncating[0]).toBe(author);
    });

    it("keeps an agent's AI badge on the name row, the verb on the next", () => {
      const { container } = render(
        <AnnotationChip
          marker={suggestion({ author: "Launch Assistant", principalKind: "agent" })}
          now={NOW}
        />
      );
      const who = container.querySelector("[data-dm-chip-headline-who]") as HTMLElement;
      expect(within(who).getByText("AI")).toBeTruthy();
      expect(who.querySelector("[data-dm-chip-author]")?.textContent).toBe("Launch Assistant");
      const what = container.querySelector("[data-dm-chip-headline-what]") as HTMLElement;
      expect(what.querySelector("[data-dm-chip-verb]")?.textContent).toBe("suggested an edit");
      expect(within(what).queryByText("AI")).toBeNull();
    });

    it("draws no second row when there is neither a verb nor a time", () => {
      // An `approval` marker has no verb phrase (chipVerbPhrase says nothing
      // rather than inventing one), and the fixture carries no timestamp.
      const { container } = render(
        <AnnotationChip
          marker={comment({
            type: "approval",
            payload: { decision: "approved", contentHash: "sha256:x" },
          })}
          now={NOW}
        />
      );
      expect(container.querySelector("[data-dm-chip-verb]")).toBeNull();
      expect(container.querySelector("[data-dm-chip-time]")).toBeNull();
      expect(container.querySelector("[data-dm-chip-headline-what]")).toBeNull();
      // Row one still carries the name and the "⋯".
      const who = container.querySelector("[data-dm-chip-headline-who]") as HTMLElement;
      expect(who.querySelector("[data-dm-chip-author]")?.textContent).toBe("Maya Chen");
      expect(who.querySelector("[data-dm-chip-menu-btn]")).toBeTruthy();
    });
  });

  it("an assignee who is NOT the viewer gets no 'assigned to you'", () => {
    render(
      <AnnotationChip
        marker={comment({ assignedTo: { name: "Raj Patel", principalId: "p_raj" } })}
        self={{
          principalId: "p_maya",
          displayName: "Maya Chen",
          email: null,
          principalKind: "user",
          aliases: [],
        }}
        now={NOW}
      />
    );
    expect(screen.getByLabelText("Assigned to Raj Patel").textContent).not.toContain(
      "assigned to you"
    );
  });
});

// ---------------------------------------------------------------------------
// The "⋯" menu
// ---------------------------------------------------------------------------

describe("the ⋯ thread-actions menu", () => {
  it("opens a role=menu and offers Expand even with no handlers at all", () => {
    render(<AnnotationChip marker={comment()} now={NOW} />);
    expect(screen.queryByRole("menu")).toBeNull();
    const menu = openMenu();
    expect(within(menu).getByRole("menuitem", { name: "Expand comment" })).toBeTruthy();
    // Nothing else: every other row needs a handler to be real.
    expect(within(menu).getAllByRole("menuitem")).toHaveLength(1);
  });

  it("each row appears only with the handler that makes it real", () => {
    render(
      <AnnotationChip
        marker={comment()}
        onResolve={vi.fn()}
        onAssign={vi.fn()}
        onCopyLink={vi.fn()}
        now={NOW}
      />
    );
    const menu = openMenu();
    expect(within(menu).getByRole("menuitem", { name: "Resolve" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Assign…" })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: "Copy link to comment" })).toBeTruthy();
    // Not a suggestion, not resolved.
    expect(within(menu).queryByRole("menuitem", { name: "Reject suggestion" })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: "Reopen" })).toBeNull();
  });

  it("Reject is never a menu row (#762): a suggestion with onReject draws it on the card", () => {
    const onReject = vi.fn();
    render(
      <AnnotationChip
        marker={comment({ type: "suggestion", anchor: "old", payload: { op: "replace", replacement: "new" } })}
        onReject={onReject}
        now={NOW}
      />
    );
    expect(within(openMenu()).queryByRole("menuitem", { name: "Reject suggestion" })).toBeNull();
    // #1171: the card's Reject arms the reason step; its confirm decides.
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onReject).toHaveBeenCalledWith("c-1");
  });

  it("Copy link keeps its old accessible name and data hook, and closes the menu", () => {
    const onCopyLink = vi.fn();
    render(<AnnotationChip marker={comment()} onCopyLink={onCopyLink} now={NOW} />);
    const item = within(openMenu()).getByRole("menuitem", { name: "Copy link to comment" });
    expect(item.getAttribute("data-dm-copy-comment-link")).toBe("c-1");
    fireEvent.click(item);
    expect(onCopyLink).toHaveBeenCalledWith("c-1");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("Assign… opens the shared AssigneePicker as an anchored popover, not inline", () => {
    const onAssign = vi.fn();
    render(
      <AnnotationChip
        marker={comment()}
        onAssign={onAssign}
        participants={[{ name: "Maya", principalId: "01H" }]}
        now={NOW}
      />
    );
    // Nothing on the card until it is asked for.
    expect(document.querySelector("[data-dm-assignee-picker]")).toBeNull();
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Assign…" }));
    const popover = document.querySelector("[data-dm-chip-assign-popover]") as HTMLElement;
    expect(popover).toBeTruthy();
    expect(within(popover).getByRole("button", { name: "Assign to" })).toBeTruthy();
    fireEvent.click(within(popover).getByRole("button", { name: "Assign to" }));
    fireEvent.click(within(popover).getByRole("button", { name: "Maya" }));
    expect(onAssign).toHaveBeenCalledWith("c-1", { name: "Maya", principalId: "01H" });
  });

  it("Escape closes the menu", () => {
    render(<AnnotationChip marker={comment()} now={NOW} />);
    const menu = openMenu();
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Quote
// ---------------------------------------------------------------------------

describe("the anchor quote", () => {
  it("drops the 'On:' prefix and clamps to two lines behind a rule", () => {
    const { container } = render(
      <AnnotationChip marker={comment({ anchor: "the retention clause" })} now={NOW} />
    );
    const quote = container.querySelector("[data-dm-chip-quote]") as HTMLElement;
    expect(quote.textContent).toBe("the retention clause");
    expect(quote.className).toContain("line-clamp-2");
    expect(quote.className).toContain("border-l-2");
  });

  it("cuts a long quote with the composer's 160-char word-boundary rule", () => {
    const long = "alpha bravo charlie delta echo foxtrot golf hotel india juliet ".repeat(6);
    const { container } = render(<AnnotationChip marker={comment({ anchor: long })} now={NOW} />);
    const shown = container.querySelector("[data-dm-chip-quote]")!.textContent ?? "";
    expect(shown.endsWith("…")).toBe(true);
    expect(shown.length).toBeLessThanOrEqual(QUOTE_DISPLAY_MAX + 1);
    // Cut on a word boundary, never mid-word: what is shown is a prefix of the
    // anchor, and the character the cut fell on is a space.
    const body = shown.slice(0, -1);
    expect(long.startsWith(body)).toBe(true);
    expect(long[body.length]).toBe(" ");
  });

  it("reads a table row-line quote as its cells (#1294)", () => {
    const { container } = render(
      <AnnotationChip marker={comment({ anchor: "| Boss wall at port | 2.60 mm | | **TBD** |" })} now={NOW} />
    );
    const shown = container.querySelector("[data-dm-chip-quote]")!.textContent ?? "";
    expect(shown).toContain("Boss wall at port · 2.60 mm · TBD");
    expect(shown).not.toContain("|");
    expect(shown).not.toContain("**");
  });

  it("renders no quote element without an anchor", () => {
    const { container } = render(<AnnotationChip marker={comment()} now={NOW} />);
    expect(container.querySelector("[data-dm-chip-quote]")).toBeNull();
  });

  it("an orphaned comment's quote says 'The quoted text has changed' (#1188)", () => {
    const { container } = render(
      <AnnotationChip marker={comment({ anchor: "gone", orphaned: true })} now={NOW} />
    );
    expect(container.querySelector("[data-dm-chip-orphaned-note]")?.textContent).toContain(
      "The quoted text has changed"
    );
  });

  it("a contextChanged comment shows The paragraph changed after this comment (#741 D13)", () => {
    const { container } = render(
      <AnnotationChip marker={comment({ anchor: "Their redline: 3 months.", contextChanged: true })} now={NOW} />
    );
    expect(container.querySelector("[data-dm-chip-context-changed]")?.textContent).toBe(
      "The paragraph changed after this comment"
    );
  });

  it("a contextChanged comment shows The paragraph changed after this comment and See what changed (#741 D14)", async () => {
    const load = vi.fn(async () => ({
      status: "ok" as const,
      value: {
        older: "Intro.\n\nTheir redline: 3 months, net 30.\n\nOutro.",
        newer:
          'Intro changed.\n\nTheir redline: 3 months, net 60.\n<!-- @draftmesh{"type":"comment","id":"c-9","author":"Raj","payload":{"text":"secret-reply"}} -->\n\nOutro.',
      },
    }));
    const { container } = render(
      <AnnotationChip
        marker={comment({
          anchor: "Their redline: 3 months",
          contextChanged: true,
          payload: { text: "Check the term.", versionId: "V7" },
        })}
        now={NOW}
        onLoadContextCompare={load}
      />
    );
    const line = container.querySelector("[data-dm-chip-context-changed]")!;
    expect(line.textContent).toBe("The paragraph changed after this commentSee what changed");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "See what changed" }));
    });
    expect(load).toHaveBeenCalledWith("V7");
    const dialog = screen.getByRole("dialog", { name: "What changed since this comment" });
    expect(dialog.textContent).toContain("When this comment was written");
    expect(dialog.textContent).not.toContain("secret-reply");
    expect(dialog.textContent).not.toContain("@draftmesh");
    // Two changes; it opens at the one holding the comment's quote, not the first.
    expect(dialog.querySelector("[data-dm-compare-position]")?.textContent).toBe("Change 2 of 2");
    expect(screen.queryByRole("button", { name: "Restore this version…" })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("See what changed is absent without a stamped version or a loader, and a failed load says so (#741 D14)", async () => {
    const unstamped = render(
      <AnnotationChip
        marker={comment({ anchor: "here", contextChanged: true })}
        now={NOW}
        onLoadContextCompare={vi.fn()}
      />
    );
    expect(unstamped.container.querySelector("[data-dm-chip-context-see]")).toBeNull();
    cleanup();
    const noLoader = render(
      <AnnotationChip
        marker={comment({ anchor: "here", contextChanged: true, payload: { text: "x", versionId: "V1" } })}
        now={NOW}
      />
    );
    expect(noLoader.container.querySelector("[data-dm-chip-context-see]")).toBeNull();
    cleanup();
    const failing = render(
      <AnnotationChip
        marker={comment({ anchor: "here", contextChanged: true, payload: { text: "x", versionId: "V-elsewhere" } })}
        now={NOW}
        onLoadContextCompare={vi.fn(async () => ({ status: "failed" as const }))}
      />
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "See what changed" }));
    });
    expect(failing.container.querySelector("[data-dm-chip-context-failed]")?.textContent).toBe(
      "Could not load the version this comment was written on."
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("no context line without the flag, or when the comment is orphaned (#741 D13)", () => {
    const plain = render(<AnnotationChip marker={comment({ anchor: "here" })} now={NOW} />);
    expect(plain.container.querySelector("[data-dm-chip-context-changed]")).toBeNull();
    cleanup();
    const orphaned = render(
      <AnnotationChip marker={comment({ anchor: "gone", orphaned: true, contextChanged: true })} now={NOW} />
    );
    expect(orphaned.container.querySelector("[data-dm-chip-context-changed]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// One primary
// ---------------------------------------------------------------------------

describe("suggestion slot order (#762)", () => {
  it("headline, reason, change, actions, then the thread — and no quote", () => {
    const { container } = render(
      <AnnotationChip
        marker={comment({
          type: "suggestion",
          id: "s-1",
          anchor: "ship by Q3",
          payload: { op: "replace", replacement: "ship by Q4", text: "Slipping a quarter." },
          replies: [{ id: "r-1", author: "Dana", text: "Agreed." }],
        })}
        onAccept={vi.fn()}
        onReject={vi.fn()}
        onReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(container.querySelector("[data-dm-chip-quote]")).toBeNull();
    const slots = [
      container.querySelector("[data-dm-chip-headline]"),
      container.querySelector("[data-dm-suggestion-note]"),
      container.querySelector("[data-dm-suggestion-summary]"),
      container.querySelector("[data-dm-chip-actions]"),
      container.querySelector('[aria-label="Replies"]'),
    ];
    for (const el of slots) expect(el).not.toBeNull();
    for (let i = 1; i < slots.length; i++) {
      expect(
        slots[i - 1]!.compareDocumentPosition(slots[i]!) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
  });

  it("a comment keeps its quote and its replies under the body", () => {
    const { container } = render(
      <AnnotationChip
        marker={comment({ anchor: "ship by Q3", replies: [{ id: "r-1", author: "Dana", text: "Agreed." }] })}
        onReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(container.querySelector("[data-dm-chip-quote]")).not.toBeNull();
    const replies = container.querySelector('[aria-label="Replies"]') as HTMLElement;
    const reply = screen.getByRole("button", { name: "Reply" });
    expect(replies.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("exactly one primary verb", () => {
  it("comment → Reply", () => {
    render(<AnnotationChip marker={comment()} onReply={vi.fn(async () => {})} onResolve={vi.fn()} now={NOW} />);
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    // Resolve is a menuitem, not a second primary.
    expect(screen.queryByRole("button", { name: "Resolve" })).toBeNull();
  });

  it("question with onAnswer → Answer primary, plus one outlined Reply secondary (#1168)", () => {
    const { container } = render(
      <AnnotationChip
        marker={comment({ type: "question", payload: { prompt: "Ship?" } })}
        onAnswer={vi.fn()}
        onReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    const actions = container.querySelector("[data-dm-chip-actions]") as HTMLElement;
    const answer = within(actions).getByRole("button", { name: "Answer" });
    expect(answer.className).toContain("dm-btn-primary");
    const replies = within(actions).getAllByRole("button", { name: "Reply" });
    expect(replies).toHaveLength(1);
    const reply = replies[0]!;
    expect(reply.getAttribute("data-dm-chip-reply")).toBe("c-1");
    // Outlined, never a second filled primary.
    expect(reply.className).not.toContain("dm-btn-primary");
    expect(reply.className).toContain("border-zinc-300");
    expect(actions.querySelectorAll(".dm-btn-primary")).toHaveLength(1);
  });

  it("question WITHOUT onAnswer falls back to Reply", () => {
    render(
      <AnnotationChip
        marker={comment({ type: "question", payload: { prompt: "Ship?" } })}
        onReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
  });

  it("answer → Reply is not offered (answers are read-only) and no primary renders", () => {
    render(
      <AnnotationChip
        marker={comment({ type: "answer", payload: { questionId: "q-1", free: "EU" } })}
        onReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });

  it("a RESOLVED thread shows a small resolved mark and no primary at all", () => {
    const { container } = render(
      <AnnotationChip
        marker={comment({ status: "resolved" })}
        onReply={vi.fn(async () => {})}
        onResolve={vi.fn()}
        now={NOW}
      />
    );
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(container.querySelector("[data-dm-status-pill]")?.textContent).toBe("resolved");
  });

  it("an OPEN thread carries no status pill", () => {
    const { container } = render(<AnnotationChip marker={comment()} now={NOW} />);
    expect(container.querySelector("[data-dm-status-pill]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// One-click resolve + Undo
// ---------------------------------------------------------------------------

describe("Resolve is one click with an Undo", () => {
  it("calls onResolve immediately — no confirm step", () => {
    const onResolve = vi.fn();
    render(<AnnotationChip marker={comment()} onResolve={onResolve} now={NOW} />);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Resolve" }));
    expect(onResolve).toHaveBeenCalledWith("c-1");
    // The old arm→confirm is gone.
    expect(screen.queryByText("Mark this comment as resolved?")).toBeNull();
    expect(screen.queryByRole("button", { name: "Confirm resolve" })).toBeNull();
  });

  it("then offers 'Resolved · Undo', and Undo calls onReopen", () => {
    const onReopen = vi.fn();
    render(<AnnotationChip marker={comment()} onResolve={vi.fn()} onReopen={onReopen} now={NOW} />);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Resolve" }));
    const strip = document.querySelector("[data-dm-resolve-undo]") as HTMLElement;
    expect(strip.textContent).toContain("Resolved");
    fireEvent.click(within(strip).getByRole("button", { name: "Undo" }));
    expect(onReopen).toHaveBeenCalledWith("c-1");
    expect(document.querySelector("[data-dm-resolve-undo]")).toBeNull();
  });

  it("the strip retires itself after RESOLVE_UNDO_MS", () => {
    vi.useFakeTimers();
    render(<AnnotationChip marker={comment()} onResolve={vi.fn()} onReopen={vi.fn()} now={NOW} />);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Resolve" }));
    expect(document.querySelector("[data-dm-resolve-undo]")).not.toBeNull();
    act(() => {
      vi.advanceTimersByTime(RESOLVE_UNDO_MS);
    });
    expect(document.querySelector("[data-dm-resolve-undo]")).toBeNull();
  });

  it("shows the strip without an Undo button when the host offered no onReopen", () => {
    render(<AnnotationChip marker={comment()} onResolve={vi.fn()} now={NOW} />);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Resolve" }));
    const strip = document.querySelector("[data-dm-resolve-undo]") as HTMLElement;
    expect(strip).toBeTruthy();
    expect(within(strip).queryByRole("button", { name: "Undo" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// ResolvedThreadRow
// ---------------------------------------------------------------------------

describe("ResolvedThreadRow", () => {
  it("is one muted line: avatar, name, first body line, relative time — no actions", () => {
    const { container } = render(
      <ResolvedThreadRow
        marker={comment({
          id: "c-res",
          status: "resolved",
          timestamp: "2026-08-19T12:00:00.000Z",
          payload: { text: "First line of the note\nsecond line nobody needs here" },
        })}
        now={NOW}
      />
    );
    const row = container.querySelector("[data-dm-resolved-row='c-res']") as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.querySelector("[data-dm-chip-avatar]")?.textContent).toBe("MC");
    expect(row.textContent).toContain("Maya Chen");
    expect(row.textContent).toContain("First line of the note");
    expect(row.textContent).not.toContain("second line nobody needs");
    expect(row.querySelector("[data-dm-chip-time]")?.textContent).toBe("yesterday");
    expect(row.querySelectorAll("button")).toHaveLength(0);
  });

  it("reads 'Unattributed', muted and with no avatar, for an authorless thread (#765)", () => {
    const { container } = render(
      <ResolvedThreadRow marker={comment({ id: "c-anon", author: null })} now={NOW} />
    );
    const row = container.querySelector("[data-dm-resolved-row='c-anon']") as HTMLElement;
    expect(row.querySelector("[data-dm-chip-avatar]")).toBeNull();
    expect(row.querySelector("[data-dm-unattributed]")?.textContent).toBe("Unattributed");
  });

  it("names the agent, with no human, for the D1 and L2 stamps (#765)", () => {
    for (const key of ["D1", "L2"] as const) {
      const stamp = MARKER_STAMP_FIXTURES[key];
      const { container, unmount } = render(
        <ResolvedThreadRow marker={comment({ id: `r-${key}`, ...stampFields(stamp) })} now={NOW} />
      );
      const row = container.querySelector(`[data-dm-resolved-row='r-${key}']`) as HTMLElement;
      expect(row.textContent).toContain(stamp.author as string);
      expect(row.textContent).not.toContain(SASHA.name);
      unmount();
    }
  });

  // #406 P1: the reopen door. Resolve is one click with a 5-second Undo, and
  // once that strip retires the disclosure row was the ONLY place a desktop
  // reader could still see the thread — and it carried no way to act on it.
  it("stays action-free when the host hands over no onReopen", () => {
    const { container } = render(
      <ResolvedThreadRow
        marker={comment({ id: "c-noreopen", status: "resolved" })}
        now={NOW}
      />
    );
    const row = container.querySelector("[data-dm-resolved-row='c-noreopen']") as HTMLElement;
    expect(within(row).queryByRole("button", { name: /Reopen/ })).toBeNull();
    expect(row.querySelectorAll("button")).toHaveLength(0);
  });

  it("renders ONE Reopen button, named for its thread, that calls back with the marker id", () => {
    const onReopen = vi.fn();
    const { container } = render(
      <ResolvedThreadRow
        marker={comment({
          id: "c-res-2",
          status: "resolved",
          payload: { text: "Tighten the second paragraph before we send it" },
        })}
        now={NOW}
        onReopen={onReopen}
      />
    );
    const row = container.querySelector("[data-dm-resolved-row='c-res-2']") as HTMLElement;
    expect(row.querySelectorAll("button")).toHaveLength(1);
    // The visible word is "Reopen" on every row, so the ACCESSIBLE name has to
    // name the thread — eight identical "Reopen"s in one disclosure is not a
    // choice a screen reader user can make.
    const button = within(row).getByRole("button", {
      name: "Reopen Tighten the second paragraph before",
    });
    expect(button.textContent).toBe("Reopen");
    fireEvent.click(button);
    expect(onReopen).toHaveBeenCalledTimes(1);
    expect(onReopen).toHaveBeenCalledWith("c-res-2");
  });

  it("falls back to 'Reopen thread' when the body has no words to name it by", () => {
    const { container } = render(
      <ResolvedThreadRow
        marker={comment({ id: "c-empty", status: "resolved", payload: { text: "" } })}
        now={NOW}
        onReopen={() => {}}
      />
    );
    const row = container.querySelector("[data-dm-resolved-row='c-empty']") as HTMLElement;
    expect(within(row).getByRole("button", { name: "Reopen thread" })).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// #765 — the card names the marker's recorded actor (spec §4.4, §8)
// ---------------------------------------------------------------------------

describe("chip provenance (#765)", () => {
  const clipboardBefore = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  afterEach(() => {
    if (clipboardBefore === undefined) delete (navigator as { clipboard?: unknown }).clipboard;
    else Object.defineProperty(navigator, "clipboard", clipboardBefore);
  });
  it.each(["D1", "L2"] as const)(
    "%s: names the agent with the AI badge, never the person behind it",
    (key) => {
      const stamp = MARKER_STAMP_FIXTURES[key];
      const { container } = render(
        <AnnotationChip marker={comment(stampFields(stamp))} now={NOW} />
      );
      const who = container.querySelector("[data-dm-chip-headline-who]") as HTMLElement;
      expect(who.querySelector("[data-dm-chip-author]")?.textContent).toBe(stamp.author);
      expect(who.textContent).toContain("AI");
      expect(container.textContent).not.toContain(SASHA.name);
      expect(container.textContent).not.toContain("on behalf of");
      // A named stamp is not a fallback state: no Copy author ID.
      const menu = openMenu();
      expect(within(menu).queryByRole("menuitem", { name: "Copy author ID" })).toBeNull();
    }
  );

  it("G: a guest link stamp is never badged AI", () => {
    const { container } = render(
      <AnnotationChip marker={comment(stampFields(MARKER_STAMP_FIXTURES.G))} now={NOW} />
    );
    const who = container.querySelector("[data-dm-chip-headline-who]") as HTMLElement;
    expect(who.querySelector("[data-dm-chip-author]")?.textContent).toBe("Pat");
    expect(who.textContent).not.toContain("AI");
  });

  it("U: reads 'Unattributed' with no avatar or badge, and offers Copy author ID in '⋯'", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { container } = render(
      <AnnotationChip
        marker={comment({ ...stampFields(MARKER_STAMP_FIXTURES.U), principalKind: "agent" })}
        now={NOW}
      />
    );
    const who = container.querySelector("[data-dm-chip-headline-who]") as HTMLElement;
    expect(who.querySelector("[data-dm-chip-author]")?.textContent).toBe("Unattributed");
    expect(container.querySelector("[data-dm-chip-avatar]")).toBeNull();
    // An agent kind with no name is still "none": no AI badge.
    expect(who.textContent).not.toContain("AI");
    const menu = openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy author ID" }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("p_old"));
    // Copied: the id is not printed on the card.
    expect(container.querySelector("[data-dm-chip-author-id]")).toBeNull();
  });

  it("U: a denied clipboard shows the id beside the name, selected", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { container } = render(
      <AnnotationChip marker={comment(stampFields(MARKER_STAMP_FIXTURES.U))} now={NOW} />
    );
    const menu = openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy author ID" }));
    const idSpan = await vi.waitFor(() => {
      const el = container.querySelector("[data-dm-chip-author-id]");
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(idSpan.textContent).toBe("p_old");
    expect(window.getSelection()?.toString()).toBe("p_old");
  });

  it("no recorded id: 'Unattributed' but no Copy author ID", () => {
    render(<AnnotationChip marker={comment({ author: null })} now={NOW} />);
    const menu = openMenu();
    expect(within(menu).queryByRole("menuitem", { name: "Copy author ID" })).toBeNull();
  });

  it("a reply is named from its OWN stamp (P1: a human reply on an agent's comment)", () => {
    const { container } = render(
      <AnnotationChip
        marker={comment({
          ...stampFields(MARKER_STAMP_FIXTURES.D1),
          replies: [{ author: SASHA.name, principalId: "user_01HSASHA", principalKind: "user", text: "Looks right" }],
        })}
        now={NOW}
      />
    );
    expect(container.textContent).toContain(SASHA.name);
    expect(container.querySelector("[data-dm-chip-author]")?.textContent).toBe("Claude");
  });
});

// ---------------------------------------------------------------------------
// #1168: content-visibility clips the card's own overlays
// ---------------------------------------------------------------------------

describe("card paint containment (#1168)", () => {
  function card(container: HTMLElement): HTMLElement {
    return container.querySelector('[data-dm-marker-id="c-1"]') as HTMLElement;
  }

  it("carries content-visibility:auto at rest", () => {
    const { container } = render(
      <AnnotationChip marker={comment()} onReply={vi.fn(async () => {})} onAssign={vi.fn()} now={NOW} />
    );
    expect(card(container).className).toContain("[content-visibility:auto]");
    expect(card(container).hasAttribute("data-dm-chip-overlay-open")).toBe(false);
  });

  it("drops it while the reply composer is open, and restores it on Cancel", () => {
    const { container } = render(
      <AnnotationChip marker={comment()} onReply={vi.fn(async () => {})} now={NOW} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(screen.getByLabelText("Reply text")).toBeTruthy();
    expect(card(container).className).not.toContain("content-visibility");
    expect(card(container).getAttribute("data-dm-chip-overlay-open")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(card(container).className).toContain("[content-visibility:auto]");
    expect(card(container).hasAttribute("data-dm-chip-overlay-open")).toBe(false);
  });

  it("drops it while the ⋯ menu is open, and restores it when the menu closes", () => {
    const { container } = render(<AnnotationChip marker={comment()} now={NOW} />);
    const menu = openMenu();
    expect(card(container).className).not.toContain("content-visibility");
    expect(card(container).getAttribute("data-dm-chip-overlay-open")).toBe("true");
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(card(container).className).toContain("[content-visibility:auto]");
  });

  it("drops it while the Assign popover is open", () => {
    const { container } = render(
      <AnnotationChip
        marker={comment()}
        onAssign={vi.fn()}
        participants={[{ name: "Maya", principalId: "01H" }]}
        now={NOW}
      />
    );
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Assign…" }));
    expect(document.querySelector("[data-dm-chip-assign-popover]")).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
    expect(card(container).className).not.toContain("content-visibility");
    expect(card(container).getAttribute("data-dm-chip-overlay-open")).toBe("true");
  });
});
