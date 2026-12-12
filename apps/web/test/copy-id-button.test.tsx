// @vitest-environment jsdom
//
// Copy ID (issue #765, spec §4.4): copies the recorded id; a denied clipboard
// selects the id text instead so it can still be copied by hand.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopyIdButton, copyIdToClipboard } from "../src/ui/copy-id-button";

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value });
}

afterEach(() => {
  cleanup();
  if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
  else delete (navigator as { clipboard?: unknown }).clipboard;
  window.getSelection()?.removeAllRanges();
});

describe("copyIdToClipboard", () => {
  it("resolves true when the clipboard accepts the id", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    await expect(copyIdToClipboard("p_old")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("p_old");
  });

  it("resolves false, never throws, when the clipboard is missing or denies", async () => {
    setClipboard(undefined);
    await expect(copyIdToClipboard("p_old")).resolves.toBe(false);
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error("NotAllowedError")) });
    await expect(copyIdToClipboard("p_old")).resolves.toBe(false);
  });
});

describe("CopyIdButton", () => {
  it("renders the labelled button and the visible id", () => {
    render(<CopyIdButton id="p_old" />);
    const button = screen.getByRole("button", { name: "Copy ID p_old" });
    expect(button.getAttribute("type")).toBe("button");
    expect(button.textContent).toBe("Copy ID");
    expect(screen.getByTestId("copy-id-text").textContent).toBe("p_old");
  });

  it("copies on click", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    render(<CopyIdButton id="p_old" label="Copy author ID" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy ID p_old" }));
    });
    expect(writeText).toHaveBeenCalledWith("p_old");
    expect(screen.getByRole("button").textContent).toBe("Copy author ID");
    expect(screen.getByRole("status").textContent).toBe("Copied");
  });

  it("selects the id text when the clipboard is denied", async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error("denied")) });
    render(<CopyIdButton id="01HSASHAROW" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy ID 01HSASHAROW" }));
    });
    expect(window.getSelection()?.toString()).toBe("01HSASHAROW");
  });

  it("gives the touch size a 44px hit area", () => {
    render(<CopyIdButton id="p_old" size="touch" />);
    expect(screen.getByRole("button").className).toContain("min-h-[44px]");
    expect(screen.getByRole("button").className).toContain("min-w-[44px]");
  });
});
