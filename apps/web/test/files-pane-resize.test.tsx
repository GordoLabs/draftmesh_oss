// @vitest-environment jsdom
//
// The Files pane's horizontal resize handle.
//
// The pane's width is session-only view state (never persisted), driven by a
// role="separator" on the pane's right border. Two input paths:
//   - Pointer drag: pointerdown → pointermove → pointerup, clamped to
//     [180, 560]. jsdom has no setPointerCapture, which is exactly why the
//     component calls it optionally.
//   - Keyboard: ArrowLeft / ArrowRight step by 16px within the same clamp.
//
// Width is asserted through the pane's inline style, which is where the state
// lands (there is no utility class to read).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

const WS = wsSummary({ ws: "01WSRESIZE000000000000AA", path: "/Users/maya/resize" });

const DEFAULT_WIDTH = 288;
const MIN_WIDTH = 180;
const MAX_WIDTH = 560;
const KEY_STEP = 16;

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function renderShell(): Promise<void> {
  const fetchFn = mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
  const store = storeWith(fetchFn as unknown as typeof fetch);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  // Select the workspace so the pane holds a real tree, not the placeholder.
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox).getAllByRole("option")[0];
    if (!option) throw new Error("no workspace option");
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

function filesPane(): HTMLElement {
  return screen.getByRole("region", { name: "Files" });
}

function paneWidth(): number {
  return parseInt(filesPane().style.width, 10);
}

function separator(): HTMLElement {
  return screen.getByRole("separator", { name: "Resize files pane" });
}

/**
 * jsdom ships no PointerEvent constructor, so testing-library's
 * fireEvent.pointerDown builds a bare Event and drops clientX. Synthesize a
 * MouseEvent under the pointer type instead — React's pointer-event plugin
 * reads clientX/pointerId straight off the native event, so the component
 * sees exactly what a browser would hand it.
 */
function pointerEvent(type: string, clientX: number, pointerId = 1): Event {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX });
  Object.defineProperty(event, "pointerId", { value: pointerId });
  return event;
}

/** One full pointer drag of `dx` px starting at clientX=400. */
async function drag(dx: number): Promise<void> {
  const sep = separator();
  await act(async () => {
    fireEvent(sep, pointerEvent("pointerdown", 400));
  });
  await act(async () => {
    fireEvent(sep, pointerEvent("pointermove", 400 + dx));
  });
  await act(async () => {
    fireEvent(sep, pointerEvent("pointerup", 400 + dx));
  });
}

afterEach(() => {
  cleanup();
});

describe("Files pane resize handle", () => {
  it("starts at the default width and exposes a labelled vertical separator", async () => {
    await renderShell();

    expect(paneWidth()).toBe(DEFAULT_WIDTH);
    const sep = separator();
    expect(sep.getAttribute("aria-orientation")).toBe("vertical");
    // Focusable, so keyboard users can reach it.
    expect(sep.getAttribute("tabindex")).toBe("0");
  });

  it("a pointer drag to the right widens the pane by the drag distance", async () => {
    await renderShell();

    await drag(120);
    expect(paneWidth()).toBe(DEFAULT_WIDTH + 120);
  });

  it("a pointer drag to the left narrows the pane", async () => {
    await renderShell();

    await drag(-60);
    expect(paneWidth()).toBe(DEFAULT_WIDTH - 60);
  });

  it("clamps at the minimum and maximum widths", async () => {
    await renderShell();

    await drag(-1000);
    expect(paneWidth()).toBe(MIN_WIDTH);

    await drag(2000);
    expect(paneWidth()).toBe(MAX_WIDTH);
  });

  it("ignores pointermove after pointerup (the drag is over)", async () => {
    await renderShell();

    await drag(40);
    const settled = paneWidth();

    await act(async () => {
      fireEvent(separator(), pointerEvent("pointermove", 900));
    });
    expect(paneWidth()).toBe(settled);
  });

  it("ArrowRight and ArrowLeft step the width by 16px within the same clamp", async () => {
    await renderShell();

    await act(async () => {
      fireEvent.keyDown(separator(), { key: "ArrowRight" });
    });
    expect(paneWidth()).toBe(DEFAULT_WIDTH + KEY_STEP);

    await act(async () => {
      fireEvent.keyDown(separator(), { key: "ArrowLeft" });
      fireEvent.keyDown(separator(), { key: "ArrowLeft" });
    });
    expect(paneWidth()).toBe(DEFAULT_WIDTH - KEY_STEP);

    // Stepping past the floor stops at the floor rather than going negative.
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        fireEvent.keyDown(separator(), { key: "ArrowLeft" });
      });
    }
    expect(paneWidth()).toBe(MIN_WIDTH);
  });

  it("width survives a collapse/re-expand round-trip (session state, not storage)", async () => {
    await renderShell();

    await drag(100);
    expect(paneWidth()).toBe(DEFAULT_WIDTH + 100);

    // The width lives with the expanded pane; nothing persists it anywhere.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Collapse Files" }));
    });
    expect(screen.queryByRole("region", { name: "Files" })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Expand Files" }));
    });
    // The pane re-mounts with the state ShellBody still holds — the collapse
    // toggle does not reset it, and nothing was written to storage either.
    expect(paneWidth()).toBe(DEFAULT_WIDTH + 100);
  });
});
