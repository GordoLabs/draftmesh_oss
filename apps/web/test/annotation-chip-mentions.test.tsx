// @vitest-environment jsdom
//
// Component tests for Task 10 (threaded-replies spec 2026-07-04): question
// markers gain Reply/Resolve, reply submit extracts structured mentions, and
// the chip renders an assignee badge + mention chips + an Assign control.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { parseMentionables } from "../src/workspaces/mentionables";
import { AnnotationChip } from "../src/ui/annotation-chip";
import type { Annotation } from "@draftmesh/contracts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const question: Annotation = {
  type: "question", id: "c-q1", author: "A", status: "open",
  replies: [], payload: { prompt: "Which region first?" }, spliceByteOffset: 0,
};

/** #406: everything that is not the one primary verb lives behind "⋯". */
function openMenu(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
  return screen.getByRole("menu", { name: "Thread actions" });
}

describe("question markers gain Reply/Resolve (threaded-replies spec)", () => {
  it("question chip shows Reply as its primary and Resolve in the ⋯ menu", () => {
    render(<AnnotationChip marker={question} onReply={vi.fn(async () => {})} onResolve={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(within(openMenu()).getByRole("menuitem", { name: "Resolve" })).toBeTruthy();
  });

  it("answer/suggestion chips stay read-only", () => {
    const answer: Annotation = { ...question, id: "c-a1", type: "answer", payload: { questionId: "c-q1" } };
    render(<AnnotationChip marker={answer} onReply={vi.fn(async () => {})} onResolve={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(within(openMenu()).queryByRole("menuitem", { name: "Resolve" })).toBeNull();
  });

  it("reply submit passes extracted mentions", async () => {
    const onReply = vi.fn(async () => {});
    render(
      <AnnotationChip
        marker={question}
        onReply={onReply}
        participants={[{ name: "Maya", principalId: "01H" }]}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    const ta = screen.getByLabelText("Reply text") as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "ask @Maya", selectionStart: 9, selectionEnd: 9 } });
    fireEvent.keyDown(ta, { key: "Escape" }); // dismiss typeahead so Send is clickable
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onReply).toHaveBeenCalledWith("c-q1", "ask @Maya", [{ name: "Maya", principalId: "01H" }]);
  });
});

describe("the chip's anchor line (issue #208 part C)", () => {
  it("shows the passage's words, never the source's markdown or marker bytes", () => {
    // "Typesetting debris in the thing under review." The stored anchor is
    // unchanged — re-anchoring still searches the raw source for it.
    const m: Annotation = {
      ...question,
      type: "comment",
      payload: { text: "todo" },
      anchor: `- **R3.** Invitations <!-- @draftmesh{"type":"comment","id":"m1"} --> sent`,
    };
    const { container } = render(<AnnotationChip marker={m} />);
    // #406: no "On:" prefix — the left rule says the line is a quotation.
    const shown = container.querySelector("[data-dm-chip-quote]")?.textContent ?? "";
    expect(shown.startsWith("On:")).toBe(false);
    expect(shown).toContain("R3. Invitations sent");
    expect(shown).not.toContain("**");
    expect(shown).not.toContain("@draftmesh");
    expect(shown).not.toContain("<!--");
  });
});

describe("assignee/mentions display + Assign control", () => {
  it("renders assignee badge and mention chips", () => {
    const m: Annotation = {
      ...question, type: "comment", payload: { text: "todo" },
      assignedTo: { name: "review-bot", principalKind: "agent" },
      mentions: [{ name: "Maya" }],
    };
    render(<AnnotationChip marker={m} />);
    // #406: the assignee is a quiet second line, not a pill in the headline.
    expect(screen.getByLabelText("Assigned to review-bot").textContent).toContain("review-bot");
    expect(screen.getByText("@Maya")).toBeTruthy();
  });

  it("assignee badge carries the agent kind treatment (consistent with AuthorAttribution)", () => {
    const m: Annotation = {
      ...question, type: "comment", payload: { text: "todo" },
      // marker author is a human ("A"); assignee is an agent — the badges
      // must be distinguishable and scoped to their own subtree.
      assignedTo: { name: "review-bot", principalKind: "agent" },
    };
    render(<AnnotationChip marker={m} />);
    const assignee = screen.getByLabelText("Assigned to review-bot");
    // Same AI/agent glyph AuthorKindBadge renders for agent principals.
    expect(within(assignee).getByText("AI")).toBeTruthy();
    expect(within(assignee).getByLabelText("agent")).toBeTruthy();
  });

  it("agent mention chip carries the agent kind treatment", () => {
    const m: Annotation = {
      ...question, type: "comment", payload: { text: "todo" },
      mentions: [{ name: "review-bot", principalKind: "agent" }, { name: "Maya" }],
    };
    render(<AnnotationChip marker={m} />);
    const agentChip = screen.getByText("@review-bot").closest("span") as HTMLElement;
    expect(within(agentChip).getByLabelText("agent")).toBeTruthy();
    // Human mention (no kind) gets no agent badge.
    const humanChip = screen.getByText("@Maya").closest("span") as HTMLElement;
    expect(within(humanChip).queryByLabelText("agent")).toBeNull();
  });

  // A mention is always a principal: a group ref an older host stored names
  // no account here, so it reads as not linked, with no group badge.
  it("a stored group mention chip reads 'not linked' and carries no group badge", () => {
    const m: Annotation = {
      ...question, type: "comment", payload: { text: "todo" },
      mentions: [{ name: "Design Team", groupId: "grp-1" }],
      replies: [{ author: "B", text: "done", mentions: [{ name: "Ops", groupId: "grp-2" }] }],
    };
    render(<AnnotationChip marker={m} />);
    const markerChip = screen.getByText("@Design Team").closest("span") as HTMLElement;
    expect(within(markerChip).queryByLabelText("group")).toBeNull();
    expect(markerChip.hasAttribute("data-dm-mention-unrouted")).toBe(true);
    expect(markerChip.textContent).toContain("not linked");
    const replyChip = screen.getByText("@Ops").closest("span") as HTMLElement;
    expect(within(replyChip).queryByLabelText("group")).toBeNull();
    expect(replyChip.hasAttribute("data-dm-mention-unrouted")).toBe(true);
  });

  // Issue #438: a name-only mention reaches nobody, so its chip must not look
  // like a delivered one — on the marker row and the reply row alike.
  it("a name-only mention chip reads 'not linked'; a routed one does not", () => {
    const m: Annotation = {
      ...question, type: "comment", payload: { text: "todo" },
      mentions: [{ name: "Raj Mehta" }, { name: "Maya", principalId: "01H" }],
      replies: [{ author: "B", text: "done", mentions: [{ name: "Priya" }] }],
    };
    render(<AnnotationChip marker={m} />);
    const raj = screen.getByText("@Raj Mehta").closest("span") as HTMLElement;
    expect(raj.hasAttribute("data-dm-mention-unrouted")).toBe(true);
    expect(raj.getAttribute("title")).toMatch(/not delivered/i);
    expect(raj.textContent).toContain("not linked");
    const priya = screen.getByText("@Priya").closest("span") as HTMLElement;
    expect(priya.hasAttribute("data-dm-mention-unrouted")).toBe(true);
    const maya = screen.getByText("@Maya").closest("span") as HTMLElement;
    expect(maya.hasAttribute("data-dm-mention-unrouted")).toBe(false);
    expect(maya.getAttribute("title")).toBeNull();
    expect(maya.textContent).not.toContain("not linked");
  });

  it("Assign… opens the shared picker in a popover; Change picks, Clear unassigns", () => {
    // #406: the roster is not a summary, so it moved out of the card body and
    // onto the AssigneePicker the Ask composer already uses.
    const onAssign = vi.fn();
    const m: Annotation = { ...question, type: "comment", payload: { text: "todo" }, assignedTo: { name: "Old" } };
    render(<AnnotationChip marker={m} onAssign={onAssign} participants={[{ name: "Maya", principalId: "01H" }]} />);

    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Assign…" }));
    const popover = document.querySelector("[data-dm-chip-assign-popover]") as HTMLElement;
    expect(within(popover).getByText("Old")).toBeTruthy();
    fireEvent.click(within(popover).getByRole("button", { name: "Change" }));
    fireEvent.click(within(popover).getByRole("button", { name: "Maya" }));
    expect(onAssign).toHaveBeenCalledWith("c-q1", { name: "Maya", principalId: "01H" });

    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Assign…" }));
    const again = document.querySelector("[data-dm-chip-assign-popover]") as HTMLElement;
    fireEvent.click(within(again).getByRole("button", { name: "Clear" }));
    expect(onAssign).toHaveBeenCalledWith("c-q1", null);
  });
});

describe("chip bodies render markdown through CommentMarkdown", () => {
  it("a markdown comment body renders <strong> and <code>, and a script tag is stripped", () => {
    const m: Annotation = {
      ...question,
      id: "c-md",
      type: "comment",
      payload: { text: "Use **bold** and `npm ci`.\n\n<script>alert(1)</script>" },
    };
    const { container } = render(<AnnotationChip marker={m} />);
    expect(container.querySelector("strong")?.textContent).toBe("bold");
    expect(container.querySelector("code")?.textContent).toBe("npm ci");
    expect(container.querySelector("script")).toBeNull();
    expect(container.innerHTML).not.toContain("alert(1)");
  });

  it("a reply body renders markdown and strips an iframe", () => {
    const m: Annotation = {
      ...question,
      id: "c-md-r",
      type: "comment",
      payload: { text: "opening" },
      replies: [
        { id: "r1", author: "B", text: '- one\n- two\n\n<iframe src="https://evil.example"></iframe>' },
      ],
    };
    const { container } = render(<AnnotationChip marker={m} />);
    expect(container.querySelectorAll(".prose-comment li").length).toBe(2);
    expect(container.querySelector("iframe")).toBeNull();
  });
});

// Issue #433: "assigned to you" is the door's claim — by id only.
describe("the assignee line and a name-only addressee (#433)", () => {
  const RAJ = {
    principalId: "p-raj",
    displayName: "Raj Mehta",
    email: null,
    principalKind: "user" as const,
  };

  it("says 'assigned to you' only when the ref names me by id", () => {
    const m: Annotation = {
      ...question,
      principalId: "p-dana",
      assignedTo: { name: "Raj Mehta", principalId: "p-raj" },
    };
    render(<AnnotationChip marker={m} self={RAJ} />);
    expect(screen.getByLabelText("Assigned to Raj Mehta").textContent).toContain(
      "assigned to you"
    );
  });

  it("labels a typed name as not linked, and never as mine, whatever it matches", () => {
    const m: Annotation = { ...question, principalId: "p-dana", assignedTo: { name: "Raj Mehta" } };
    const { container } = render(<AnnotationChip marker={m} self={RAJ} />);
    const line = screen.getByLabelText("Assigned to Raj Mehta (not linked to an account)");
    expect(line.textContent).not.toContain("assigned to you");
    expect(line.getAttribute("data-dm-chip-assignee-unlinked")).toBe("true");
    // Raj is neither the asker nor holding the re-assign control: no hint.
    expect(container.querySelector("[data-dm-chip-assignee-unlinked-hint]")).toBeNull();
  });

  it("tells the asker how to make it answerable", () => {
    const DANA = { ...RAJ, principalId: "p-dana", displayName: "Dana" };
    const m: Annotation = { ...question, principalId: "p-dana", assignedTo: { name: "Raj Mehta" } };
    const { container } = render(<AnnotationChip marker={m} self={DANA} />);
    expect(
      container.querySelector("[data-dm-chip-assignee-unlinked-hint]")?.textContent
    ).toContain("isn't linked to an account");
  });

  // Issue #471 D5: when the name now resolves to exactly one listed person,
  // the fix is one click through the same assign PATCH the picker uses.
  it("does not re-send an unlinked ask to a now-suspended person", () => {
    const target = parseMentionables({people:[{name:"Raj Mehta",principalId:"user_01RAJ",principalKind:"user",suspended:true,assignable:false}],groups:[],agents:[]})!.people;
    const m: Annotation = {...question,principalId:"p-dana",assignedTo:{name:"Raj"}};
    const {container} = render(<AnnotationChip marker={m} self={{...RAJ,principalId:"p-dana",displayName:"Dana"}} participants={target} onAssign={vi.fn()} />);
    expect(container.querySelector("[data-dm-chip-resend]")).toBeNull();
  });

  it("offers a one-click re-send to the one account the name resolves to", () => {
    const DANA = { ...RAJ, principalId: "p-dana", displayName: "Dana" };
    const m: Annotation = { ...question, principalId: "p-dana", assignedTo: { name: "Raj" } };
    const target = { name: "Raj Mehta", principalId: "user_01RAJ", principalKind: "user" as const };
    const onAssign = vi.fn();
    const { container } = render(
      <AnnotationChip
        marker={m}
        self={DANA}
        participants={[target, { name: "Priya", principalId: "p-priya" }]}
        onAssign={onAssign}
      />
    );
    const button = container.querySelector("[data-dm-chip-resend]") as HTMLButtonElement | null;
    expect(button?.textContent).toBe("Re-send to Raj Mehta");
    expect(
      container.querySelector("[data-dm-chip-assignee-unlinked-hint]")?.textContent
    ).not.toContain("Ask again");
    expect(onAssign).not.toHaveBeenCalled();
    fireEvent.click(button!);
    expect(onAssign).toHaveBeenCalledWith(m.id, target);
  });

  // Review fix 2: `onAssign` is handed to every commenter; the re-address
  // right is the author's or an editor's, and anyone else is refused.
  it("offers no re-send to a commenter who is neither the author nor an editor", () => {
    const PRIYA = { ...RAJ, principalId: "p-priya", displayName: "Priya" };
    const m: Annotation = { ...question, principalId: "p-dana", assignedTo: { name: "Raj" } };
    const target = { name: "Raj Mehta", principalId: "user_01RAJ", principalKind: "user" as const };
    const { container, rerender } = render(
      <AnnotationChip marker={m} self={PRIYA} participants={[target]} onAssign={() => {}} />
    );
    expect(container.querySelector("[data-dm-chip-resend]")).toBeNull();
    // An editor may.
    rerender(
      <AnnotationChip marker={m} self={PRIYA} participants={[target]} onAssign={() => {}} canEdit />
    );
    const button = container.querySelector("[data-dm-chip-resend]") as HTMLButtonElement;
    expect(button.textContent).toBe("Re-send to Raj Mehta");
    expect(button.getAttribute("title")).toBe("Re-assigns this to Raj Mehta's account, as you.");
    const hint = container.querySelector("[data-dm-chip-assignee-unlinked-hint]") as HTMLElement;
    expect(button.getAttribute("aria-describedby")).toBe(hint.id);
  });

  it("never proposes the viewer themself, and resolves past the addressee's own echo", () => {
    const DANA = { ...RAJ, principalId: "p-dana", displayName: "Dana" };
    // The asker is Dana; the typed name "Dana" names only... Dana.
    const toSelf: Annotation = { ...question, principalId: "p-dana", assignedTo: { name: "Dana" } };
    const { container, rerender } = render(
      <AnnotationChip
        marker={toSelf}
        self={DANA}
        participants={[{ name: "Dana", principalId: "p-dana" }]}
        onAssign={() => {}}
      />
    );
    expect(container.querySelector("[data-dm-chip-resend]")).toBeNull();
    const m: Annotation = { ...question, principalId: "p-dana", assignedTo: { name: "Raj" } };
    rerender(
      <AnnotationChip
        marker={m}
        self={DANA}
        // The id-less echo of the assignee, as deriveParticipants lists it.
        participants={[{ name: "Raj" }, { name: "Raj Mehta", principalId: "user_01RAJ" }]}
        onAssign={() => {}}
      />
    );
    expect(container.querySelector("[data-dm-chip-resend]")?.textContent).toBe("Re-send to Raj Mehta");
  });

  it("holds the button after a click so a second click cannot race the first", () => {
    const DANA = { ...RAJ, principalId: "p-dana", displayName: "Dana" };
    const m: Annotation = { ...question, principalId: "p-dana", assignedTo: { name: "Raj" } };
    const onAssign = vi.fn();
    const { container } = render(
      <AnnotationChip
        marker={m}
        self={DANA}
        participants={[{ name: "Raj Mehta", principalId: "user_01RAJ" }]}
        onAssign={onAssign}
      />
    );
    const button = container.querySelector("[data-dm-chip-resend]") as HTMLButtonElement;
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onAssign).toHaveBeenCalledTimes(1);
    expect(button.disabled).toBe(true);
  });

  it("offers no re-send when the name is ambiguous, or without the assign control", () => {
    const DANA = { ...RAJ, principalId: "p-dana", displayName: "Dana" };
    const m: Annotation = { ...question, principalId: "p-dana", assignedTo: { name: "Raj" } };
    const { container, rerender } = render(
      <AnnotationChip
        marker={m}
        self={DANA}
        participants={[
          { name: "Raj Mehta", principalId: "p-raj-1" },
          { name: "Raj Patel", principalId: "p-raj-2" },
        ]}
        onAssign={() => {}}
      />
    );
    expect(container.querySelector("[data-dm-chip-resend]")).toBeNull();
    expect(
      container.querySelector("[data-dm-chip-assignee-unlinked-hint]")?.textContent
    ).toContain("Ask again and pick the person from the list");
    rerender(
      <AnnotationChip
        marker={m}
        self={DANA}
        participants={[{ name: "Raj Mehta", principalId: "p-raj-1" }]}
      />
    );
    expect(container.querySelector("[data-dm-chip-resend]")).toBeNull();
  });
});
