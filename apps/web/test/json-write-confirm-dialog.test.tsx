// @vitest-environment jsdom
//
// JsonWriteConfirmDialog, on its own — epic #406 Phase 3 resolves its body to
// ONE line led by the path and the size delta, with the payload preview behind
// a disclosure.
//
// Three properties here are correctness rather than rendering:
//
//   1. **The delta is computed from raw bytes and carries its sign.** The two
//      rounded labels either side of the arrow cannot answer "is this a tweak
//      or a rewrite"; a signed delta can, and a shrink must be visibly a
//      shrink.
//   2. **The preview is collapsed but not gone.** The bytes that would be
//      written stay one click away, and the truncation note travels with them.
//   3. **The arming delay survives the restructure.** The disclosure adds a
//      control to a dialog that is deliberately hard to click-redress; Save
//      must still be inert for its first ARMING_MS, and the disclosure must
//      not become the initially focused element.
//
// The integration side (the frame bridge, the PUT, decline paths) lives in
// document-view-json.test.tsx; this file drives the component directly.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ARMING_MS, JsonWriteConfirmDialog, formatByteDelta } from "../src/ui/json-write-confirm-dialog";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** ASCII only, so one character is exactly one byte. */
function bytes(n: number): string {
  return "x".repeat(n);
}

function open(
  over: { path?: string; currentContent?: string; newContent?: string } = {}
): { dialog: HTMLElement; onConfirm: ReturnType<typeof vi.fn>; onDecline: ReturnType<typeof vi.fn> } {
  const onConfirm = vi.fn();
  const onDecline = vi.fn();
  render(
    <JsonWriteConfirmDialog
      path={over.path ?? "docs/data.json"}
      currentContent={over.currentContent ?? bytes(1229)}
      newContent={over.newContent ?? bytes(1434)}
      onConfirm={onConfirm}
      onDecline={onDecline}
    />
  );
  return { dialog: screen.getByRole("dialog"), onConfirm, onDecline };
}

function previewPanel(): HTMLElement {
  const panel = document.getElementById("json-write-preview");
  expect(panel).not.toBeNull();
  return panel as HTMLElement;
}

describe("the one status line", () => {
  it("leads with the path and the size delta", () => {
    const { dialog } = open();
    expect(dialog.textContent).toContain("docs/data.json · 1.2 KB → 1.4 KB (+0.2 KB)");
  });

  it("isolates the path's direction so it reads as it will be written", () => {
    const { dialog } = open({ path: "docs/data.json" });
    const span = dialog.querySelector('[dir="ltr"]');
    expect(span?.textContent).toBe("docs/data.json");
  });

  it("keeps the versions sentence as a second, quieter line", () => {
    const { dialog } = open();
    const versions = Array.from(dialog.querySelectorAll("p")).find((p) =>
      (p.textContent ?? "").startsWith("Saving creates a new version")
    );
    expect(versions).toBeTruthy();
    // Quiet: it is not the line that leads.
    expect(versions?.textContent).toContain("earlier versions stay in the document's history");
    expect(versions?.textContent).not.toContain("docs/data.json");
  });

  it.each([
    [200, 500, "+300 B"],
    [500, 200, "−300 B"],
    [400, 400, "no change in size"],
    [0, 2048, "+2.0 KB"],
    [1229, 1434, "+0.2 KB"],
    [1434, 1229, "−0.2 KB"],
    // Too small to register at the file's own scale: named in its own unit
    // rather than rounded away to "+0.0 KB".
    [1229, 1230, "+1 B"],
  ] as const)("signs the delta from %i to %i bytes as %s", (current, next, expected) => {
    expect(formatByteDelta(current, next)).toBe(expected);
    const { dialog } = open({ currentContent: bytes(current), newContent: bytes(next) });
    expect(dialog.textContent).toContain(`(${expected})`);
  });

  it("counts UTF-8 bytes, not JS string length", () => {
    // Four astral characters: 8 UTF-16 units, 16 bytes.
    const emoji = "😀😀😀😀";
    expect(emoji.length).toBe(8);
    const { dialog } = open({ currentContent: "", newContent: emoji });
    expect(dialog.textContent).toContain("0 B → 16 B (+16 B)");
  });
});

describe("the payload disclosure", () => {
  it("is collapsed by default and holds the exact bytes", () => {
    const { dialog } = open({ newContent: '{\n  "a": 1\n}\n' });
    const toggle = screen.getByRole("button", { name: "Show what will be written" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const panel = previewPanel();
    expect(panel.hasAttribute("hidden")).toBe(true);
    expect(dialog.querySelector("pre")?.textContent).toBe('{\n  "a": 1\n}\n');
  });

  it("opens and closes again on the same control", () => {
    open();
    const toggle = screen.getByRole("button", { name: "Show what will be written" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(previewPanel().hasAttribute("hidden")).toBe(false);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(previewPanel().hasAttribute("hidden")).toBe(true);
  });

  // B4: the visible name has to say what the press will DO. A control reading
  // "Show what will be written" over an already-open <pre> contradicts its own
  // `aria-expanded`, and is the only name a mouse user ever gets.
  it("names the action, so the label flips with the panel", () => {
    open();
    const toggle = screen.getByRole("button", { name: "Show what will be written" });
    fireEvent.click(toggle);
    expect(toggle.textContent).toBe("Hide what will be written");
    // Queryable under the new name, and no longer under the old one.
    expect(screen.getByRole("button", { name: "Hide what will be written" })).toBe(toggle);
    expect(screen.queryByRole("button", { name: "Show what will be written" })).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.textContent).toBe("Show what will be written");
    expect(screen.queryByRole("button", { name: "Hide what will be written" })).toBeNull();
  });

  it("carries the truncation note with the preview it describes", () => {
    const huge = bytes(25_000);
    open({ currentContent: "", newContent: huge });
    const panel = previewPanel();
    expect(panel.textContent).toContain("Preview truncated");
    // The full size is named in the note, so the truncation cannot hide growth.
    expect(panel.textContent).toContain("24.4 KB");
    expect(panel.querySelector("pre")?.textContent?.length).toBe(20_000);
  });
});

describe("the arming delay survives the restructure", () => {
  it("keeps Save inert for ARMING_MS and never focuses the disclosure first", () => {
    vi.useFakeTimers();
    const { onConfirm } = open();
    const save = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(onConfirm).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(ARMING_MS + 1);
    });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("does not put the disclosure in front of Don't save for the keyboard", async () => {
    const { dialog } = open();
    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Don't save" })
    );
    // And the disclosure is not a way out of the dialog.
    expect(dialog.contains(screen.getByRole("button", { name: "Show what will be written" }))).toBe(true);
  });

  it("opening the preview is not a decision", () => {
    const { onConfirm, onDecline } = open();
    fireEvent.click(screen.getByRole("button", { name: "Show what will be written" }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onDecline).not.toHaveBeenCalled();
  });
});
