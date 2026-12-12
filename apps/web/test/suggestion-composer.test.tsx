// @vitest-environment jsdom
//
// Component-level tests for SuggestionComposer (P1-2), isolated from the full
// App/document-view integration harness. Covers exactly the composer-local
// wiring the document-view flow test doesn't exercise: op inference driving
// the submit button label/disabled state, and @mention extraction from the
// note field feeding onSubmit's `mentions` argument (mirrors CommentComposer's
// mentions contract, unit-tested here since no full-App flow test in this
// suite drives a real @-mention through to a POST body).

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SuggestionComposer } from "../src/ui/suggestion-composer";

afterEach(() => {
  cleanup();
});

describe("SuggestionComposer", () => {
  it("pre-fills the suggested-text field with the quote and disables submit until it changes", () => {
    render(
      <SuggestionComposer
        quote="ship by Q3"
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        submitting={false}
        participants={[]}
      />
    );
    const textarea = screen.getByRole("textbox", { name: "Suggested text" }) as HTMLTextAreaElement;
    expect(textarea.value).toBe("ship by Q3");

    const submitBtn = screen.getByRole("button", { name: "Suggest replacement" });
    expect(submitBtn.hasAttribute("disabled")).toBe(true);
  });

  it("#1172 Unit 5: a cell target's refusal is shown as the alert and keeps submit disabled", () => {
    const onSubmit = vi.fn();
    render(
      <SuggestionComposer
        quote="a"
        tableCell={{
          text: "a",
          toPayload: (typed) => (typed === "a" ? null : typed === "" ? { refused: "This text can't be written into the cell." } : { op: "replace", replacement: typed }),
        }}
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        submitting={false}
        participants={[]}
      />
    );
    const textarea = screen.getByRole("textbox", { name: "Suggested text for this cell" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "" } });
    expect(screen.getByRole("alert").textContent).toBe("This text can't be written into the cell.");
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("button", { name: /^Suggest / }).hasAttribute("disabled")).toBe(true);
    fireEvent.change(textarea, { target: { value: "x" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Suggest replacement" }).hasAttribute("disabled")).toBe(false);
  });

  it("switches the submit label to 'Suggest deletion' when the text is cleared, and enables submit", () => {
    render(
      <SuggestionComposer
        quote="ship by Q3"
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        submitting={false}
        participants={[]}
      />
    );
    const textarea = screen.getByRole("textbox", { name: "Suggested text" });
    fireEvent.change(textarea, { target: { value: "" } });

    const deleteBtn = screen.getByRole("button", { name: "Suggest deletion" });
    expect(deleteBtn.hasAttribute("disabled")).toBe(false);
  });

  it("submitting a replace calls onSubmit with the replace payload, note text, and no mentions when the note has none", () => {
    const onSubmit = vi.fn();
    render(
      <SuggestionComposer
        quote="ship by Q3"
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        submitting={false}
        participants={[]}
      />
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Suggested text" }), {
      target: { value: "ship by Q4" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Note (optional)" }), {
      target: { value: "let's slip a quarter" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest replacement" }));

    expect(onSubmit).toHaveBeenCalledWith(
      { op: "replace", replacement: "ship by Q4" },
      "let's slip a quarter",
      []
    );
  });

  it("submitting a delete calls onSubmit with the delete payload", () => {
    const onSubmit = vi.fn();
    render(
      <SuggestionComposer
        quote="ship by Q3"
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        submitting={false}
        participants={[]}
      />
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Suggested text" }), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Suggest deletion" }));

    expect(onSubmit).toHaveBeenCalledWith({ op: "delete" }, "", []);
  });

  it("extracts a matched @mention from the note field into onSubmit's mentions argument", () => {
    const onSubmit = vi.fn();
    const maya = { name: "Maya", principalId: "01H" };
    render(
      <SuggestionComposer
        quote="ship by Q3"
        onSubmit={onSubmit}
        onCancel={vi.fn()}
        submitting={false}
        participants={[maya]}
      />
    );
    fireEvent.change(screen.getByRole("textbox", { name: "Suggested text" }), {
      target: { value: "ship by Q4" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Note (optional)" }), {
      target: { value: "cc @Maya please review" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest replacement" }));

    expect(onSubmit).toHaveBeenCalledWith(
      { op: "replace", replacement: "ship by Q4" },
      "cc @Maya please review",
      [maya]
    );
  });

  it("disables submit and shows 'Saving…' while submitting", () => {
    render(
      <SuggestionComposer
        quote="ship by Q3"
        onSubmit={vi.fn()}
        onCancel={vi.fn()}
        submitting={true}
        participants={[]}
      />
    );
    const savingBtn = screen.getByRole("button", { name: "Saving…" });
    expect(savingBtn.hasAttribute("disabled")).toBe(true);
  });

  it("Cancel invokes onCancel", () => {
    const onCancel = vi.fn();
    render(
      <SuggestionComposer
        quote="ship by Q3"
        onSubmit={vi.fn()}
        onCancel={onCancel}
        submitting={false}
        participants={[]}
      />
    );
    fireEvent.click(within(screen.getByRole("form", { name: "Add suggestion" })).getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  describe("#1172 Unit 6: a table row", () => {
    const header = ["Name", "Answer"];
    const toPayload = (cells: string[]) =>
      cells.some((c) => c.includes("#"))
        ? { refused: "This row can't be written." }
        : cells.every((c) => c === "")
          ? null
          : { op: "insert" as const, replacement: `\n| ${cells.join(" | ")} |` };

    it("insert: one empty input per header cell, submit disabled until a cell has text, then the insert payload and note", () => {
      const onSubmit = vi.fn();
      render(
        <SuggestionComposer
          quote="| Raj | Yes |"
          tableRow={{ kind: "insert", header, cells: ["", ""], toPayload }}
          onSubmit={onSubmit}
          onCancel={vi.fn()}
          submitting={false}
          participants={[]}
        />
      );
      const name = screen.getByRole("textbox", { name: "Name (new row)" }) as HTMLInputElement;
      const answer = screen.getByRole("textbox", { name: "Answer (new row)" }) as HTMLInputElement;
      expect([name.value, answer.value]).toEqual(["", ""]);
      expect(screen.queryByRole("textbox", { name: "Suggested text" })).toBeNull();
      const submit = screen.getByRole("button", { name: "Suggest new row" });
      expect(submit.hasAttribute("disabled")).toBe(true);

      fireEvent.change(name, { target: { value: "Bob|" } });
      fireEvent.change(answer, { target: { value: "#" } });
      expect(screen.getByRole("alert").textContent).toBe("This row can't be written.");
      expect(submit.hasAttribute("disabled")).toBe(true);
      fireEvent.change(answer, { target: { value: "Maybe" } });
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.change(screen.getByRole("textbox", { name: "Note (optional)" }), { target: { value: "Bob joined" } });
      fireEvent.click(screen.getByRole("button", { name: "Suggest new row" }));
      expect(onSubmit).toHaveBeenCalledWith({ op: "insert", replacement: "\n| Bob| | Maybe |" }, "Bob joined", []);
    });

    it("insert: a blank or repeated header cell labels its input by column number", () => {
      render(
        <SuggestionComposer
          quote="| a | b | c |"
          tableRow={{ kind: "insert", header: ["", "X", "X"], cells: ["", "", ""], toPayload }}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
          submitting={false}
          participants={[]}
        />
      );
      for (const n of [1, 2, 3]) expect(screen.getByRole("textbox", { name: `Column ${n} (new row)` })).toBeTruthy();
    });

    it("delete: read-only inputs show the row's cells, and submit sends {op: delete} with the note", () => {
      const onSubmit = vi.fn();
      render(
        <SuggestionComposer
          quote={"\n| Ana | No |"}
          tableRow={{ kind: "delete", header, cells: ["Ana", "No"] }}
          onSubmit={onSubmit}
          onCancel={vi.fn()}
          submitting={false}
          participants={[]}
        />
      );
      expect(screen.getByText("Remove this row")).toBeTruthy();
      const name = screen.getByRole("textbox", { name: "Name (row to remove)" }) as HTMLInputElement;
      expect(name.value).toBe("Ana");
      expect(name.readOnly).toBe(true);
      expect((screen.getByRole("textbox", { name: "Answer (row to remove)" }) as HTMLInputElement).readOnly).toBe(true);
      fireEvent.change(screen.getByRole("textbox", { name: "Note (optional)" }), { target: { value: "Left the team" } });
      fireEvent.click(screen.getByRole("button", { name: "Suggest removing this row" }));
      expect(onSubmit).toHaveBeenCalledWith({ op: "delete" }, "Left the team", []);
    });
  });
});
