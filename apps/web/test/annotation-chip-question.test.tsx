// @vitest-environment jsdom
//
// question-markers spec (#250) D2 + D5: the desktop chip gives a question a
// face of its own — a type badge, its choices as answer buttons, Answer
// (reply + resolve in one op) beside Reply (appends, leaves open), an
// honest resolved pill ("Answered by <name>" / "Dismissed"), and Reopen.
//
// The comment chip must be UNCHANGED by all of it — that is the last test
// here, and it is the one that would catch a badge or control leaking onto
// every marker type.

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, fireEvent, cleanup, within } from "@testing-library/react";
import { AnnotationChip, annotationChipLabel } from "../src/ui/annotation-chip";
import type { Annotation } from "@draftmesh/contracts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function question(over: Partial<Annotation> = {}): Annotation {
  return {
    type: "question",
    id: "q-1",
    author: "Dana",
    status: "open",
    replies: [],
    payload: { prompt: "Which region first?" },
    spliceByteOffset: 0,
    ...over,
  };
}

/** The "⋯" menu holds everything that is not the one primary verb (#406). */
function openMenu(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "Thread actions" }));
  return screen.getByRole("menu", { name: "Thread actions" });
}

describe("question chip — the headline says what it is", () => {
  it("the verb phrase reads 'asked a question' and the prompt is the body", () => {
    // #406: the standalone "Question" type badge is gone — a badge beside a
    // prompt said the same thing twice. The headline verb carries it now.
    const { container } = render(<AnnotationChip marker={question()} />);
    expect(container.querySelector("[data-dm-chip-verb]")?.textContent).toBe("asked a question");
    expect(screen.queryByText("Question")).toBeNull();
    expect(screen.getByText("Which region first?")).toBeTruthy();
  });
});

describe("question chip — choices answer with their label", () => {
  const withOptions = question({ payload: { prompt: "Which region first?", options: ["EU", "US"] } });

  it("renders each choice as a button; one click answers with that label", () => {
    const onAnswer = vi.fn();
    render(<AnnotationChip marker={withOptions} onAnswer={onAnswer} />);
    expect(screen.getByRole("button", { name: "EU" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "US" }));
    // The label IS the answer text — plain reply text, no new reply key.
    expect(onAnswer).toHaveBeenCalledWith("q-1", "US");
  });

  it("renders no choices without an onAnswer handler (never a dead button)", () => {
    render(<AnnotationChip marker={withOptions} onReply={vi.fn(async () => {})} />);
    expect(screen.queryByRole("button", { name: "EU" })).toBeNull();
  });

  it("renders no choices on a RESOLVED question (the answer is on the thread)", () => {
    render(
      <AnnotationChip
        marker={{ ...withOptions, status: "resolved", replies: [{ author: "Maya", text: "EU" }] }}
        onAnswer={vi.fn()}
      />
    );
    expect(screen.queryByRole("button", { name: "EU" })).toBeNull();
  });

  it("renders no choices on an ORPHANED question (an answer is a reply — it needs the anchor)", () => {
    render(<AnnotationChip marker={{ ...withOptions, orphaned: true }} onAnswer={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "EU" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Answer" })).toBeNull();
  });
});

describe("question chip — a 'Because…' line rides on the one-click choice (#1173)", () => {
  const SLIPS = question({
    payload: { prompt: "Does the launch hold?", options: ["Holds", "Slips — new date below"] },
  });
  const MAYA = { name: "Maya", principalId: "01H" };

  function becauseField(): HTMLTextAreaElement {
    return screen.getByRole("textbox", { name: "Because (optional)" }) as HTMLTextAreaElement;
  }

  it("draws an optional one-line field above the choices, with its hook and placeholder", () => {
    const { container } = render(<AnnotationChip marker={SLIPS} onAnswer={vi.fn()} />);
    const wrap = container.querySelector("[data-dm-question-because]") as HTMLElement;
    expect(wrap).not.toBeNull();
    const field = becauseField();
    expect(wrap.contains(field)).toBe(true);
    expect(field.getAttribute("rows")).toBe("1");
    expect(field.getAttribute("placeholder")).toBe("Because… (optional)");
    // Above the choices, in document order.
    const options = container.querySelector("[data-dm-question-options]") as HTMLElement;
    expect(field.compareDocumentPosition(options) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("with the field empty, one click sends exactly the label — no mentions argument", () => {
    const onAnswer = vi.fn();
    render(<AnnotationChip marker={SLIPS} onAnswer={onAnswer} participants={[MAYA]} />);
    fireEvent.click(screen.getByRole("button", { name: "Slips — new date below" }));
    expect(onAnswer.mock.calls).toEqual([["q-1", "Slips — new date below"]]);
  });

  it("whitespace alone is not a note: the label goes alone and the name stays plain", () => {
    const onAnswer = vi.fn();
    render(<AnnotationChip marker={SLIPS} onAnswer={onAnswer} />);
    fireEvent.change(becauseField(), { target: { value: "   " } });
    const btn = screen.getByRole("button", { name: "Holds" });
    fireEvent.click(btn);
    expect(onAnswer.mock.calls).toEqual([["q-1", "Holds"]]);
  });

  it("with a line typed, ONE click sends label + blank line + line, and the line's mentions", async () => {
    const onAnswer = vi.fn(async () => {});
    render(<AnnotationChip marker={SLIPS} onAnswer={onAnswer} participants={[MAYA]} />);
    const field = becauseField();
    const line = "Dec 1, cc @Maya";
    fireEvent.change(field, { target: { value: line, selectionStart: line.length, selectionEnd: line.length } });
    fireEvent.keyDown(field, { key: "Escape" }); // dismiss the mention typeahead
    // The choice's accessible name says the note rides along.
    const btn = screen.getByRole("button", { name: "Slips — new date below, with your note" });
    expect(btn.textContent).toBe("Slips — new date below");
    fireEvent.click(btn);
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith("q-1", "Slips — new date below\n\nDec 1, cc @Maya", [MAYA]);
    // Cleared once the op resolves.
    await vi.waitFor(() => expect(becauseField().value).toBe(""));
    expect(screen.getByRole("button", { name: "Holds" })).toBeTruthy();
  });

  it("a failed answer keeps the typed line", async () => {
    let fail: (e: Error) => void = () => {};
    const onAnswer = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        })
    );
    render(<AnnotationChip marker={SLIPS} onAnswer={onAnswer} />);
    fireEvent.change(becauseField(), { target: { value: "Dec 1" } });
    fireEvent.click(screen.getByRole("button", { name: "Slips — new date below, with your note" }));
    // A note with no @-mention still carries the (empty) mentions list, as
    // the composer's Send answer does.
    expect(onAnswer).toHaveBeenCalledWith("q-1", "Slips — new date below\n\nDec 1", []);
    fail(new Error("412"));
    await new Promise((r) => setTimeout(r, 0));
    expect(becauseField().value).toBe("Dec 1");
  });

  it("no field where the choices are not offered (no onAnswer)", () => {
    const { container } = render(<AnnotationChip marker={SLIPS} onReply={vi.fn(async () => {})} />);
    expect(container.querySelector("[data-dm-question-because]")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Because (optional)" })).toBeNull();
  });

  it("a question without choices draws no Because field", () => {
    const { container } = render(<AnnotationChip marker={question()} onAnswer={vi.fn()} />);
    expect(container.querySelector("[data-dm-question-because]")).toBeNull();
  });
});

describe("question chip — Answer vs Reply submit to different callbacks", () => {
  it("Answer opens the compose box and submits via onAnswer, with mentions", () => {
    const onAnswer = vi.fn();
    const onReply = vi.fn(async () => {});
    render(
      <AnnotationChip
        marker={question()}
        onAnswer={onAnswer}
        onReply={onReply}
        participants={[{ name: "Maya", principalId: "01H" }]}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Answer" }));
    const ta = screen.getByLabelText("Answer text") as HTMLTextAreaElement;
    const text = "EU, ask @Maya";
    fireEvent.change(ta, { target: { value: text, selectionStart: text.length, selectionEnd: text.length } });
    fireEvent.keyDown(ta, { key: "Escape" }); // dismiss the mention typeahead
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));

    expect(onAnswer).toHaveBeenCalledWith("q-1", text, [{ name: "Maya", principalId: "01H" }]);
    expect(onReply).not.toHaveBeenCalled();
  });

  it("without onAnswer the primary falls back to Reply, which submits via onReply", () => {
    // #406: exactly ONE primary. A question that CAN be answered offers
    // Answer; a surface that only allows discussion offers Reply.
    const onReply = vi.fn(async () => {});
    render(<AnnotationChip marker={question()} onReply={onReply} />);
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    fireEvent.change(screen.getByLabelText("Reply text"), { target: { value: "not sure yet" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(onReply).toHaveBeenCalledWith("q-1", "not sure yet", []);
  });

  it("with BOTH handlers Answer is the filled primary and Reply an outlined secondary (#1168)", () => {
    const onAnswer = vi.fn();
    const onReply = vi.fn(async () => {});
    render(<AnnotationChip marker={question()} onAnswer={onAnswer} onReply={onReply} />);
    const answer = screen.getByRole("button", { name: "Answer" });
    expect(answer.className).toContain("dm-btn-primary");
    const reply = screen.getByRole("button", { name: "Reply" });
    expect(reply.className).not.toContain("dm-btn-primary");
    expect(reply.getAttribute("data-dm-chip-reply")).toBe("q-1");

    // Reply opens the REPLY composer and submits through onReply — the
    // question stays open.
    fireEvent.click(reply);
    fireEvent.change(screen.getByLabelText("Reply text"), { target: { value: "checking with legal" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(onReply).toHaveBeenCalledWith("q-1", "checking with legal", []);
    expect(onAnswer).not.toHaveBeenCalled();
  });

  it("a failed answer keeps the typed text for correction", async () => {
    const onAnswer = vi.fn(async () => { throw new Error("412"); });
    render(<AnnotationChip marker={question()} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole("button", { name: "Answer" }));
    fireEvent.change(screen.getByLabelText("Answer text"), { target: { value: "EU" } });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    await Promise.resolve();
    await Promise.resolve();
    expect((screen.getByLabelText("Answer text") as HTMLTextAreaElement).value).toBe("EU");
  });
});

describe("question chip — resolved reads as answered or dismissed", () => {
  it("resolved WITH replies: 'Answered by <last reply author>' and the label says answered", () => {
    const m = question({
      status: "resolved",
      replies: [{ author: "Maya", text: "EU" }, { author: "Raj", text: "Agreed — EU" }],
    });
    render(<AnnotationChip marker={m} />);
    expect(screen.getByText("Answered by Raj")).toBeTruthy();
    expect(screen.queryByText("resolved")).toBeNull();
    expect(annotationChipLabel(m)).toBe("question, answered, 2 replies");
  });

  it("resolved WITHOUT replies: 'Dismissed'", () => {
    const m = question({ status: "resolved" });
    render(<AnnotationChip marker={m} />);
    expect(screen.getByText("Dismissed")).toBeTruthy();
    expect(annotationChipLabel(m)).toBe("question, dismissed");
  });

  it("an open question's label is unchanged, and it carries NO status pill", () => {
    expect(annotationChipLabel(question())).toBe("question, open");
    const { container } = render(<AnnotationChip marker={question()} />);
    // #406: the pill is for resolved threads only — "open" was the default
    // state printed on every card.
    expect(container.querySelector("[data-dm-status-pill]")).toBeNull();
  });
});

describe("question chip — Reopen (now a ⋯ menu row)", () => {
  it("a resolved question offers Reopen; it calls onReopen with the marker id", () => {
    const onReopen = vi.fn();
    render(<AnnotationChip marker={question({ status: "resolved" })} onReopen={onReopen} />);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Reopen" }));
    expect(onReopen).toHaveBeenCalledWith("q-1");
  });

  it("an ORPHANED resolved question STILL offers Reopen (status-only, like Resolve)", () => {
    // Deliberate asymmetry with canAnswer: an answer is a reply and needs the
    // anchor; reopening only writes a status, and an orphaned question is
    // exactly one someone would want back open. Mirrors canResolve, which has
    // always allowed orphaned markers.
    const onReopen = vi.fn();
    render(<AnnotationChip marker={question({ status: "resolved", orphaned: true })} onReopen={onReopen} />);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Reopen" }));
    expect(onReopen).toHaveBeenCalledWith("q-1");
  });

  it("an OPEN question offers no Reopen", () => {
    render(<AnnotationChip marker={question()} onReopen={vi.fn()} />);
    expect(within(openMenu()).queryByRole("menuitem", { name: "Reopen" })).toBeNull();
  });
});

describe("comment chips are untouched by any of this", () => {
  const comment: Annotation = {
    type: "comment",
    id: "c-1",
    author: "Maya",
    status: "open",
    replies: [],
    payload: { text: "Looks good" },
    spliceByteOffset: 0,
  };

  it("no Answer control and no option buttons — even with the handlers present", () => {
    const { container } = render(
      <AnnotationChip marker={comment} onAnswer={vi.fn()} onReply={vi.fn(async () => {})} onReopen={vi.fn()} />
    );
    expect(container.querySelector("[data-dm-chip-verb]")?.textContent).toBe("commented");
    expect(screen.queryByRole("button", { name: "Answer" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
  });

  it("a resolved comment still reads 'resolved', never 'Dismissed'", () => {
    const m: Annotation = { ...comment, status: "resolved" };
    const { container } = render(<AnnotationChip marker={m} onReopen={vi.fn()} />);
    expect(container.querySelector("[data-dm-status-pill]")?.textContent).toBe("resolved");
    expect(screen.queryByText("Dismissed")).toBeNull();
    expect(annotationChipLabel(m)).toBe("comment, resolved");
  });

  it("#406: Reopen is offered on ANY resolved thread with an onReopen, not just questions", () => {
    // The menu row is gated on status + handler, which is also what makes it
    // the Undo arm of one-click resolve.
    const onReopen = vi.fn();
    render(<AnnotationChip marker={{ ...comment, status: "resolved" }} onReopen={onReopen} />);
    fireEvent.click(within(openMenu()).getByRole("menuitem", { name: "Reopen" }));
    expect(onReopen).toHaveBeenCalledWith("c-1");
  });
});

describe("question chip — a refused answer speaks on the card (#445)", () => {
  const withOptions = question({ payload: { prompt: "Which region first?", options: ["EU", "US"] } });

  it("renders the refusal under the card that was clicked, as an alert", () => {
    render(
      <AnnotationChip
        marker={withOptions}
        onAnswer={vi.fn()}
        refusal="Your answer wasn't recorded. It's addressed to someone else."
      />
    );
    const alert = screen.getByRole("alert");
    expect(alert.getAttribute("data-dm-chip-refusal")).toBe("q-1");
    expect(alert.textContent).toBe("Your answer wasn't recorded. It's addressed to someone else.");
    // The choices stay — a reply, or a later answer, is still the reader's.
    expect(screen.getByRole("button", { name: "EU" })).toBeTruthy();
  });

  it("renders nothing without a refusal", () => {
    render(<AnnotationChip marker={withOptions} onAnswer={vi.fn()} refusal={null} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #1168: Answer, the choices and ⋯ Resolve follow the door's close-right
// ---------------------------------------------------------------------------

describe("question chip — Answer follows the door's close-right (#1168)", () => {
  const KENJI_BY_NAME = question({
    principalId: "p_dana",
    payload: { prompt: "Which region first?", options: ["EU", "US"] },
    mentions: [{ name: "Kenji Watanabe" }],
  });

  function viewer(principalId: string) {
    return {
      principalId,
      displayName: "Viewer",
      email: null,
      principalKind: "user" as const,
      aliases: [],
    };
  }

  function renderChip(marker: Annotation, props: { self?: ReturnType<typeof viewer>; canEdit?: boolean }) {
    return render(
      <AnnotationChip
        marker={marker}
        onAnswer={vi.fn()}
        onReply={vi.fn(async () => {})}
        onResolve={vi.fn()}
        {...props}
      />
    );
  }

  it("a name-only mention, a non-party viewer below edit: no Answer, no choices, Reply primary, no Resolve", () => {
    const { container } = renderChip(KENJI_BY_NAME, { self: viewer("p_kenji"), canEdit: false });
    expect(screen.queryByRole("button", { name: "Answer" })).toBeNull();
    expect(screen.queryByRole("button", { name: "EU" })).toBeNull();
    expect(container.querySelector("[data-dm-question-options]")).toBeNull();
    const reply = screen.getByRole("button", { name: "Reply" });
    expect(reply.className).toContain("dm-btn-primary");
    expect(container.querySelector("[data-dm-chip-reply]")).toBeNull();
    const menu = openMenu();
    expect(within(menu).queryByRole("menuitem", { name: "Resolve" })).toBeNull();
  });

  it("the same marker for an editor offers Answer (with Reply beside it) and Resolve", () => {
    renderChip(KENJI_BY_NAME, { self: viewer("p_kenji"), canEdit: true });
    expect(screen.getByRole("button", { name: "Answer" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "EU" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(within(openMenu()).getByRole("menuitem", { name: "Resolve" })).toBeTruthy();
  });

  it("a viewer the envelope mentions BY ID is a party: Answer offered", () => {
    const byId = question({
      principalId: "p_dana",
      mentions: [{ name: "Kenji Watanabe", principalId: "p_kenji" }],
    });
    renderChip(byId, { self: viewer("p_kenji"), canEdit: false });
    expect(screen.getByRole("button", { name: "Answer" })).toBeTruthy();
    expect(within(openMenu()).getByRole("menuitem", { name: "Resolve" })).toBeTruthy();
  });

  it("the asker is a party: Answer offered", () => {
    renderChip(KENJI_BY_NAME, { self: viewer("p_dana"), canEdit: false });
    expect(screen.getByRole("button", { name: "Answer" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "EU" })).toBeTruthy();
  });

  it("an unknown viewer (self unset) is not gated: Answer offered", () => {
    render(
      <AnnotationChip
        marker={KENJI_BY_NAME}
        onAnswer={vi.fn()}
        onReply={vi.fn(async () => {})}
        canEdit={false}
        self={undefined}
      />
    );
    expect(screen.getByRole("button", { name: "Answer" })).toBeTruthy();
  });

  it("an UNADDRESSED question keeps the plain comment rule below edit: Answer offered", () => {
    renderChip(question({ principalId: "p_dana" }), { self: viewer("p_kenji"), canEdit: false });
    expect(screen.getByRole("button", { name: "Answer" })).toBeTruthy();
    expect(within(openMenu()).getByRole("menuitem", { name: "Resolve" })).toBeTruthy();
  });
});

// Phase 4: who must decide, and how an agent's answer is bylined.
describe("question chip — human decision (Phase 4)", () => {
  it("an open question that requires a human shows the badge in its header", () => {
    const { container } = render(<AnnotationChip marker={question({ requires: "human" })} />);
    const badge = container.querySelector('[data-dm-human-decision="q-1"]');
    expect(badge?.textContent).toBe("Human decision");
    expect(badge?.getAttribute("title")).toBe("An agent cannot make this decision.");
    expect(badge?.closest("[data-dm-chip-headline-what]")).not.toBeNull();
  });

  it("an addressee requirement names the assignee", () => {
    const { container } = render(
      <AnnotationChip marker={question({ requires: "addressee", assignedTo: { name: "Dana", principalId: "p-dana" } })} />
    );
    expect(container.querySelector("[data-dm-human-decision]")?.textContent).toBe("Decision by Dana");
  });

  it("no requirement, or a resolved question, shows no badge", () => {
    const { container, rerender } = render(<AnnotationChip marker={question()} />);
    expect(container.querySelector("[data-dm-human-decision]")).toBeNull();
    rerender(
      <AnnotationChip
        marker={question({ requires: "human", status: "resolved", replies: [{ author: "Raj", text: "EU" }] })}
      />
    );
    expect(container.querySelector("[data-dm-human-decision]")).toBeNull();
  });

  it("an agent's answer for someone reads 'Answered by <agent> (agent, for <person>)'", () => {
    const m = question({
      status: "resolved",
      replies: [
        {
          author: "release-bot",
          principalKind: "agent",
          onBehalfOf: { name: "Sasha", principalId: "u-sasha" },
          text: "EU",
        },
      ],
    });
    render(<AnnotationChip marker={m} />);
    expect(screen.getByText("Answered by release-bot (agent, for Sasha)")).toBeTruthy();
  });
});
