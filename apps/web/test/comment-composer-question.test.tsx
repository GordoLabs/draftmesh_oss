// @vitest-environment jsdom
//
// #250 D1: CommentComposer in QUESTION mode — the Ask composer. Comment mode
// is covered by the full-App flow tests; what is composer-local and untested
// elsewhere is the Choices parsing/validation, the Assign-to picker emitting a
// PrincipalRef, and the shape of the draft handed to onSubmitQuestion.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CommentComposer,
  parseQuestionChoices,
  MAX_QUESTION_CHOICES,
} from "../src/ui/comment-composer";

afterEach(() => {
  cleanup();
});

const ANCHOR = { quote: "ship by Q3", spliceByteOffset: 10 };

function renderQuestionComposer(
  over: Partial<Parameters<typeof CommentComposer>[0]> = {}
): { onSubmitQuestion: ReturnType<typeof vi.fn> } {
  const onSubmitQuestion = vi.fn();
  render(
    <CommentComposer
      anchor={ANCHOR}
      quote={ANCHOR.quote}
      mode="question"
      onSubmit={vi.fn()}
      onSubmitQuestion={onSubmitQuestion}
      onCancel={vi.fn()}
      submitting={false}
      participants={[]}
      {...over}
    />
  );
  return { onSubmitQuestion };
}

// ---------------------------------------------------------------------------
// parseQuestionChoices — the pure rule (spec D1)
// ---------------------------------------------------------------------------

describe("parseQuestionChoices", () => {
  it("splits on lines, trims, drops blanks and preserves order", () => {
    expect(parseQuestionChoices("  Q3 \n\n Q4\n   \nQ1")).toEqual({
      options: ["Q3", "Q4", "Q1"],
    });
  });

  it("de-duplicates exact duplicates, first occurrence wins", () => {
    expect(parseQuestionChoices("Yes\nNo\nYes\n  No  ")).toEqual({
      options: ["Yes", "No"],
    });
  });

  it("returns no options and no error for an empty field", () => {
    expect(parseQuestionChoices("")).toEqual({ options: [] });
    expect(parseQuestionChoices("   \n  ")).toEqual({ options: [] });
  });

  it("errors above the 8-choice cap rather than silently truncating", () => {
    const raw = Array.from({ length: MAX_QUESTION_CHOICES + 1 }, (_, i) => `c${i}`).join("\n");
    const result = parseQuestionChoices(raw);
    expect(result.error).toBeDefined();
    // The over-cap entries are still returned — the composer blocks submit on
    // `error`; it must never send a quietly-shortened list.
    expect(result.options).toHaveLength(MAX_QUESTION_CHOICES + 1);
  });

  it("errors on a choice longer than 120 characters", () => {
    const result = parseQuestionChoices("ok\n" + "x".repeat(121));
    expect(result.error).toBeDefined();
  });

  it("counts length AFTER trimming (padding is not an error)", () => {
    const result = parseQuestionChoices("   " + "x".repeat(120) + "   ");
    expect(result.error).toBeUndefined();
    expect(result.options).toEqual(["x".repeat(120)]);
  });
});

// ---------------------------------------------------------------------------
// Question mode rendering + submit
// ---------------------------------------------------------------------------

describe("CommentComposer question mode", () => {
  it("renders the Ask header, the prompt field, Choices and an Ask submit button", () => {
    renderQuestionComposer();
    expect(screen.getByRole("form", { name: "Ask a question" })).not.toBeNull();
    expect(screen.getByRole("textbox", { name: "Question" })).not.toBeNull();
    expect(screen.getByRole("textbox", { name: "Choices" })).not.toBeNull();
    expect(screen.getByRole("button", { name: "Ask" })).not.toBeNull();
  });

  it("shows none of that in comment mode (default)", () => {
    render(
      <CommentComposer
        anchor={ANCHOR}
        quote={ANCHOR.quote}
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        submitting={false}
        participants={[]}
      />
    );
    expect(screen.getByRole("form", { name: "Add comment" })).not.toBeNull();
    expect(screen.queryByRole("textbox", { name: "Choices" })).toBeNull();
    expect(screen.getByRole("button", { name: "Comment" })).not.toBeNull();
  });

  it("keeps submit disabled until the prompt is non-empty", () => {
    renderQuestionComposer();
    const submit = screen.getByRole("button", { name: "Ask" });
    expect(submit.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), {
      target: { value: "Which quarter?" },
    });
    expect(screen.getByRole("button", { name: "Ask" }).hasAttribute("disabled")).toBe(false);
  });

  it("blocks submit and shows inline copy when Choices fail validation", () => {
    renderQuestionComposer();
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), {
      target: { value: "Which quarter?" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Choices" }), {
      target: { value: Array.from({ length: 9 }, (_, i) => `c${i}`).join("\n") },
    });
    expect(screen.getByRole("alert").textContent).toContain("at most 8 choices");
    expect(screen.getByRole("button", { name: "Ask" }).hasAttribute("disabled")).toBe(true);
  });

  it("submits the prompt and the parsed, de-duplicated choices", () => {
    const { onSubmitQuestion } = renderQuestionComposer();
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), {
      target: { value: "Which quarter?" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Choices" }), {
      target: { value: " Q3 \n\nQ4\nQ3" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(onSubmitQuestion).toHaveBeenCalledTimes(1);
    expect(onSubmitQuestion.mock.calls[0]![0]).toEqual({
      prompt: "Which quarter?",
      options: ["Q3", "Q4"],
      assignedTo: null,
      mentions: [],
    });
  });

  it("emits the picked PrincipalRef as assignedTo", () => {
    const participants = [
      { name: "Dana", principalId: "p-dana" },
      { name: "Reviewer Bot", principalId: "p-bot", principalKind: "agent" as const },
    ];
    const { onSubmitQuestion } = renderQuestionComposer({ participants });

    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), {
      target: { value: "Ship?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Assign to" }));
    fireEvent.click(screen.getByRole("button", { name: "Reviewer Bot" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));

    expect(onSubmitQuestion.mock.calls[0]![0].assignedTo).toEqual({
      name: "Reviewer Bot",
      principalId: "p-bot",
      principalKind: "agent",
    });
  });

  it("Clear removes a chosen assignee (back to null)", () => {
    const participants = [{ name: "Dana", principalId: "p-dana" }];
    const { onSubmitQuestion } = renderQuestionComposer({ participants });
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), {
      target: { value: "Ship?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Assign to" }));
    fireEvent.click(screen.getByRole("button", { name: "Dana" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(onSubmitQuestion.mock.calls[0]![0].assignedTo).toBeNull();
  });

  it("extracts @mentions from the prompt", () => {
    const participants = [{ name: "Dana", principalId: "p-dana" }];
    const { onSubmitQuestion } = renderQuestionComposer({ participants });
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), {
      target: { value: "@Dana which quarter?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(onSubmitQuestion.mock.calls[0]![0].mentions).toEqual([
      { name: "Dana", principalId: "p-dana" },
    ]);
  });

  it("never calls the comment onSubmit in question mode", () => {
    const onSubmit = vi.fn();
    const { onSubmitQuestion } = renderQuestionComposer({ onSubmit });
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), {
      target: { value: "Ship?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onSubmitQuestion).toHaveBeenCalledTimes(1);
  });
});

// OSS sends no email, so assigning a question says nothing about one.
describe("CommentComposer question mode — no email disclosure", () => {
  it("assigning a person adds no email line", () => {
    renderQuestionComposer({ participants: [{ name: "Priya", principalId: "p-priya" }] });
    fireEvent.click(screen.getByRole("button", { name: "Assign to" }));
    fireEvent.click(screen.getByRole("button", { name: "Priya" }));
    expect(document.querySelector("[data-dm-ask-email-disclosure]")).toBeNull();
    expect(document.body.textContent ?? "").not.toMatch(/email/i);
  });
});

// Phase 4: "Who decides" — the `requires` control.
describe("CommentComposer question mode — Who decides (Phase 4)", () => {
  const select = (): HTMLSelectElement => screen.getByRole("combobox", { name: "Who decides" }) as HTMLSelectElement;
  const addresseeOption = (): HTMLOptionElement =>
    screen.getByRole("option", { name: "Only the addressee" }) as HTMLOptionElement;

  it("offers the three choices, defaulting to anyone, and sends no requirement by default", () => {
    const { onSubmitQuestion } = renderQuestionComposer();
    expect(select().value).toBe("");
    expect(screen.getByRole("option", { name: "Anyone who can" })).not.toBeNull();
    expect(screen.getByRole("option", { name: "A person" })).not.toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), { target: { value: "Ship?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect("requires" in onSubmitQuestion.mock.calls[0]![0]).toBe(false);
  });

  it("sends requires:'human' for A person", () => {
    const { onSubmitQuestion } = renderQuestionComposer();
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), { target: { value: "Ship?" } });
    fireEvent.change(select(), { target: { value: "human" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(onSubmitQuestion.mock.calls[0]![0].requires).toBe("human");
  });

  it("disables Only the addressee until exactly one addressee is assigned, then sends it", () => {
    const participants = [{ name: "Dana", principalId: "p-dana" }];
    const { onSubmitQuestion } = renderQuestionComposer({ participants });
    expect(addresseeOption().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Assign to" }));
    fireEvent.click(screen.getByRole("button", { name: "Dana" }));
    expect(addresseeOption().disabled).toBe(false);
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), { target: { value: "Ship?" } });
    fireEvent.change(select(), { target: { value: "addressee" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(onSubmitQuestion.mock.calls[0]![0].requires).toBe("addressee");
  });

  // The engine (checkRequirementShape) refuses requires:"human" addressed to
  // an agent, and requires:"addressee" without one person with a principalId.
  // The control must not offer what the server always refuses.
  const humanOption = (): HTMLOptionElement => screen.getByRole("option", { name: "A person" }) as HTMLOptionElement;

  it("an agent assignee disables A person and Only the addressee, and a stale choice sends nothing", () => {
    const participants = [{ name: "release-bot", principalId: "agent-1", principalKind: "agent" as const }];
    const { onSubmitQuestion } = renderQuestionComposer({ participants });
    fireEvent.change(select(), { target: { value: "human" } });
    fireEvent.click(screen.getByRole("button", { name: "Assign to" }));
    fireEvent.click(screen.getByRole("button", { name: "release-bot" }));
    expect(humanOption().disabled).toBe(true);
    expect(addresseeOption().disabled).toBe(true);
    expect(select().value).toBe("");
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), { target: { value: "Ship?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect("requires" in onSubmitQuestion.mock.calls[0]![0]).toBe(false);
  });

  it("an id in an agent namespace counts as an agent even without principalKind", () => {
    const participants = [{ name: "door-bot", principalId: "agent-door-bot" }];
    renderQuestionComposer({ participants });
    fireEvent.click(screen.getByRole("button", { name: "Assign to" }));
    fireEvent.click(screen.getByRole("button", { name: "door-bot" }));
    expect(humanOption().disabled).toBe(true);
    expect(addresseeOption().disabled).toBe(true);
  });

  it("a name-only assignee keeps A person but not Only the addressee", () => {
    const participants = [{ name: "Dana" }];
    const { onSubmitQuestion } = renderQuestionComposer({ participants });
    fireEvent.click(screen.getByRole("button", { name: "Assign to" }));
    fireEvent.click(screen.getByRole("button", { name: "Dana" }));
    expect(humanOption().disabled).toBe(false);
    expect(addresseeOption().disabled).toBe(true);
    fireEvent.change(select(), { target: { value: "addressee" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), { target: { value: "Ship?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect("requires" in onSubmitQuestion.mock.calls[0]![0]).toBe(false);
  });

  it("sends no requirement when the assignee is cleared after choosing Only the addressee", () => {
    const participants = [{ name: "Dana", principalId: "p-dana" }];
    const { onSubmitQuestion } = renderQuestionComposer({ participants });
    fireEvent.click(screen.getByRole("button", { name: "Assign to" }));
    fireEvent.click(screen.getByRole("button", { name: "Dana" }));
    fireEvent.change(select(), { target: { value: "addressee" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(addresseeOption().disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "Question" }), { target: { value: "Ship?" } });
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect("requires" in onSubmitQuestion.mock.calls[0]![0]).toBe(false);
  });
});
