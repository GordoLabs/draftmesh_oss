// @vitest-environment jsdom
//
// #769 spec §4.2: the recorded id under a display name — short by default,
// whole on request, always copied whole, and selectable by hand when the
// clipboard refuses.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecordedId, shortRecordedId } from "../src/ui/recorded-id";

const ULID = "01KXTW9Z8Q4M2N6P0R3S5T7V9X";

function stubClipboard(writeText: (text: string) => Promise<void>): void {
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("shortRecordedId", () => {
  it("keeps the first 6 and last 4 characters around an ellipsis", () => {
    expect(shortRecordedId(ULID)).toBe("01KXTW…7V9X");
  });

  it("shows an id of 12 characters or fewer whole", () => {
    expect(shortRecordedId("task_1")).toBe("task_1");
    expect(shortRecordedId("abcdefghijkl")).toBe("abcdefghijkl");
    expect(shortRecordedId("abcdefghijklm")).toBe("abcdef…jklm");
  });
});

describe("RecordedId", () => {
  it("renders the short form in a non-wrapping code element, with the full id in title", () => {
    render(<RecordedId id={ULID} subject="Sasha Harper" />);
    const code = screen.getByTestId("recorded-id-text");
    expect(code.tagName).toBe("CODE");
    expect(code.textContent).toBe("01KXTW…7V9X");
    expect(code.className).toContain("whitespace-nowrap");
    expect(code.getAttribute("title")).toBe(ULID);
  });

  it("renders the whole id with break-all in full mode", () => {
    render(<RecordedId id={ULID} subject="Sasha Harper" display="full" />);
    const code = screen.getByTestId("recorded-id-text");
    expect(code.textContent).toBe(ULID);
    expect(code.className).toContain("break-all");
  });

  it("names its Copy button for the subject, at the desktop and phone target sizes", () => {
    const { unmount } = render(<RecordedId id={ULID} subject="Sasha Harper" />);
    const desktop = screen.getByRole("button", { name: "Copy ID for Sasha Harper" });
    expect(desktop.className).toContain("min-h-[24px]");
    expect(desktop.className).toContain("min-w-[24px]");
    expect(desktop.className).toContain("focus-visible:outline");
    unmount();
    render(<RecordedId id={ULID} subject="Sasha Harper" size="phone" />);
    expect(screen.getByRole("button", { name: "Copy ID for Sasha Harper" }).className).toContain(
      "min-h-[44px]"
    );
  });

  it("copies the FULL id and announces 'Copied' politely for 2 s", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);
    render(<RecordedId id={ULID} subject="Sasha Harper" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy ID for Sasha Harper" }));
    });
    expect(writeText).toHaveBeenCalledWith(ULID);
    const region = screen.getByRole("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.textContent).toBe("Copied");
    await act(async () => {
      vi.advanceTimersByTime(2000);
    });
    expect(region.textContent).toBe("");
    // Still the short form — a successful copy changes nothing else.
    expect(screen.getByTestId("recorded-id-text").textContent).toBe("01KXTW…7V9X");
  });

  it("on a refused copy says so and switches to the full id for selection by hand", async () => {
    stubClipboard(async () => {
      throw new Error("denied");
    });
    render(<RecordedId id={ULID} subject="Sasha Harper" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy ID for Sasha Harper" }));
    });
    expect(screen.getByRole("status").textContent).toBe("Couldn't copy — select the ID instead");
    const code = screen.getByTestId("recorded-id-text");
    expect(code.textContent).toBe(ULID);
    expect(code.className).toContain("break-all");
  });

  it("treats a missing clipboard API as a refused copy", async () => {
    render(<RecordedId id={ULID} subject="Sasha Harper" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy ID for Sasha Harper" }));
    });
    expect(screen.getByRole("status").textContent).toBe("Couldn't copy — select the ID instead");
    expect(screen.getByTestId("recorded-id-text").textContent).toBe(ULID);
  });

  it("renders a hostile subject and id as text", () => {
    const hostile = '<img src=x onerror="globalThis.__pwnedRid=1">';
    render(<RecordedId id={hostile} subject={hostile} display="full" />);
    expect(screen.getByTestId("recorded-id-text").textContent).toBe(hostile);
    expect(screen.getByRole("button", { name: `Copy ID for ${hostile}` })).toBeTruthy();
    expect(document.querySelector("img")).toBeNull();
  });
});
