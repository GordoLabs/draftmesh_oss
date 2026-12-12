// @vitest-environment jsdom
//
// SuggestionActionMenu (2026-07-07): the in-place Accept/Reject popover for
// an adopted suggestion. Component-contract coverage only — the
// document-view wiring (delegated container click → open; decision →
// handleAccept/handleReject) is exercised end-to-end against a live daemon
// in the QA acceptance flow. Semantics mirrored from AnnotationChip's
// decision affordance: two-step accept confirm, a reject that arms a compact
// optional-reason step (#1171), orphaned/payload-invalid disables Accept
// (with a visible reason) but never Reject.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SuggestionActionMenu } from "../src/ui/suggestion-action-menu";

afterEach(cleanup);

const TARGET = { markerId: "s-1", orphaned: false, payloadInvalid: false };

function mount(over?: Partial<Parameters<typeof SuggestionActionMenu>[0]>) {
  const onAccept = vi.fn();
  const onReject = vi.fn();
  const onDismiss = vi.fn();
  const utils = render(
    <SuggestionActionMenu
      position={{ top: 10, left: 20 }}
      target={TARGET}
      onAccept={onAccept}
      onReject={onReject}
      onDismiss={onDismiss}
      {...over}
    />
  );
  return { onAccept, onReject, onDismiss, ...utils };
}

describe("SuggestionActionMenu", () => {
  it("renders nothing without a position or target", () => {
    const a = mount({ position: null });
    expect(a.container.querySelector("[data-dm-suggestion-action-menu]")).toBeNull();
    cleanup();
    const b = mount({ target: null });
    expect(b.container.querySelector("[data-dm-suggestion-action-menu]")).toBeNull();
  });

  it("accept is a two-step confirm; the confirm fires onAccept with the marker id", () => {
    const { onAccept } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Accept this suggestion" }));
    // Not yet — armed state first.
    expect(onAccept).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm accept suggestion" }));
    expect(onAccept).toHaveBeenCalledWith("s-1");
  });

  it("the armed confirm can be cancelled back to the initial actions", () => {
    const { onAccept } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Accept this suggestion" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Accept this suggestion" })).toBeTruthy();
    expect(onAccept).not.toHaveBeenCalled();
  });

  it("#1171: reject arms a compact reason step; its confirm sends the trimmed reason", () => {
    const { onReject, container } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Reject this suggestion" }));
    expect(onReject).not.toHaveBeenCalled();
    expect(container.querySelector('[data-dm-reject-reason-form="compact"]')).not.toBeNull();
    // The toolbar's own decide buttons give way while the step is armed.
    expect(screen.queryByRole("button", { name: "Accept this suggestion" })).toBeNull();
    const field = screen.getByRole("textbox", { name: "Reason for rejecting (optional)" });
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: " Wrong tone " } });
    fireEvent.click(screen.getByRole("button", { name: "Confirm reject suggestion" }));
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onReject).toHaveBeenCalledWith("s-1", "Wrong tone");
  });

  it("#1171: a blank reason rejects with no reason argument", () => {
    const { onReject } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Reject this suggestion" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm reject suggestion" }));
    expect(onReject.mock.calls).toEqual([["s-1"]]);
  });

  it("#1171: Enter in the one-line field confirms", () => {
    const { onReject } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Reject this suggestion" }));
    const field = screen.getByRole("textbox", { name: "Reason for rejecting (optional)" });
    fireEvent.change(field, { target: { value: "Dup" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onReject).toHaveBeenCalledWith("s-1", "Dup");
  });

  it("#1171: Cancel or Escape returns to the actions without rejecting", () => {
    const { onReject, onDismiss } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Reject this suggestion" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Reject this suggestion" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reject this suggestion" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Reason for rejecting (optional)" }), {
      key: "Escape",
    });
    expect(screen.getByRole("button", { name: "Accept this suggestion" })).toBeTruthy();
    expect(onReject).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it("#1171: the accept confirm and the reject step are mutually exclusive", () => {
    const { container } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Accept this suggestion" }));
    expect(container.querySelector("[data-dm-reject-reason-form]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Reject this suggestion" }));
    expect(screen.queryByRole("button", { name: "Confirm accept suggestion" })).toBeNull();
    expect(screen.queryByText("Accept and apply?")).toBeNull();
  });

  it("orphaned: Accept disabled with the reason visible, Reject still enabled", () => {
    const { onAccept } = mount({ target: { ...TARGET, orphaned: true } });
    const accept = screen.getByRole("button", { name: "Accept this suggestion" });
    expect(accept.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(accept);
    expect(onAccept).not.toHaveBeenCalled();
    expect(screen.getByText("The original text has changed")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Reject this suggestion" }) as HTMLButtonElement).disabled
    ).toBe(false);
  });

  it("payload-invalid: Accept disabled with its own reason, Reject still enabled", () => {
    mount({ target: { ...TARGET, payloadInvalid: true } });
    const accept = screen.getByRole("button", { name: "Accept this suggestion" });
    expect(accept.getAttribute("aria-disabled")).toBe("true");
    expect(
      screen.getByText("This suggestion's stored change is malformed — it can only be rejected.")
    ).toBeTruthy();
  });

  it("the dismiss affordance fires onDismiss", () => {
    const { onDismiss } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss suggestion actions" }));
    expect(onDismiss).toHaveBeenCalled();
  });
});
