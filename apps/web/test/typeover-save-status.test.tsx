// @vitest-environment jsdom
//
// Issue #451: the type-over save strip — the pure `nextTypeoverSaveState`
// reducer that folds MarkerOpStore transitions into "Saving…" / "Saved" /
// "Couldn't save · Retry" (+ the note sub-state), and the component that
// renders it with its Retry and Note controls.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  nextTypeoverSaveState,
  TYPEOVER_SAVE_IDLE,
  typeoverRefusal,
  withTypeoverRefusal,
  TypeoverSaveStatus,
  type TypeoverSaveState,
} from "../src/ui/typeover-save-status";
import type { MarkerOp, MarkerOpState } from "../src/workspaces/marker-op-store";

afterEach(cleanup);

const WS = "ws-1";
const PATH = "plan.md";

const typeover: MarkerOp = {
  kind: "addSuggestion",
  anchor: { quote: "explicit opt-in", spliceByteOffset: 20 },
  payload: { op: "replace", replacement: "clear consent" },
  note: "",
  mentions: [],
  origin: "typeover",
};

const composerSuggestion: MarkerOp = {
  kind: "addSuggestion",
  anchor: { quote: "explicit opt-in", spliceByteOffset: 20 },
  payload: { op: "replace", replacement: "clear consent" },
  note: "",
};

const noteOp = (note: string, markerId = "s-1"): MarkerOp => ({
  kind: "suggestionNote",
  markerId,
  payload: { op: "replace", replacement: "clear consent" },
  note,
});

const posting = (op: MarkerOp): MarkerOpState => ({ status: "posting", ws: WS, path: PATH, op, baseVersionId: "V0" });
const succeeded = (op: MarkerOp, markerId?: string): MarkerOpState => ({
  status: "succeeded",
  ws: WS,
  path: PATH,
  op,
  versionId: "V1",
  ...(markerId !== undefined ? { markerId } : {}),
});
const failed = (op: MarkerOp): MarkerOpState => ({
  status: "failed",
  ws: WS,
  path: PATH,
  op,
  failure: { kind: "unreachable" },
});
const stale = (op: MarkerOp): MarkerOpState => ({
  status: "stale",
  ws: WS,
  path: PATH,
  op,
  failure: { kind: "unreachable" },
});

const saved: TypeoverSaveState = {
  status: "saved",
  markerId: "s-1",
  payload: { op: "replace", replacement: "clear consent" },
  note: "",
  noteStatus: "idle",
};

describe("nextTypeoverSaveState", () => {
  it("walks a type-over save through saving → saved, carrying the new marker's id and payload", () => {
    const s1 = nextTypeoverSaveState(TYPEOVER_SAVE_IDLE, posting(typeover));
    expect(s1).toEqual({ status: "saving" });
    const s2 = nextTypeoverSaveState(s1, succeeded(typeover, "s-1"));
    expect(s2).toEqual(saved);
  });

  it("a failed or stale type-over save reads as failed", () => {
    expect(nextTypeoverSaveState({ status: "saving" }, failed(typeover))).toEqual({ status: "failed" });
    expect(nextTypeoverSaveState({ status: "saving" }, stale(typeover))).toEqual({ status: "failed" });
  });

  it("ignores other op kinds, a composer suggestion, and an idle store — returning the same object", () => {
    const comment: MarkerOp = { kind: "add", anchor: { quote: "x", spliceByteOffset: 1 }, text: "hi" };
    expect(nextTypeoverSaveState(saved, posting(comment))).toBe(saved);
    expect(nextTypeoverSaveState(saved, succeeded(composerSuggestion, "s-9"))).toBe(saved);
    expect(nextTypeoverSaveState(saved, { status: "idle" })).toBe(saved);
  });

  it("#1172 Unit 5 / #1466: a refused type-over moves on to saving once a type-over save posts, and a failed one reads as failed — the refusal rides along", () => {
    const refused: TypeoverSaveState = { status: "refused", reason: "This row appears more than once." };
    expect(nextTypeoverSaveState(refused, posting(typeover))).toEqual({
      status: "saving",
      refusal: "This row appears more than once.",
    });
    expect(nextTypeoverSaveState(refused, failed(typeover))).toEqual({
      status: "failed",
      refusal: "This row appears more than once.",
    });
    // A composer suggestion or an idle store leaves the refusal in place.
    expect(nextTypeoverSaveState(refused, posting(composerSuggestion))).toBe(refused);
    expect(nextTypeoverSaveState(refused, { status: "idle" })).toBe(refused);
  });

  it("#1466: a refusal co-flushed with a submittable region survives saving → saved, until a flush refuses nothing or it is dismissed", () => {
    const reason = "This change can't be suggested here.";
    const refused = withTypeoverRefusal(TYPEOVER_SAVE_IDLE, reason);
    expect(refused).toEqual({ status: "refused", reason });
    const saving = nextTypeoverSaveState(refused, posting(typeover));
    expect(saving).toEqual({ status: "saving", refusal: reason });
    const done = nextTypeoverSaveState(saving, succeeded(typeover, "s-2"));
    expect(done).toMatchObject({ status: "saved", markerId: "s-2", refusal: reason });
    expect(typeoverRefusal(done)).toBe(reason);
    // A later save keeps carrying it.
    const again = nextTypeoverSaveState(nextTypeoverSaveState(done, posting(typeover)), succeeded(typeover, "s-3"));
    expect(typeoverRefusal(again)).toBe(reason);
    // The same reason again is a no-op (identity); a flush that refuses nothing clears it but keeps the save.
    expect(withTypeoverRefusal(again, reason)).toBe(again);
    const cleared = withTypeoverRefusal(again, null);
    expect(cleared).toMatchObject({ status: "saved", markerId: "s-3" });
    expect(typeoverRefusal(cleared)).toBeNull();
    expect("refusal" in cleared).toBe(false);
    // A refusal arriving after a save attaches without discarding the saved marker.
    expect(withTypeoverRefusal(cleared, reason)).toMatchObject({ status: "saved", markerId: "s-3", refusal: reason });
    // A bare refusal clears to idle.
    expect(withTypeoverRefusal(refused, null)).toBe(TYPEOVER_SAVE_IDLE);
  });

  it("#1466: a saved strip still shows a carried refusal with its reason, and Dismiss clears it", () => {
    const onDismissRefusal = vi.fn();
    render(
      <TypeoverSaveStatus
        state={{ ...saved, refusal: "Not this one." } as TypeoverSaveState}
        onRetry={() => {}}
        onSaveNote={() => {}}
        busy={false}
        onDismissRefusal={onDismissRefusal}
      />
    );
    expect(screen.getByRole("status").textContent).toContain("Suggestion saved");
    expect(document.querySelector("[data-dm-typeover-refused-reason]")?.textContent).toBe("Not this one.");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismissRefusal).toHaveBeenCalledTimes(1);
  });

  it("a saved state without a marker id (no echo) keeps markerId null", () => {
    expect(nextTypeoverSaveState({ status: "saving" }, succeeded(typeover))).toMatchObject({
      status: "saved",
      markerId: null,
    });
  });

  it("tracks a note on the strip's own marker: saving → saved (note recorded), or failed", () => {
    const n1 = nextTypeoverSaveState(saved, posting(noteOp("legal asked")));
    expect(n1).toMatchObject({ status: "saved", noteStatus: "saving", note: "" });
    const n2 = nextTypeoverSaveState(n1, succeeded(noteOp("legal asked"), "s-1"));
    expect(n2).toMatchObject({ status: "saved", noteStatus: "saved", note: "legal asked", markerId: "s-1" });
    expect(nextTypeoverSaveState(n1, failed(noteOp("legal asked")))).toMatchObject({ noteStatus: "failed" });
  });

  it("a note aimed at some other marker leaves the strip alone", () => {
    expect(nextTypeoverSaveState(saved, posting(noteOp("x", "s-other")))).toBe(saved);
  });

  it("a newer type-over replaces the saved one (and its note state)", () => {
    const withNote: TypeoverSaveState = { ...saved, note: "old", noteStatus: "saved" };
    expect(nextTypeoverSaveState(withNote, posting(typeover))).toEqual({ status: "saving" });
  });
});

describe("TypeoverSaveStatus", () => {
  it("renders nothing while idle", () => {
    const { container } = render(
      <TypeoverSaveStatus state={TYPEOVER_SAVE_IDLE} onRetry={() => {}} onSaveNote={() => {}} busy={false} />
    );
    expect(container.firstChild).toBeNull();
  });

  it("says Saving… while the save is in flight", () => {
    render(<TypeoverSaveStatus state={{ status: "saving" }} onRetry={() => {}} onSaveNote={() => {}} busy />);
    expect(screen.getByRole("status").textContent).toContain("Saving suggestion…");
  });

  it("offers Retry when the save failed", () => {
    const onRetry = vi.fn();
    render(<TypeoverSaveStatus state={{ status: "failed" }} onRetry={onRetry} onSaveNote={() => {}} busy={false} />);
    expect(screen.getByRole("status").textContent).toContain("Couldn't save suggestion");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("#1172 Unit 5: a refused type-over says so with the reason, and offers no Retry (nothing was sent to retry)", () => {
    const onRetry = vi.fn();
    render(
      <TypeoverSaveStatus
        state={{ status: "refused", reason: "This row appears more than once in the table. Comment on it instead." }}
        onRetry={onRetry}
        onSaveNote={() => {}}
        busy={false}
      />
    );
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Couldn't suggest this change");
    expect(status.textContent).toContain("This row appears more than once in the table. Comment on it instead.");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(document.querySelector("[data-dm-typeover-status='refused']")).not.toBeNull();
  });

  it("Retry waits while another marker op is busy", () => {
    render(<TypeoverSaveStatus state={{ status: "failed" }} onRetry={() => {}} onSaveNote={() => {}} busy />);
    expect((screen.getByRole("button", { name: "Retry" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("once saved, Add note opens a Note field whose Save note sends the typed note", () => {
    const onSaveNote = vi.fn();
    render(<TypeoverSaveStatus state={saved} onRetry={() => {}} onSaveNote={onSaveNote} busy={false} />);
    expect(screen.getByRole("status").textContent).toContain("Suggestion saved");
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Note (optional)" }), {
      target: { value: "Legal asked for this wording" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));
    expect(onSaveNote).toHaveBeenCalledWith("Legal asked for this wording");
  });

  it("an existing note reads Edit note and pre-fills the field; a saved note closes the field", () => {
    const withNote: TypeoverSaveState = { ...saved, note: "first", noteStatus: "idle" };
    const { rerender } = render(
      <TypeoverSaveStatus state={withNote} onRetry={() => {}} onSaveNote={() => {}} busy={false} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit note" }));
    expect((screen.getByRole("textbox", { name: "Note (optional)" }) as HTMLTextAreaElement).value).toBe("first");
    rerender(
      <TypeoverSaveStatus
        state={{ ...withNote, note: "second", noteStatus: "saved" }}
        onRetry={() => {}}
        onSaveNote={() => {}}
        busy={false}
      />
    );
    expect(screen.queryByRole("textbox", { name: "Note (optional)" })).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Note saved");
  });

  it("a failed note keeps the field open and says so", () => {
    const { rerender } = render(
      <TypeoverSaveStatus state={saved} onRetry={() => {}} onSaveNote={() => {}} busy={false} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    rerender(
      <TypeoverSaveStatus state={{ ...saved, noteStatus: "failed" }} onRetry={() => {}} onSaveNote={() => {}} busy={false} />
    );
    expect(screen.getByRole("textbox", { name: "Note (optional)" })).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't save the note");
  });

  it("no Add note without a marker id to attach it to", () => {
    render(
      <TypeoverSaveStatus state={{ ...saved, markerId: null }} onRetry={() => {}} onSaveNote={() => {}} busy={false} />
    );
    expect(screen.queryByRole("button", { name: "Add note" })).toBeNull();
  });
});
