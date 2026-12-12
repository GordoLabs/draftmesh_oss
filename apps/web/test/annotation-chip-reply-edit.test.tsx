// @vitest-environment jsdom
//
// #1188: a resolved question shows its ANSWER (the last reply) with who and
// when, keeps Reply, and never draws the answer twice; an orphaned comment or
// question keeps Reply and says "The quoted text has changed"; the viewer's
// OWN reply (by id, aliases included) gets Edit and Withdraw.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
import {
  AnnotationChip,
  ResolvedThreadRow,
  questionAnswer,
} from "../src/ui/annotation-chip";
import type { Annotation, MarkerReply } from "@draftmesh/contracts";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const NOW = Date.parse("2026-10-21T12:00:00.000Z");

function marker(over: Partial<Annotation> = {}): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "Dana",
    status: "open",
    replies: [],
    payload: { text: "Ship it?" },
    spliceByteOffset: 0,
    ...over,
  };
}

const discussion: MarkerReply = {
  id: "r-disc",
  author: "Lee",
  principalId: "p-lee",
  text: "thanks!",
  timestamp: "2026-10-21T11:30:00.000Z",
};
const theAnswer: MarkerReply = {
  id: "r-ans",
  author: "Maya",
  principalId: "p-maya",
  text: "EU first\n\nbecause of the pilot",
  timestamp: "2026-10-21T10:00:00.000Z",
};

function answered(over: Partial<Annotation> = {}): Annotation {
  return marker({
    type: "question",
    id: "q-1",
    status: "resolved",
    payload: { prompt: "Which region first?" },
    replies: [discussion, theAnswer],
    ...over,
  });
}

function self(principalId: string, aliases?: string[]): CurrentPrincipal {
  return {
    principalId,
    displayName: "Me",
    email: null,
    principalKind: "user",
    ...(aliases !== undefined ? { aliases } : {}),
  };
}

describe("questionAnswer", () => {
  it("is the last reply of a resolved question, and null otherwise", () => {
    expect(questionAnswer(answered())).toEqual({ reply: theAnswer, index: 1 });
    expect(questionAnswer(answered({ replies: [] }))).toBeNull();
    expect(questionAnswer(answered({ status: "open" }))).toBeNull();
    expect(questionAnswer(marker({ status: "resolved", replies: [discussion] }))).toBeNull();
  });
});

describe("resolved answered question", () => {
  it("shows the answer block with text, the Answered-by pill and a time", () => {
    const { container } = render(<AnnotationChip marker={answered()} now={NOW} />);
    const block = container.querySelector("[data-dm-question-answer='q-1']") as HTMLElement;
    expect(block).not.toBeNull();
    expect(block.textContent).toContain("EU first");
    expect(block.textContent).toContain("because of the pilot");
    expect(block.querySelector("[data-dm-chip-time]")).not.toBeNull();
    expect(container.querySelector("[data-dm-status-pill]")?.textContent).toBe("Answered by Maya");
  });

  it("an answer without a timestamp draws no time", () => {
    const { container } = render(
      <AnnotationChip
        marker={answered({ replies: [{ author: "Maya", text: "EU" }] })}
        now={NOW}
      />
    );
    const block = container.querySelector("[data-dm-question-answer='q-1']") as HTMLElement;
    expect(block.textContent).toContain("EU");
    expect(block.querySelector("[data-dm-chip-time]")).toBeNull();
  });

  it("the thread lists only the discussion reply — the answer is never drawn twice", () => {
    render(<AnnotationChip marker={answered()} now={NOW} />);
    const list = screen.getByRole("list", { name: "Replies" });
    expect(within(list).getByText("thanks!")).toBeTruthy();
    expect(within(list).queryByText("EU first")).toBeNull();
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("an answer-only question draws no Replies list at all", () => {
    render(<AnnotationChip marker={answered({ replies: [theAnswer] })} now={NOW} />);
    expect(screen.queryByRole("list", { name: "Replies" })).toBeNull();
  });

  it("offers Reply, which sends through onReply", async () => {
    const onReply = vi.fn(async () => {});
    const { container } = render(<AnnotationChip marker={answered()} onReply={onReply} now={NOW} />);
    fireEvent.click(container.querySelector("[data-dm-chip-reply='q-1']") as HTMLElement);
    fireEvent.change(screen.getByRole("textbox", { name: "Reply text" }), {
      target: { value: "one more thing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onReply).toHaveBeenCalledWith("q-1", "one more thing", []));
  });

  it("a dismissed question has no Reply", () => {
    const { container } = render(
      <AnnotationChip marker={answered({ replies: [] })} onReply={vi.fn(async () => {})} now={NOW} />
    );
    expect(container.querySelector("[data-dm-chip-reply]")).toBeNull();
    expect(container.querySelector("[data-dm-question-answer]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });
});

describe("orphaned threads", () => {
  it("an orphaned comment keeps Reply and says the quoted text has changed", () => {
    const { container } = render(
      <AnnotationChip
        marker={marker({ anchor: "gone", orphaned: true })}
        onReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(container.querySelector("[data-dm-chip-orphaned-note]")?.textContent).toBe(
      "The quoted text has changed"
    );
  });

  it("an orphaned question keeps Reply but not Answer", () => {
    render(
      <AnnotationChip
        marker={marker({ type: "question", anchor: "gone", orphaned: true, payload: { prompt: "Q?" } })}
        onReply={vi.fn(async () => {})}
        onAnswer={vi.fn()}
        now={NOW}
      />
    );
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Answer" })).toBeNull();
  });

  it("an orphaned suggestion is unchanged: no Reply", () => {
    render(
      <AnnotationChip
        marker={marker({
          type: "suggestion",
          orphaned: true,
          payload: { op: "replace", replacement: "new" },
        })}
        onReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(screen.queryByRole("button", { name: "Reply" })).toBeNull();
  });
});

describe("own reply: Edit and Withdraw", () => {
  const open = marker({ replies: [discussion] });

  it("shows both on the viewer's own reply", () => {
    render(
      <AnnotationChip
        marker={open}
        self={self("p-lee")}
        onEditReply={vi.fn(async () => {})}
        onWithdrawReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(screen.getByRole("button", { name: "Edit your reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Withdraw your reply" })).toBeTruthy();
  });

  it("matches through an alias", () => {
    render(
      <AnnotationChip
        marker={open}
        self={self("user_workos", ["p-lee"])}
        onEditReply={vi.fn(async () => {})}
        onWithdrawReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(screen.getByRole("button", { name: "Edit your reply" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Withdraw your reply" })).toBeTruthy();
  });

  it("another person's reply shows neither", () => {
    const { container } = render(
      <AnnotationChip
        marker={open}
        self={self("p-other")}
        onEditReply={vi.fn(async () => {})}
        onWithdrawReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(container.querySelector("[data-dm-reply-edit]")).toBeNull();
    expect(container.querySelector("[data-dm-reply-withdraw]")).toBeNull();
  });

  it("a reply without an id shows neither", () => {
    const { id: _drop, ...noId } = discussion;
    const { container } = render(
      <AnnotationChip
        marker={marker({ replies: [noId] })}
        self={self("p-lee")}
        onEditReply={vi.fn(async () => {})}
        onWithdrawReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    expect(container.querySelector("[data-dm-reply-edit]")).toBeNull();
    expect(container.querySelector("[data-dm-reply-withdraw]")).toBeNull();
  });

  it("no self, or no handler, shows nothing", () => {
    const { container, rerender } = render(
      <AnnotationChip marker={open} onEditReply={vi.fn(async () => {})} now={NOW} />
    );
    expect(container.querySelector("[data-dm-reply-edit]")).toBeNull();
    rerender(<AnnotationChip marker={open} self={self("p-lee")} now={NOW} />);
    expect(container.querySelector("[data-dm-reply-edit]")).toBeNull();
    expect(container.querySelector("[data-dm-reply-withdraw]")).toBeNull();
  });

  it("hides both while busy", () => {
    const { container } = render(
      <AnnotationChip
        marker={open}
        self={self("p-lee")}
        onEditReply={vi.fn(async () => {})}
        onWithdrawReply={vi.fn(async () => {})}
        busy
        now={NOW}
      />
    );
    expect(container.querySelector("[data-dm-reply-edit]")).toBeNull();
    expect(container.querySelector("[data-dm-reply-withdraw]")).toBeNull();
  });

  it("Edit → Save calls onEditReply with the id, text and mentions, then closes", async () => {
    const onEditReply = vi.fn(async () => {});
    const { container } = render(
      <AnnotationChip marker={open} self={self("p-lee")} onEditReply={onEditReply} now={NOW} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    const box = screen.getByRole("textbox", { name: "Edit your reply" }) as HTMLTextAreaElement;
    expect(box.value).toBe("thanks!");
    const save = container.querySelector("[data-dm-reply-edit-save]") as HTMLButtonElement;
    // Unchanged text cannot be saved.
    expect(save.disabled).toBe(true);
    fireEvent.change(box, { target: { value: "thanks, Maya!" } });
    fireEvent.click(container.querySelector("[data-dm-reply-edit-save]") as HTMLElement);
    await waitFor(() =>
      expect(onEditReply).toHaveBeenCalledWith("c-1", "r-disc", "thanks, Maya!", [])
    );
    await waitFor(() => expect(container.querySelector("[data-dm-reply-edit-save]")).toBeNull());
  });

  it("#1290: an edit that links a listed person says Save will email them; the editor and agents are left out", () => {
    const people = [
      { name: "Marisol Vega", principalId: "p-marisol", principalKind: "user" as const },
      { name: "Lee", principalId: "p-lee", principalKind: "user" as const },
      { name: "Aria", principalId: "p-aria", principalKind: "agent" as const },
    ];
    const { container } = render(
      <AnnotationChip
        marker={open}
        self={self("p-lee")}
        participants={people}
        onEditReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    const box = screen.getByRole("textbox", { name: "Edit your reply" });
    expect(container.querySelector("[data-dm-reply-edit-notify]")).toBeNull();
    fireEvent.change(box, { target: { value: "thanks! @Marisol Vega @Lee @Aria " } });
    expect(container.querySelector("[data-dm-reply-edit-notify]")?.textContent).toBe(
      "Saving will email @Marisol Vega if they can open this document."
    );
  });

  it("#1290: a person the reply already named is not announced again", () => {
    const linked = marker({
      replies: [{ ...discussion, text: "thanks @Marisol Vega", mentions: [{ name: "Marisol Vega", principalId: "p-marisol" }] }],
    });
    const { container } = render(
      <AnnotationChip
        marker={linked}
        self={self("p-lee")}
        participants={[{ name: "Marisol Vega", principalId: "p-marisol", principalKind: "user" }]}
        onEditReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit your reply" }), {
      target: { value: "thanks again @Marisol Vega " },
    });
    expect(container.querySelector("[data-dm-reply-edit-notify]")).toBeNull();
  });

  it("a blank edit cannot be saved", () => {
    const { container } = render(
      <AnnotationChip marker={open} self={self("p-lee")} onEditReply={vi.fn(async () => {})} now={NOW} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit your reply" }), {
      target: { value: "   " },
    });
    expect((container.querySelector("[data-dm-reply-edit-save]") as HTMLButtonElement).disabled).toBe(
      true
    );
  });

  it("a rejected edit keeps the text", async () => {
    const onEditReply = vi.fn(async () => {
      throw new Error("refused");
    });
    const { container } = render(
      <AnnotationChip marker={open} self={self("p-lee")} onEditReply={onEditReply} now={NOW} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit your reply" }), {
      target: { value: "reworded" },
    });
    fireEvent.click(container.querySelector("[data-dm-reply-edit-save]") as HTMLElement);
    await waitFor(() => expect(onEditReply).toHaveBeenCalled());
    await Promise.resolve();
    const box = screen.getByRole("textbox", { name: "Edit your reply" }) as HTMLTextAreaElement;
    expect(box.value).toBe("reworded");
  });

  it("Withdraw → Withdraw calls onWithdrawReply; Keep calls nothing", async () => {
    const onWithdrawReply = vi.fn(async () => {});
    const { container } = render(
      <AnnotationChip
        marker={open}
        self={self("p-lee")}
        onWithdrawReply={onWithdrawReply}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Withdraw your reply" }));
    let confirm = container.querySelector("[data-dm-reply-withdraw-confirm='r-disc']") as HTMLElement;
    expect(confirm.textContent).toContain("Withdraw your reply?");
    fireEvent.click(within(confirm).getByRole("button", { name: "Keep" }));
    expect(onWithdrawReply).not.toHaveBeenCalled();
    expect(container.querySelector("[data-dm-reply-withdraw-confirm]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Withdraw your reply" }));
    confirm = container.querySelector("[data-dm-reply-withdraw-confirm='r-disc']") as HTMLElement;
    fireEvent.click(within(confirm).getByRole("button", { name: "Withdraw" }));
    await waitFor(() => expect(onWithdrawReply).toHaveBeenCalledWith("c-1", "r-disc"));
  });

  it("issue #1249: the control, the confirm and its button share one verb, Withdraw", () => {
    const { container } = render(
      <AnnotationChip
        marker={open}
        self={self("p-lee")}
        onWithdrawReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Withdraw your reply" }));
    const confirm = container.querySelector("[data-dm-reply-withdraw-confirm='r-disc']") as HTMLElement;
    expect(confirm.textContent).not.toMatch(/remove/i);
    expect(within(confirm).queryByRole("button", { name: "Remove" })).toBeNull();
    expect(within(confirm).getByRole("button", { name: "Withdraw" })).toBeTruthy();
  });

  it("withdrawing the answer says the question reopens", () => {
    const { container } = render(
      <AnnotationChip
        marker={answered()}
        self={self("p-maya")}
        onWithdrawReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    const block = container.querySelector("[data-dm-question-answer='q-1']") as HTMLElement;
    fireEvent.click(within(block).getByRole("button", { name: "Withdraw your reply" }));
    expect(container.querySelector("[data-dm-reply-withdraw-confirm='r-ans']")?.textContent).toContain(
      "Withdraw your answer? The question reopens."
    );
  });
});

describe("ResolvedThreadRow", () => {
  it("shows the answer line, and its Reply calls onExpandReply", () => {
    const onExpandReply = vi.fn();
    const { container } = render(
      <ResolvedThreadRow marker={answered()} now={NOW} onExpandReply={onExpandReply} />
    );
    const line = container.querySelector("[data-dm-resolved-answer='q-1']") as HTMLElement;
    expect(line.textContent).toContain("EU first — Maya");
    expect(line.querySelector("[data-dm-chip-time]")).not.toBeNull();
    const reply = screen.getByRole("button", { name: "Reply to Which region first?" });
    expect(reply.getAttribute("data-dm-resolved-reply")).toBe("q-1");
    fireEvent.click(reply);
    expect(onExpandReply).toHaveBeenCalledWith("q-1");
  });

  // #1286: the collapsed row showed the choice alone. The because line is the
  // part a reader would paste into a decision table, and a reply that came
  // after the answer (the server keeps the answer LAST) was invisible.
  it("shows the answer's because line, and counts the thread's other replies (#1286)", () => {
    const { container } = render(<ResolvedThreadRow marker={answered()} now={NOW} />);
    const because = container.querySelector("[data-dm-resolved-because='q-1']") as HTMLElement;
    expect(because).not.toBeNull();
    expect(because.textContent).toBe("because of the pilot");
    const more = container.querySelector("[data-dm-resolved-more='q-1']") as HTMLElement;
    expect(more).not.toBeNull();
    expect(more.textContent).toBe("1 more reply");
  });

  it("joins a multi-line because into one line, and pluralises the count (#1286)", () => {
    const answer: MarkerReply = { ...theAnswer, text: "EU first\n\nthe pilot is there\nand so is Ops" };
    const { container } = render(
      <ResolvedThreadRow
        marker={answered({ replies: [discussion, { ...discussion, id: "r-2" }, answer] })}
        now={NOW}
      />
    );
    expect(container.querySelector("[data-dm-resolved-because='q-1']")?.textContent).toBe(
      "the pilot is there and so is Ops"
    );
    expect(container.querySelector("[data-dm-resolved-more='q-1']")?.textContent).toBe(
      "2 more replies"
    );
  });

  it("draws no because line or count when the answer is the choice alone (#1286)", () => {
    const { container } = render(
      <ResolvedThreadRow marker={answered({ replies: [{ ...theAnswer, text: "EU first" }] })} now={NOW} />
    );
    expect(container.querySelector("[data-dm-resolved-answer='q-1']")?.textContent).toContain(
      "EU first — Maya"
    );
    expect(container.querySelector("[data-dm-resolved-because]")).toBeNull();
    expect(container.querySelector("[data-dm-resolved-more]")).toBeNull();
  });

  it("draws no Reply without onExpandReply, and no answer line on other rows", () => {
    const { container, rerender } = render(<ResolvedThreadRow marker={answered()} now={NOW} />);
    expect(container.querySelector("[data-dm-resolved-reply]")).toBeNull();
    rerender(
      <ResolvedThreadRow
        marker={marker({ status: "resolved", replies: [discussion] })}
        now={NOW}
        onExpandReply={vi.fn()}
      />
    );
    expect(container.querySelector("[data-dm-resolved-answer]")).toBeNull();
    expect(container.querySelector("[data-dm-resolved-reply]")).toBeNull();
  });
});

describe("own reply: review fixes (#1188)", () => {
  it("an edit keeps a stored mention's id when the person was renamed since", async () => {
    const raj = { name: "Raj Mehta", principalId: "user_raj" };
    const reply: MarkerReply = { ...discussion, text: "@Raj Mehta can you check?", mentions: [raj] };
    const onEditReply = vi.fn(async () => {});
    const { container } = render(
      <AnnotationChip
        marker={marker({ replies: [reply] })}
        self={self("p-lee")}
        participants={[{ name: "Raj M.", principalId: "user_raj" }]}
        onEditReply={onEditReply}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit your reply" }), {
      target: { value: "@Raj Mehta can you check this?" },
    });
    fireEvent.click(container.querySelector("[data-dm-reply-edit-save]") as HTMLElement);
    await waitFor(() =>
      expect(onEditReply).toHaveBeenCalledWith("c-1", "r-disc", "@Raj Mehta can you check this?", [raj])
    );
  });

  it("an edit keeps a stored name-only mention whole, though the picker no longer lists it (#1289)", async () => {
    const dana = { name: "Dana Whitfield" };
    const reply: MarkerReply = { ...discussion, text: "@Dana Whitfield can you check?", mentions: [dana] };
    const onEditReply = vi.fn(async () => {});
    const { container } = render(
      <AnnotationChip
        marker={marker({ replies: [reply] })}
        self={self("p-lee")}
        participants={[{ name: "Dana Smith", principalId: "01DS" }]}
        onEditReply={onEditReply}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit your reply" }), {
      target: { value: "@Dana Whitfield can you check this?" },
    });
    fireEvent.click(container.querySelector("[data-dm-reply-edit-save]") as HTMLElement);
    await waitFor(() =>
      expect(onEditReply).toHaveBeenCalledWith("c-1", "r-disc", "@Dana Whitfield can you check this?", [dana])
    );
  });

  it("an edit keeps a stored group mention while the groups list is empty", async () => {
    const design = { name: "Design Team", groupId: "g-design" };
    const reply: MarkerReply = { ...discussion, text: "@Design Team thoughts?", mentions: [design] };
    const onEditReply = vi.fn(async () => {});
    const { container } = render(
      <AnnotationChip
        marker={marker({ replies: [reply] })}
        self={self("p-lee")}
        participants={[]}
        onEditReply={onEditReply}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Edit your reply" }), {
      target: { value: "@Design Team any thoughts?" },
    });
    fireEvent.click(container.querySelector("[data-dm-reply-edit-save]") as HTMLElement);
    await waitFor(() =>
      expect(onEditReply).toHaveBeenCalledWith("c-1", "r-disc", "@Design Team any thoughts?", [design])
    );
  });

  it("an open edit or Remove step on a reply that disappears is dropped, not revived", () => {
    const { container, rerender } = render(
      <AnnotationChip
        marker={marker({ replies: [discussion] })}
        self={self("p-lee")}
        onEditReply={vi.fn(async () => {})}
        onWithdrawReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    expect(container.querySelector("[data-dm-reply-editing='r-disc']")).not.toBeNull();
    const props = { self: self("p-lee"), onEditReply: vi.fn(async () => {}), onWithdrawReply: vi.fn(async () => {}), now: NOW };
    rerender(<AnnotationChip marker={marker({ replies: [] })} {...props} />);
    rerender(<AnnotationChip marker={marker({ replies: [discussion] })} {...props} />);
    expect(container.querySelector("[data-dm-reply-editing]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Withdraw your reply" }));
    expect(container.querySelector("[data-dm-reply-withdraw-confirm='r-disc']")).not.toBeNull();
    rerender(<AnnotationChip marker={marker({ replies: [] })} {...props} />);
    rerender(<AnnotationChip marker={marker({ replies: [discussion] })} {...props} />);
    expect(container.querySelector("[data-dm-reply-withdraw-confirm]")).toBeNull();
  });

  it("during the Resolve Undo strip a just-resolved question's last reply stays in the thread", () => {
    const only: MarkerReply = { ...discussion, text: "I'll check with legal" };
    const openQ = marker({ type: "question", id: "q-1", payload: { prompt: "Ship it?" }, replies: [only] });
    const props = { onResolve: vi.fn(), onReopen: vi.fn(), now: NOW };
    const { container, rerender } = render(<AnnotationChip marker={openQ} {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
    fireEvent.click(
      within(screen.getByRole("menu", { name: "Thread actions" })).getByRole("menuitem", { name: "Resolve" })
    );
    rerender(<AnnotationChip marker={{ ...openQ, status: "resolved" }} {...props} />);
    expect(container.querySelector("[data-dm-resolve-undo]")).not.toBeNull();
    const list = screen.getByRole("list", { name: "Replies" });
    expect(within(list).getByText("I'll check with legal")).toBeTruthy();
    expect(container.querySelector("[data-dm-question-answer]")).toBeNull();
  });
});

// #1247: the composer the reader just asked for takes focus, as the top-level
// Comment composer does — Reply, Answer and "Edit your reply". It is focused
// on the OPENING (a click, or the Resolved row's Reply mounting the chip with
// its composer open), never on a remount: `busy` is panel-wide, so another
// thread's op unmounts and remounts an open composer, and focusing it then
// would pull the caret out of wherever the reader went.
describe("#1247: an opened composer takes focus", () => {
  it("Reply focuses the Reply text box", () => {
    render(<AnnotationChip marker={marker()} onReply={vi.fn(async () => {})} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Reply text" }));
  });

  it("Answer focuses the Answer text box; Reply beside it focuses the Reply text box", () => {
    const q = marker({ type: "question", id: "q-1", payload: { prompt: "Which region?" } });
    render(<AnnotationChip marker={q} onAnswer={vi.fn()} onReply={vi.fn(async () => {})} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "Answer" }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Answer text" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Reply text" }));
  });

  it("Edit your reply focuses the edit box", () => {
    render(
      <AnnotationChip
        marker={marker({ replies: [discussion] })}
        self={self("p-lee")}
        onEditReply={vi.fn(async () => {})}
        now={NOW}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Edit your reply" }));
  });

  it("the Resolved row's Reply mounts the chip with its Reply box focused", () => {
    render(<AnnotationChip marker={answered()} onReply={vi.fn(async () => {})} openReplyOnMount now={NOW} />);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Reply text" }));
  });

  it("the Resolved row's Reply opened while the panel is busy focuses the box when it draws", () => {
    const props = { marker: answered(), onReply: vi.fn(async () => {}), openReplyOnMount: true, now: NOW };
    const { rerender } = render(<AnnotationChip {...props} busy />);
    expect(screen.queryByRole("textbox", { name: "Reply text" })).toBeNull();
    rerender(<AnnotationChip {...props} />);
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Reply text" }));
  });

  it("an open composer that remounts after a busy spell does not take focus back", () => {
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    try {
      const props = {
        marker: marker({ replies: [discussion] }),
        self: self("p-lee"),
        onReply: vi.fn(async () => {}),
        onEditReply: vi.fn(async () => {}),
        now: NOW,
      };
      const { rerender } = render(<AnnotationChip {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "Reply" }));
      outside.focus();
      rerender(<AnnotationChip {...props} busy />);
      rerender(<AnnotationChip {...props} />);
      expect(screen.getByRole("textbox", { name: "Reply text" })).toBeTruthy();
      expect(document.activeElement).toBe(outside);

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Edit your reply" }));
      outside.focus();
      rerender(<AnnotationChip {...props} busy />);
      rerender(<AnnotationChip {...props} />);
      expect(screen.getByRole("textbox", { name: "Edit your reply" })).toBeTruthy();
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("a question's on-card Because line does not take focus when the card draws", () => {
    const q = marker({ type: "question", id: "q-1", payload: { prompt: "Which?", options: ["EU", "US"] } });
    render(<AnnotationChip marker={q} onAnswer={vi.fn()} now={NOW} />);
    expect(screen.getByRole("textbox", { name: "Because (optional)" })).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });
});
