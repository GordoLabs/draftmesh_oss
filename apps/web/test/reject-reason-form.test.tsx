// @vitest-environment jsdom
//
// RejectReasonForm (#1171): the inline step every desktop Reject arms. The
// reason is optional; a blank box confirms with no reason at all; Escape
// cancels without letting the key reach the surface around the form.

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SUGGESTION_REJECT_REASON_MAX } from "@draftmesh/contracts";

import { RejectReasonForm } from "../src/ui/reject-reason-form";

afterEach(cleanup);

function mount(compact?: boolean) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const outerKeyDown = vi.fn();
  const utils = render(
    <div onKeyDown={outerKeyDown}>
      <RejectReasonForm onConfirm={onConfirm} onCancel={onCancel} compact={compact} />
    </div>
  );
  const field = screen.getByRole("textbox", { name: "Reason for rejecting (optional)" });
  return { onConfirm, onCancel, outerKeyDown, field, ...utils };
}

describe("RejectReasonForm", () => {
  it("renders the optional field, the helper line and both buttons; focuses the field", () => {
    const { field, container } = mount();
    expect(field.tagName).toBe("TEXTAREA");
    expect(field.getAttribute("placeholder")).toBe("Reason (optional)");
    expect(field.getAttribute("maxlength")).toBe(String(SUGGESTION_REJECT_REASON_MAX));
    expect(field.hasAttribute("data-dm-reject-reason")).toBe(true);
    expect(document.activeElement).toBe(field);
    expect(screen.getByText("Saved in this document's History.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "Reject suggestion" });
    expect(confirm.hasAttribute("data-dm-reject-confirm")).toBe(true);
    expect(confirm.className).toContain("text-red-700");
    expect(container.querySelectorAll("[data-dm-reject-confirm]")).toHaveLength(1);
  });

  it("confirm passes the trimmed reason", () => {
    const { field, onConfirm } = mount();
    fireEvent.change(field, { target: { value: "  Out of scope for v1 \n" } });
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("Out of scope for v1");
  });

  it("confirm with a blank or whitespace-only box passes undefined", () => {
    const { field, onConfirm } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    fireEvent.change(field, { target: { value: "   \n " } });
    fireEvent.click(screen.getByRole("button", { name: "Reject suggestion" }));
    expect(onConfirm.mock.calls).toEqual([[undefined], [undefined]]);
  });

  it("Cancel calls onCancel and never onConfirm", () => {
    const { onConfirm, onCancel } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("Escape cancels and does not reach the surrounding surface", () => {
    const { field, onConfirm, onCancel, outerKeyDown } = mount();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(outerKeyDown).not.toHaveBeenCalled();
  });

  it("Enter in the full textarea adds a line rather than confirming", () => {
    const { field, onConfirm } = mount();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onConfirm).not.toHaveBeenCalled();
  });

  describe("compact (in-prose toolbar)", () => {
    it("is a one-line input with its own confirm name, and focuses on mount", () => {
      const { field, container } = mount(true);
      expect(field.tagName).toBe("INPUT");
      expect(field.getAttribute("placeholder")).toBe("Reason (optional)");
      expect(field.getAttribute("maxlength")).toBe(String(SUGGESTION_REJECT_REASON_MAX));
      expect(document.activeElement).toBe(field);
      expect(container.querySelector('[data-dm-reject-reason-form="compact"]')).not.toBeNull();
      const confirm = screen.getByRole("button", { name: "Confirm reject suggestion" });
      expect(confirm.textContent).toBe("Reject suggestion");
      expect(confirm.hasAttribute("data-dm-reject-confirm")).toBe(true);
      // The helper still describes the field for AT.
      const describedBy = field.getAttribute("aria-describedby") ?? "";
      expect(document.getElementById(describedBy)?.textContent).toBe(
        "Saved in this document's History."
      );
    });

    it("Enter confirms with the trimmed reason; Escape cancels", () => {
      const { field, onConfirm, onCancel, outerKeyDown } = mount(true);
      fireEvent.change(field, { target: { value: " Dup " } });
      fireEvent.keyDown(field, { key: "Enter" });
      expect(onConfirm).toHaveBeenCalledWith("Dup");
      fireEvent.keyDown(field, { key: "Escape" });
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(outerKeyDown).not.toHaveBeenCalledWith(expect.objectContaining({ key: "Escape" }));
    });
  });
});
