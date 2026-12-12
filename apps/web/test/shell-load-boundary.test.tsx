// @vitest-environment jsdom
//
// #704: the protected shell is a lazy chunk fetched only on `connected`. When
// that fetch fails (a deploy replaced the hashed chunk, or the connection
// dropped), the page must offer a reload instead of unmounting to white.
import { Suspense, lazy } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ShellLoadBoundary } from "../src/ui/boot-screens";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ShellLoadBoundary", () => {
  it("shows a reload screen when the lazy shell chunk fails to load", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Broken = lazy(() => Promise.reject(new TypeError("Failed to fetch dynamically imported module")));
    render(
      <ShellLoadBoundary>
        <Suspense fallback={<p>Connecting…</p>}>
          <Broken />
        </Suspense>
      </ShellLoadBoundary>,
    );
    expect(await screen.findByRole("heading", { name: "DraftMesh needs to reload" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
  });

  it("reloads the page from the button", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const reload = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({ ...window.location, reload } as Location);
    const Broken = lazy(() => Promise.reject(new Error("chunk 404")));
    render(
      <ShellLoadBoundary>
        <Suspense fallback={null}>
          <Broken />
        </Suspense>
      </ShellLoadBoundary>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("renders the shell untouched when it loads", async () => {
    const Ok = lazy(async () => ({ default: () => <p>Shell ready</p> }));
    render(
      <ShellLoadBoundary>
        <Suspense fallback={null}>
          <Ok />
        </Suspense>
      </ShellLoadBoundary>,
    );
    expect(await screen.findByText("Shell ready")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
