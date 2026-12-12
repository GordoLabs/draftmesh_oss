// @vitest-environment jsdom
//
// #759 — the shell's Files states (spec: specs/responsive-document-header-design.md
// §4.4, §4.5). The Files pane is ONE reducer in ProtectedShell: Docked,
// Auto-collapsed (L1 — folded to make room for the document header), Overlay
// (the user reopened an auto-collapsed pane; it floats over the document) and
// User-closed (never restored automatically).
//
// DocumentView is replaced by a stub: these tests drive the shell through the
// header-fit reports DocumentView would send (`onHeaderFit`) and read back the
// `filesCanYield` it is handed, so nothing here depends on the real header's
// measurement hook — jsdom measures nothing, so that hook only ever holds.
//
// Reports are given in the spec's own arithmetic: a 288px docked pane, an edge
// tab of 40px, so collapsing Files gives the header 248px back.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { JSX } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HeaderFitReport } from "../src/ui/pane-fit";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry, WebTelemetryEvent, TelemetryTags, TagsFor } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// The DocumentView stub
// ---------------------------------------------------------------------------

interface StubProps {
  onHeaderFit?: (report: HeaderFitReport) => void;
  filesCanYield?: boolean;
  onRevealFolder?: (ws: string, folderPath: string) => void;
  onGoHome?: () => void;
}

const stub = vi.hoisted(() => ({
  renders: 0,
  lastProps: null as null | Record<string, unknown>,
}));

vi.mock("../src/ui/document-view", async (orig) => {
  const actual = await orig<typeof import("../src/ui/document-view")>();
  function DocumentViewStub(props: Record<string, unknown>): JSX.Element {
    stub.renders += 1;
    stub.lastProps = props;
    return (
      <div data-dm-render-root data-testid="doc-stub">
        <button type="button">Parked</button>
      </div>
    );
  }
  return { ...actual, DocumentView: DocumentViewStub };
});

function docProps(): StubProps {
  if (stub.lastProps === null) throw new Error("DocumentView stub not mounted");
  return stub.lastProps as StubProps;
}

/** Send a header-fit report exactly as DocumentView's layout effect would. */
async function report(r: Partial<HeaderFitReport>): Promise<void> {
  const full: HeaderFitReport = {
    wantFilesFolded: false,
    need0: null,
    clientWidth: 0,
    docOpen: true,
    ...r,
  };
  const onHeaderFit = docProps().onHeaderFit;
  if (onHeaderFit === undefined) throw new Error("onHeaderFit not passed to DocumentView");
  await act(async () => {
    onHeaderFit(full);
  });
}

// Docked at 288: the header needs 700 and has 565 (#759's 1280 reading).
const DOCKED_SHORT: Partial<HeaderFitReport> = { wantFilesFolded: true, need0: 700, clientWidth: 565 };
// The same window after the fold: the bar gained 248px, still short of 700+16.
const AUTO_STILL_SHORT: Partial<HeaderFitReport> = { need0: 700, clientWidth: 813 };
// The inspector closed: 813 + 364 = 1177; 1177 − 248 = 929 ≥ 716 → re-dock.
const AUTO_ROOMY: Partial<HeaderFitReport> = { need0: 700, clientWidth: 1177 };

// ---------------------------------------------------------------------------
// Fixture
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSFILESFIT0000000000AA", path: "/Users/maya/fit" });
const DOC_PATH = "plan.md";
const NESTED_DOC = "notes/a.md";

type RecordedEvent = { event: WebTelemetryEvent; tags: TelemetryTags | undefined };

function makeRecordingTelemetry(): { telemetry: Telemetry; events: RecordedEvent[] } {
  const events: RecordedEvent[] = [];
  const telemetry: Telemetry = {
    emit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
      events.push({ event, tags: tags as TelemetryTags | undefined });
    },
  };
  return { telemetry, events };
}

function filesToggles(events: RecordedEvent[]): TelemetryTags[] {
  return events
    .filter((e) => e.event === "web.shell.region.toggle")
    .map((e) => e.tags ?? {})
    .filter((t) => t.region === "files");
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function bootWithDoc(): Promise<{ events: RecordedEvent[] }> {
  const { telemetry, events } = makeRecordingTelemetry();
  const doc = (path: string) => ({ path, byteSize: 512, modifiedAt: "2026-10-02T10:00:00.000Z" });
  const fetchFn = mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: "# Plan\n", markers: [], versionId: "V0" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH), doc(NESTED_DOC)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
  const store = storeWith(fetchFn as unknown as typeof fetch);
  render(<App store={store} telemetry={telemetry} />);
  await act(async () => {
    await store.connect();
  });

  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox).getAllByRole("option")[0];
    const btn = option?.querySelector("button");
    if (!btn) throw new Error("no workspace option");
    fireEvent.click(btn);
  });

  const tree = await screen.findByRole("tree", { name: "Files" });
  await waitFor(() => {
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes("plan.md"));
    if (!leaf) throw new Error("no plan.md row");
    fireEvent.click(leaf);
  });
  // The lazy DocumentView (our stub) has mounted and been handed the props.
  await screen.findByTestId("doc-stub");
  await waitFor(() => expect(docProps().onHeaderFit).toBeTypeOf("function"));
  parkFocusOutside();
  return { events };
}

/** Focus something in the document region — outside Files, so T13 does not defer. */
function parkFocusOutside(): HTMLElement {
  const parked = within(screen.getByTestId("doc-stub")).getByRole("button", { name: "Parked" });
  act(() => {
    parked.focus();
  });
  return parked;
}

function shellRow(): HTMLElement {
  const row = document.querySelector<HTMLElement>("[data-dm-files-pane]");
  if (row === null) throw new Error("no shell row");
  return row;
}

function filesState(): string | null {
  return shellRow().getAttribute("data-dm-files-pane");
}

function edgeTab(): HTMLElement {
  return screen.getByRole("button", { name: "Expand Files" });
}

function filesAside(): HTMLElement | null {
  return document.getElementById("dm-files-region");
}

async function click(el: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(el);
  });
}

/** Docked → auto-collapsed through L1 (T1). */
async function autoCollapse(): Promise<void> {
  expect(docProps().filesCanYield).toBe(true);
  await report(DOCKED_SHORT);
  expect(filesState()).toBe("auto");
  await report(AUTO_STILL_SHORT);
  expect(filesState()).toBe("auto");
}

afterEach(() => {
  cleanup();
  stub.renders = 0;
  stub.lastProps = null;
});

// ---------------------------------------------------------------------------
// T1 / T3 — the automatic step and its restore
// ---------------------------------------------------------------------------

describe("#759 T1: L1 auto-collapses a docked Files pane", () => {
  it("folds to the auto edge tab, labelled for the reason, with one collapsed/auto event", async () => {
    const { events } = await bootWithDoc();
    expect(filesState()).toBe("docked");
    expect(screen.getByRole("region", { name: "Files" })).toBeTruthy();

    await autoCollapse();

    expect(screen.queryByRole("region", { name: "Files" })).toBeNull();
    const tab = edgeTab();
    expect(tab.closest("[data-dm-files-state]")?.getAttribute("data-dm-files-state")).toBe("auto");
    expect(tab.getAttribute("title")).toBe("Files is folded to make room for the document header");
    expect(tab.getAttribute("aria-expanded")).toBe("false");
    // The document did not move: the stub is still mounted.
    expect(screen.getByTestId("doc-stub")).toBeTruthy();
    expect(filesToggles(events)).toEqual([{ region: "files", state: "collapsed", trigger: "auto" }]);
  });

  it("an identical repeated report re-renders nothing", async () => {
    await bootWithDoc();
    await report({ need0: 400, clientWidth: 900 });
    const renders = stub.renders;
    // A NEW object with the same fields: the shell's guard and the reducer's
    // same-state return mean ProtectedShell never re-renders.
    await report({ need0: 400, clientWidth: 900 });
    await report({ need0: 400, clientWidth: 900 });
    expect(stub.renders).toBe(renders);
  });

  it("onHeaderFit is stable across shell renders", async () => {
    await bootWithDoc();
    const first = docProps().onHeaderFit;
    await report({ need0: 400, clientWidth: 900 });
    await report({ need0: 410, clientWidth: 905 });
    expect(docProps().onHeaderFit).toBe(first);
  });
});

describe("#759 T3/T6: an auto-collapsed pane docks again when the Files test passes", () => {
  it("re-docks with one expanded/auto event, restoring tree scroll and folder disclosure", async () => {
    const { events } = await bootWithDoc();

    // Open the "notes" folder and scroll the tree.
    const tree = screen.getByRole("tree", { name: "Files" });
    const folder = within(tree)
      .getAllByRole("treeitem")
      .find((item) => (item.textContent ?? "").includes("notes") && item.hasAttribute("aria-expanded"));
    if (!folder) throw new Error("no notes folder row");
    await click(folder);
    await waitFor(() => expect(within(tree).getByText("a.md")).toBeTruthy());
    const scroller = filesAside()?.querySelector<HTMLElement>(".dm-scroll");
    if (!scroller) throw new Error("no tree scroller");
    scroller.scrollTop = 120;
    parkFocusOutside();

    await autoCollapse();
    await report(AUTO_ROOMY);

    expect(filesState()).toBe("docked");
    const restored = filesAside()?.querySelector<HTMLElement>(".dm-scroll");
    expect(restored).not.toBe(scroller); // the aside really did unmount
    expect(restored?.scrollTop).toBe(120);
    expect(within(screen.getByRole("tree", { name: "Files" })).getByText("a.md")).toBeTruthy();
    expect(filesToggles(events)).toEqual([
      { region: "files", state: "collapsed", trigger: "auto" },
      { region: "files", state: "expanded", trigger: "auto" },
    ]);
  });

  it("a report inside the hysteresis band does not re-dock", async () => {
    await bootWithDoc();
    await autoCollapse();
    // 963 − 248 = 715 < 700 + 16.
    await report({ need0: 700, clientWidth: 963 });
    expect(filesState()).toBe("auto");
  });
});

// ---------------------------------------------------------------------------
// T7 / T8 / T9 / T10 — explicit gestures
// ---------------------------------------------------------------------------

describe("#759 T7: Expand Files on an auto-collapsed pane opens the overlay", () => {
  it("overlays the document, moves focus into the tree, and emits expanded/manual", async () => {
    const { events } = await bootWithDoc();
    await autoCollapse();

    await click(edgeTab());

    expect(filesState()).toBe("overlay");
    const aside = filesAside();
    expect(aside?.hasAttribute("data-dm-files-overlay")).toBe(true);
    expect(aside?.className).toContain("absolute");
    // The edge tab stays in flow and reports the overlay as expanded.
    const tab = edgeTab();
    expect(tab.getAttribute("aria-expanded")).toBe("true");
    expect(tab.closest("[data-dm-files-state]")?.getAttribute("data-dm-files-state")).toBe("auto");
    await waitFor(() => expect(aside?.contains(document.activeElement)).toBe(true));
    expect(filesToggles(events)).toEqual([
      { region: "files", state: "collapsed", trigger: "auto" },
      { region: "files", state: "expanded", trigger: "manual" },
    ]);
  });

  it("an overlay docks once room returns, with no telemetry", async () => {
    const { events } = await bootWithDoc();
    await autoCollapse();
    await click(edgeTab());
    const asideBefore = filesAside();

    await report(AUTO_ROOMY);

    expect(filesState()).toBe("docked");
    // The same aside — the tree was never unmounted.
    expect(filesAside()).toBe(asideBefore);
    expect(filesAside()?.hasAttribute("data-dm-files-overlay")).toBe(false);
    expect(filesToggles(events)).toHaveLength(2);
  });
});

describe("#759 T9: the overlay dismisses back to auto-collapsed", () => {
  it("Escape returns to auto, refocuses the edge tab, and emits nothing", async () => {
    const { events } = await bootWithDoc();
    await autoCollapse();
    await click(edgeTab());
    const aside = filesAside();
    if (!aside) throw new Error("no overlay");
    await waitFor(() => expect(aside.contains(document.activeElement)).toBe(true));
    const before = filesToggles(events).length;

    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? aside, { key: "Escape" });
    });

    expect(filesState()).toBe("auto");
    expect(filesAside()).toBeNull();
    expect(document.activeElement).toBe(edgeTab());
    expect(filesToggles(events)).toHaveLength(before);
  });

  it("pointer-down outside the overlay returns to auto; inside it does not", async () => {
    const { events } = await bootWithDoc();
    await autoCollapse();
    await click(edgeTab());
    const before = filesToggles(events).length;

    const aside = filesAside();
    if (!aside) throw new Error("no overlay");
    await act(async () => {
      fireEvent.pointerDown(aside);
    });
    expect(filesState()).toBe("overlay");

    await act(async () => {
      fireEvent.pointerDown(screen.getByTestId("doc-stub"));
    });
    expect(filesState()).toBe("auto");
    expect(filesToggles(events)).toHaveLength(before);
  });

  it("opening a document from the overlay returns to auto", async () => {
    await bootWithDoc();
    await autoCollapse();
    await click(edgeTab());
    const tree = screen.getByRole("tree", { name: "Files" });
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes("plan.md"));
    if (!leaf) throw new Error("no plan.md row");
    act(() => {
      leaf.focus();
    });
    await click(leaf);
    expect(filesState()).toBe("auto");
    // The aside unmounted; focus went to the edge tab first, not to <body>.
    expect(document.activeElement).toBe(edgeTab());
  });
});

describe("#759 T8: Expand Files on a user-closed pane", () => {
  it("docks when L0 fits beside the docked pane, without moving focus", async () => {
    const { events } = await bootWithDoc();
    await click(screen.getByRole("button", { name: "Collapse Files" }));
    expect(filesState()).toBe("user");
    // Measured while closed: 900 − 248 = 652 ≥ 400.
    await report({ need0: 400, clientWidth: 900 });
    const parked = parkFocusOutside();

    await click(edgeTab());

    expect(filesState()).toBe("docked");
    expect(document.activeElement).toBe(parked);
    expect(filesToggles(events)).toEqual([
      { region: "files", state: "collapsed", trigger: "manual" },
      { region: "files", state: "expanded", trigger: "manual" },
    ]);
  });

  it("overlays when L0 would not fit, moving focus into the tree", async () => {
    const { events } = await bootWithDoc();
    await click(screen.getByRole("button", { name: "Collapse Files" }));
    // 813 − 248 = 565 < 700.
    await report(AUTO_STILL_SHORT);
    parkFocusOutside();

    await click(edgeTab());

    expect(filesState()).toBe("overlay");
    expect(edgeTab().getAttribute("aria-expanded")).toBe("true");
    await waitFor(() => expect(filesAside()?.contains(document.activeElement)).toBe(true));
    expect(filesToggles(events)).toEqual([
      { region: "files", state: "collapsed", trigger: "manual" },
      { region: "files", state: "expanded", trigger: "manual" },
    ]);
  });
});

describe("#759 T10: Collapse Files is a user close, never restored automatically", () => {
  it("from docked: user-closed edge tab, collapsed/manual, and roomy reports never reopen it", async () => {
    const { events } = await bootWithDoc();
    await click(screen.getByRole("button", { name: "Collapse Files" }));

    expect(filesState()).toBe("user");
    const tab = edgeTab();
    expect(tab.closest("[data-dm-files-state]")?.getAttribute("data-dm-files-state")).toBe("user");
    expect(tab.hasAttribute("title")).toBe(false);

    await report({ need0: 300, clientWidth: 2000 });
    await report({ need0: 300, clientWidth: 2000, docOpen: false });
    expect(filesState()).toBe("user");
    expect(filesToggles(events)).toEqual([{ region: "files", state: "collapsed", trigger: "manual" }]);
  });

  it("from the overlay: user-closed", async () => {
    const { events } = await bootWithDoc();
    await autoCollapse();
    await click(edgeTab());
    await click(screen.getByRole("button", { name: "Collapse Files" }));
    expect(filesState()).toBe("user");
    expect(filesToggles(events).at(-1)).toEqual({ region: "files", state: "collapsed", trigger: "manual" });
  });
});

// ---------------------------------------------------------------------------
// T11 — force-open sites (the breadcrumb reveal stands in for all three)
// ---------------------------------------------------------------------------

describe("#759 T11: a force-open behaves as T8 without telemetry", () => {
  it("docks a user-closed pane when nothing is measured", async () => {
    const { events } = await bootWithDoc();
    await click(screen.getByRole("button", { name: "Collapse Files" }));
    const before = filesToggles(events).length;

    await act(async () => {
      docProps().onRevealFolder?.(WS.ws, "notes");
    });

    expect(filesState()).toBe("docked");
    await waitFor(() =>
      expect(within(screen.getByRole("tree", { name: "Files" })).getByText("a.md")).toBeTruthy()
    );
    expect(filesToggles(events)).toHaveLength(before);
  });

  it("overlays when L0 would not fit beside the docked pane", async () => {
    const { events } = await bootWithDoc();
    await autoCollapse();
    const before = filesToggles(events).length;

    await act(async () => {
      docProps().onRevealFolder?.(WS.ws, "notes");
    });

    expect(filesState()).toBe("overlay");
    expect(filesToggles(events)).toHaveLength(before);
  });
});

// ---------------------------------------------------------------------------
// T12 — the separator's dynamic maximum
// ---------------------------------------------------------------------------

describe("#759 T12: the separator cannot push the header out of L0", () => {
  it("reports 560 when nothing is measured", async () => {
    await bootWithDoc();
    const sep = screen.getByRole("separator", { name: "Resize files pane" });
    expect(sep.getAttribute("aria-valuemax")).toBe("560");
  });

  it("clamps to the width plus the header's spare room, and the keyboard stops there", async () => {
    await bootWithDoc();
    // Docked: 600 − 500 = 100px spare → max 288 + 100 = 388.
    await report({ need0: 500, clientWidth: 600 });
    const sep = screen.getByRole("separator", { name: "Resize files pane" });
    expect(sep.getAttribute("aria-valuemax")).toBe("388");

    // Each step narrows the bar by what the pane gained; the header re-reports
    // (as its ResizeObserver would), so the ceiling stays at 288 + 100.
    for (let i = 0; i < 10; i++) {
      await act(async () => {
        fireEvent.keyDown(screen.getByRole("separator", { name: "Resize files pane" }), {
          key: "ArrowRight",
        });
      });
      const width = parseInt(filesAside()?.style.width ?? "0", 10);
      await report({ need0: 500, clientWidth: 600 - (width - 288) });
      expect(
        screen.getByRole("separator", { name: "Resize files pane" }).getAttribute("aria-valuemax")
      ).toBe("388");
    }
    expect(filesAside()?.style.width).toBe("388px");
    expect(filesState()).toBe("docked");
  });
});

// ---------------------------------------------------------------------------
// T13 — focus in Files, or a drag, defers the Files step
// ---------------------------------------------------------------------------

describe("#759 T13: the Files step waits for focus to leave Files and for a drag to end", () => {
  it("focus inside Files: filesCanYield is false and a fold request is ignored; focusout re-evaluates", async () => {
    const { events } = await bootWithDoc();
    const collapse = screen.getByRole("button", { name: "Collapse Files" });
    act(() => {
      collapse.focus();
    });
    expect(docProps().filesCanYield).toBe(false);

    // The real header never asks for L1 while filesCanYield is false; a report
    // that does is ignored by the shell all the same.
    await report(DOCKED_SHORT);
    expect(filesState()).toBe("docked");
    expect(filesToggles(events)).toHaveLength(0);

    // Focus leaves Files: the yield is allowed again, and the shell
    // re-evaluates the standing report on focusout — the header's last word is
    // still "fold", so Files folds now, exactly once. (Intended: a deferral
    // that ends re-runs the decision rather than waiting for a new report.)
    parkFocusOutside();
    expect(filesState()).toBe("auto");
    expect(filesToggles(events)).toEqual([{ region: "files", state: "collapsed", trigger: "auto" }]);
  });

  it("focusout re-allows the yield; a fresh report then folds", async () => {
    await bootWithDoc();
    act(() => {
      screen.getByRole("button", { name: "Collapse Files" }).focus();
    });
    expect(docProps().filesCanYield).toBe(false);
    // Meanwhile the header compacts itself and does not ask for Files.
    await report({ need0: 500, clientWidth: 565 });
    parkFocusOutside();
    expect(docProps().filesCanYield).toBe(true);
    expect(filesState()).toBe("docked");

    await report(DOCKED_SHORT);
    expect(filesState()).toBe("auto");
  });

  it("a window blur does not end the deferral; focus leaving Files after the window returns does", async () => {
    await bootWithDoc();
    const collapse = screen.getByRole("button", { name: "Collapse Files" });
    act(() => {
      collapse.focus();
    });
    await report(DOCKED_SHORT);
    expect(filesState()).toBe("docked");

    // The app loses focus: the row stays the active element.
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    await act(async () => {
      fireEvent.blur(collapse, { relatedTarget: null });
    });
    expect(document.activeElement).toBe(collapse);
    expect(docProps().filesCanYield).toBe(false);
    expect(filesState()).toBe("docked");

    // The window returns with focus still on the row: still deferred.
    hasFocus.mockReturnValue(true);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(filesState()).toBe("docked");
    hasFocus.mockRestore();

    parkFocusOutside();
    expect(filesState()).toBe("auto");
  });

  it("a pointer press that moves focus out of Files ends the deferral only after the press", async () => {
    await bootWithDoc();
    const collapse = screen.getByRole("button", { name: "Collapse Files" });
    act(() => {
      collapse.focus();
    });
    await report(DOCKED_SHORT);
    const parked = within(screen.getByTestId("doc-stub")).getByRole("button", { name: "Parked" });

    await act(async () => {
      fireEvent.pointerDown(parked);
    });
    parkFocusOutside();
    // Mid-press: nothing under the pointer moves yet.
    expect(docProps().filesCanYield).toBe(false);
    expect(filesState()).toBe("docked");

    await act(async () => {
      fireEvent.pointerUp(parked);
      fireEvent.click(parked);
    });
    await waitFor(() => expect(filesState()).toBe("auto"));
    expect(docProps().filesCanYield).toBe(false); // docked → auto: nothing left to yield
  });

  it("a press released outside the window cannot leave the deferral stuck: the next key ends it", async () => {
    await bootWithDoc();
    const collapse = screen.getByRole("button", { name: "Collapse Files" });
    act(() => {
      collapse.focus();
    });
    await report(DOCKED_SHORT);
    const parked = within(screen.getByTestId("doc-stub")).getByRole("button", { name: "Parked" });

    await act(async () => {
      fireEvent.pointerDown(parked);
    });
    parkFocusOutside();
    expect(filesState()).toBe("docked");

    // No pointerup ever arrives (released over another window); a keystroke
    // proves the press is over.
    await act(async () => {
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Tab" });
    });
    await waitFor(() => expect(filesState()).toBe("auto"));
  });

  it("a separator drag defers the fold until pointerup", async () => {
    await bootWithDoc();
    const sep = screen.getByRole("separator", { name: "Resize files pane" });
    const pointer = (type: string, clientX: number): Event => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX });
      Object.defineProperty(event, "pointerId", { value: 1 });
      return event;
    };
    await act(async () => {
      fireEvent(sep, pointer("pointerdown", 400));
    });
    expect(docProps().filesCanYield).toBe(false);
    await report(DOCKED_SHORT);
    expect(filesState()).toBe("docked");

    await act(async () => {
      fireEvent(sep, pointer("pointerup", 400));
    });
    expect(filesState()).toBe("auto");
  });
});

// ---------------------------------------------------------------------------
// T15 — no document open
// ---------------------------------------------------------------------------

describe("#759 T15: with no document open, an auto or overlaid pane docks", () => {
  it("a docOpen:false report docks an auto-collapsed pane with expanded/auto", async () => {
    const { events } = await bootWithDoc();
    await autoCollapse();
    await report({ docOpen: false });
    expect(filesState()).toBe("docked");
    expect(filesToggles(events)).toEqual([
      { region: "files", state: "collapsed", trigger: "auto" },
      { region: "files", state: "expanded", trigger: "auto" },
    ]);
  });

  it("going to the landing (DocumentView unmounts) docks an auto-collapsed pane", async () => {
    const { events } = await bootWithDoc();
    await autoCollapse();
    await act(async () => {
      docProps().onGoHome?.();
    });
    await waitFor(() => expect(screen.queryByTestId("doc-stub")).toBeNull());
    expect(filesState()).toBe("docked");
    expect(filesToggles(events).at(-1)).toEqual({ region: "files", state: "expanded", trigger: "auto" });
    // The report is forgotten: the separator is back to its unmeasured maximum.
    expect(
      screen.getByRole("separator", { name: "Resize files pane" }).getAttribute("aria-valuemax")
    ).toBe("560");
  });

  it("going to the landing docks an overlay without telemetry", async () => {
    const { events } = await bootWithDoc();
    await autoCollapse();
    await click(edgeTab());
    const before = filesToggles(events).length;
    await act(async () => {
      docProps().onGoHome?.();
    });
    await waitFor(() => expect(screen.queryByTestId("doc-stub")).toBeNull());
    expect(filesState()).toBe("docked");
    expect(filesToggles(events)).toHaveLength(before);
  });
});
