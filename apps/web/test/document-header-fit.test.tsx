// @vitest-environment jsdom
//
// #759 — the responsive document header (spec
// `specs/responsive-document-header-design.md`, 4.1–4.3 and section 5).
//
// jsdom has no layout, so every case drives the fold ladder through the
// `measureHeaderFit` test seam (spec site 21): a measurement for the RENDERED
// level, closing over mutable per-level widths. jsdom has no ResizeObserver
// either, so the only evaluation trigger here is a commit — which is the
// production design (the layout effect runs after every commit); a test widens
// or narrows the "window" by mutating the widths and re-rendering.
//
// With the widths below and no Back button (two gaps):
//   need(L) = 28 + 24 + min(120, title) + mode(L) + right(L)
//   L0 = 672, L2 = 562, L3 = 482, L4 = 432.
// L3 exists only while a sign-off chip is drawn; without one the ladder goes
// L2 → L4.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { Annotation } from "@draftmesh/contracts";
import { DocumentView, headerModeOptions } from "../src/ui/document-view";
import type { HeaderFitReport, HeaderLevel, HeaderMeasurement } from "../src/ui/pane-fit";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import type { CurrentPrincipal } from "../src/workspaces/identity-store";
import { TOKEN, stubProvider, infoResponse, docReadResponse } from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

// Suggest/Edit mount the ProseMirror surface, which reaches for DOM APIs jsdom
// lacks (same polyfills as document-view-mode.test.tsx).
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(() => {
  cleanup();
});

interface Widths {
  clientWidth: number;
  title: number;
  back: number;
  mode: Record<HeaderLevel, number>;
  right: Record<HeaderLevel, number>;
}

function baseWidths(clientWidth: number): Widths {
  return {
    clientWidth,
    title: 300,
    back: 0,
    mode: { 0: 200, 2: 90, 3: 90, 4: 40 },
    right: { 0: 300, 2: 300, 3: 220, 4: 220 },
  };
}
const NEED0 = 672;

const PATH_A = "notes/alpha.md";
const PATH_B = "notes/beta.md";
const CONTENT = "# Alpha plan\n\nThe body of the plan.\n";

const ME: CurrentPrincipal = {
  principalId: "p-me",
  displayName: "Me",
  email: null,
  principalKind: "user",
};

/** My own approval of an older hash: draws the "Approved (outdated)" chip and
 *  owes me a stale "Review vN…" — the chip makes L3 applicable. */
function myStaleApproval(): Annotation {
  return {
    type: "approval",
    id: "ap-me",
    author: "Me",
    principalId: "p-me",
    principalKind: "user",
    timestamp: "2026-09-12T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: { decision: "approved", contentHash: "sha256:old", versionId: "v1" },
    spliceByteOffset: 0,
  };
}

type Props = ComponentProps<typeof DocumentView>;

interface Harness {
  widths: Widths;
  measured: HeaderLevel[];
  open: (path?: string) => Promise<void>;
  rerender: (over?: Partial<Props>) => Promise<void>;
  unmount: () => void;
}

async function mount(opts: {
  ws: string;
  widths: Widths;
  markers?: Annotation[];
  filesCanYield?: boolean;
  currentPrincipal?: CurrentPrincipal;
  onHeaderFit?: (report: HeaderFitReport) => void;
}): Promise<Harness> {
  const connStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: mswFetch(
      http.get("*/v1/info", () => infoResponse()),
      ...[PATH_A, PATH_B].map((p) =>
        http.get(`*/v1/workspaces/${opts.ws}/docs/${p}`, () =>
          docReadResponse({ content: CONTENT, markers: opts.markers ?? [], versionId: "V1" })
        )
      )
    ),
  });
  await connStore.connect();
  const connState = connStore.getState();
  if (connState.status !== "connected") throw new Error("test setup: connection did not settle");
  const { request } = connState;

  const docReadStore = createDocReadStore({ request });
  const harness: Harness = {
    widths: opts.widths,
    measured: [],
    open: async (path = PATH_A) => {
      await act(async () => {
        void docReadStore.open(opts.ws, path);
      });
      await waitFor(() => {
        expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
      });
    },
    rerender: async () => {},
    unmount: () => {},
  };
  const measureHeaderFit = (lvl: HeaderLevel): HeaderMeasurement => {
    harness.measured.push(lvl);
    const w = harness.widths;
    return {
      clientWidth: w.clientWidth,
      titleScrollWidth: w.title,
      backWidth: w.back,
      modeWidth: w.mode[lvl],
      rightWidth: w.right[lvl],
    };
  };

  let props: Props = {
    docReadStore,
    docSaveStore: createDocSaveStore({ request }),
    docHistoryStore: createDocHistoryStore({ request }),
    markerOpStore: createMarkerOpStore({ request }),
    approvalOpStore: createApprovalOpStore({ request }),
    signoffRequestOpStore: createSignoffRequestOpStore({ request }),
    request,
    measureHeaderFit,
    filesCanYield: opts.filesCanYield ?? false,
    ...(opts.currentPrincipal !== undefined ? { currentPrincipal: opts.currentPrincipal } : {}),
    ...(opts.onHeaderFit !== undefined ? { onHeaderFit: opts.onHeaderFit } : {}),
  };
  const view = render(<DocumentView {...props} />);
  harness.rerender = async (over = {}) => {
    props = { ...props, ...over };
    await act(async () => {
      view.rerender(<DocumentView {...props} />);
    });
  };
  harness.unmount = () => view.unmount();
  return harness;
}

function level(): string | null {
  return document.querySelector("[data-dm-doc-bar]")?.getAttribute("data-dm-header-level") ?? null;
}
function indicator(): Element | null {
  return document.querySelector("[data-dm-mode-indicator]");
}
function modeTrigger(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-dm-mode-menu-trigger]");
}
function overflowTrigger(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-dm-overflow-trigger]");
}
function segmentGroup(): HTMLElement | null {
  return screen.queryByRole("group", { name: "Document mode" });
}

// ---------------------------------------------------------------------------

describe("each fold level renders its own form", () => {
  it("L0 segments, L2 menu, L3 compact chip, L4 static word — the mode indicator at every level", async () => {
    const h = await mount({
      ws: "01WSFITFORMS00000000000AA",
      widths: baseWidths(1000),
      markers: [myStaleApproval()],
      currentPrincipal: ME,
    });
    await h.open();

    // L0: the full segmented control.
    expect(level()).toBe("0");
    expect(indicator()?.getAttribute("data-dm-mode-indicator")).toBe("view");
    expect(segmentGroup()).not.toBeNull();
    expect(modeTrigger()).toBeNull();
    const chip = document.querySelector("[data-dm-signoff-chip]");
    expect(chip).not.toBeNull();
    expect(chip?.getAttribute("aria-label")).toBeNull();

    // L2: the one-button menu, labelled with the current mode.
    h.widths = baseWidths(600);
    await h.rerender();
    expect(level()).toBe("2");
    expect(indicator()).not.toBeNull();
    expect(segmentGroup()).toBeNull();
    expect(modeTrigger()?.getAttribute("aria-label")).toBe("Document mode: Read");

    // L3: the chip folds to an icon with its full words on aria-label/title.
    h.widths = baseWidths(500);
    await h.rerender();
    expect(level()).toBe("3");
    expect(indicator()).not.toBeNull();
    expect(modeTrigger()).not.toBeNull();
    const compact = document.querySelector("[data-dm-signoff-chip]");
    expect(compact?.getAttribute("aria-label")).toMatch(/^Approved \(outdated\)/);

    // L4: only the current mode's word stays in the header.
    h.widths = baseWidths(450);
    await h.rerender();
    expect(level()).toBe("4");
    expect(indicator()?.getAttribute("data-dm-mode-indicator")).toBe("view");
    expect(modeTrigger()).toBeNull();
    expect(segmentGroup()).toBeNull();
    expect(document.querySelector("[data-dm-mode-current]")?.textContent).toBe("Read");
    // The never-fold controls are all still there.
    expect(overflowTrigger()).not.toBeNull();
    expect(document.querySelector("[data-dm-signoff-review]")).not.toBeNull();
    expect(screen.getByRole("button", { name: /^Comments, \d+ open$/ })).toBeTruthy();
    expect(document.querySelector("[data-dm-doc-bar-right]")).not.toBeNull();

    // And back: unfolding runs in reverse.
    h.widths = baseWidths(1000);
    await h.rerender();
    expect(level()).toBe("0");
    expect(segmentGroup()).not.toBeNull();
  });
});

describe("the Files step (L1) and the report", () => {
  it("asks the shell to fold Files when L0 does not fit and Files may yield", async () => {
    const reports: HeaderFitReport[] = [];
    const h = await mount({
      ws: "01WSFITFILES000000000000AA",
      widths: baseWidths(600),
      filesCanYield: true,
      onHeaderFit: (r) => reports.push(r),
    });
    await h.open();

    // The header does NOT compact itself while Files can give width back.
    expect(level()).toBe("0");
    expect(reports.at(-1)).toEqual({
      wantFilesFolded: true,
      need0: NEED0,
      clientWidth: 600,
      docOpen: true,
    });

    // The shell folds Files: the article gains 288 − 40 and Files can no
    // longer yield. L0 fits, the request is withdrawn.
    h.widths = baseWidths(848);
    await h.rerender({ filesCanYield: false });
    expect(level()).toBe("0");
    expect(reports.at(-1)).toEqual({
      wantFilesFolded: false,
      need0: NEED0,
      clientWidth: 848,
      docOpen: true,
    });
  });

  it("a header compacted while Files was deferred asks for Files once the deferral ends (even at L4)", async () => {
    const reports: HeaderFitReport[] = [];
    const h = await mount({
      ws: "01WSFITFILESDEFER0000000AA",
      widths: baseWidths(300),
      filesCanYield: false,
      onHeaderFit: (r) => reports.push(r),
    });
    await h.open();
    // T13: focus in Files — the header compacts itself to its terminal level.
    await waitFor(() => expect(level()).toBe("4"));
    expect(reports.at(-1)?.wantFilesFolded).toBe(false);

    // Focus leaves Files: still too narrow at L4, so the header now asks the
    // shell for the Files step instead of holding there for good.
    await h.rerender({ filesCanYield: true });
    await waitFor(() => expect(reports.at(-1)?.wantFilesFolded).toBe(true));
    expect(level()).toBe("4");
  });

  it("repeated identical measurements send nothing new and never loop", async () => {
    const onHeaderFit = vi.fn<(r: HeaderFitReport) => void>();
    const h = await mount({
      ws: "01WSFITDEDUPE00000000000AA",
      widths: baseWidths(600),
      onHeaderFit,
    });
    await h.open();
    expect(level()).toBe("2");
    const reportsBefore = onHeaderFit.mock.calls.length;
    expect(reportsBefore).toBeGreaterThan(0);

    const measuredBefore = h.measured.length;
    await h.rerender();
    await h.rerender();
    await h.rerender();
    // One evaluation per commit and no self-triggered commits: an evaluation
    // that changes nothing sets no state.
    expect(h.measured.length - measuredBefore).toBe(3);
    expect(onHeaderFit.mock.calls.length).toBe(reportsBefore);

    // A new callback identity alone is not a reason to report.
    const replacement = vi.fn<(r: HeaderFitReport) => void>();
    await h.rerender({ onHeaderFit: replacement });
    expect(replacement).not.toHaveBeenCalled();
    expect(onHeaderFit.mock.calls.length).toBe(reportsBefore);

    // A sub-pixel change is not a change either.
    h.widths = { ...h.widths, clientWidth: 600.4 };
    await h.rerender();
    expect(replacement).not.toHaveBeenCalled();
  });

  it("a zero-width bar holds: no decision and no report", async () => {
    const onHeaderFit = vi.fn<(r: HeaderFitReport) => void>();
    const h = await mount({
      ws: "01WSFITZERO00000000000000AA",
      widths: baseWidths(0),
      filesCanYield: true,
      onHeaderFit,
    });
    await h.open();
    await h.rerender();
    expect(level()).toBe("0");
    expect(onHeaderFit).not.toHaveBeenCalled();
  });

  it("unmount reports docOpen false", async () => {
    const reports: HeaderFitReport[] = [];
    const h = await mount({
      ws: "01WSFITUNMOUNT0000000000AA",
      widths: baseWidths(600),
      onHeaderFit: (r) => reports.push(r),
    });
    await h.open();
    expect(reports.at(-1)?.docOpen).toBe(true);
    act(() => {
      h.unmount();
    });
    expect(reports.at(-1)).toEqual({
      wantFilesFolded: false,
      need0: null,
      clientWidth: 0,
      docOpen: false,
    });
  });

  it("a document change resets the ladder to L0 and re-records its needs (T14)", async () => {
    const reports: HeaderFitReport[] = [];
    const h = await mount({
      ws: "01WSFITRESET000000000000AA",
      widths: baseWidths(450),
      onHeaderFit: (r) => reports.push(r),
    });
    await h.open(PATH_A);
    expect(level()).toBe("4");
    expect(reports.at(-1)?.need0).toBe(NEED0);

    // Document B has a wider full mode control. Same width, so a header that
    // did NOT reset would stay at L4 with A's recorded need0 forever.
    h.widths = { ...baseWidths(450), mode: { 0: 260, 2: 90, 3: 90, 4: 40 } };
    await h.open(PATH_B);
    await waitFor(() => {
      expect(reports.at(-1)?.need0).toBe(NEED0 + 60);
    });
    expect(level()).toBe("4");
  });
});

describe("the ResizeObserver path (T5/T6)", () => {
  it("observes the bar, the mode container and the right cluster, and folds/unfolds on a resize with no commit", async () => {
    const instances: MockResizeObserver[] = [];
    class MockResizeObserver {
      readonly targets = new Set<Element>();
      constructor(readonly callback: ResizeObserverCallback) {
        instances.push(this);
      }
      observe(target: Element): void {
        this.targets.add(target);
      }
      unobserve(target: Element): void {
        this.targets.delete(target);
      }
      disconnect(): void {
        this.targets.clear();
      }
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    try {
      const reports: HeaderFitReport[] = [];
      const h = await mount({
        ws: "01WSFITOBSERVER00000000AA",
        widths: baseWidths(1000),
        onHeaderFit: (r) => reports.push(r),
      });
      await h.open();
      expect(level()).toBe("0");

      const bar = document.querySelector("[data-dm-doc-bar]")!;
      const fitObserver = instances.find((i) => i.targets.has(bar));
      expect(fitObserver).toBeDefined();
      const observed = [...fitObserver!.targets];
      expect(observed).toHaveLength(3);
      expect(observed).toContain(indicator());
      expect(observed).toContain(document.querySelector("[data-dm-doc-bar-right]"));
      // Never the doc region: the rail is not arbitrated against (#406).
      expect(observed).not.toContain(document.querySelector("[data-dm-doc-scroll]"));

      // The window narrows: one observer callback, no re-render from the test.
      h.widths = baseWidths(450);
      act(() => {
        fitObserver!.callback([], fitObserver as unknown as ResizeObserver);
      });
      expect(level()).toBe("4");
      expect(reports.at(-1)?.clientWidth).toBe(450);
      // The mode container is the same element at every level, so the
      // observer still has it.
      expect(fitObserver!.targets.has(indicator()!)).toBe(true);

      // …and widens again.
      h.widths = baseWidths(1000);
      act(() => {
        fitObserver!.callback([], fitObserver as unknown as ResizeObserver);
      });
      expect(level()).toBe("0");
      expect(reports.at(-1)?.clientWidth).toBe(1000);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("switching mode from a folded header", () => {
  it("the L2 menu switches mode and keeps the segments' availability", async () => {
    const h = await mount({ ws: "01WSFITMENU0000000000000AA", widths: baseWidths(600) });
    await h.open();
    expect(level()).toBe("2");

    await act(async () => {
      fireEvent.click(modeTrigger()!);
    });
    const menu = screen.getByRole("menu", { name: "Document mode" });
    const rows = within(menu).getAllByRole("menuitemradio");
    expect(rows.map((r) => r.textContent)).toEqual(["Read", "Suggest", "Edit"]);
    expect(rows[0]?.getAttribute("aria-checked")).toBe("true");
    // Nothing is blocked on a live buffer: no row carries a reason.
    expect(rows.every((r) => !r.hasAttribute("disabled") && r.getAttribute("title") === null)).toBe(
      true
    );

    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Suggest" }));
    });
    await waitFor(() => {
      expect(indicator()?.getAttribute("data-dm-mode-indicator")).toBe("suggest");
    });
    expect(screen.queryByRole("menu", { name: "Document mode" })).toBeNull();
    expect(modeTrigger()?.getAttribute("aria-label")).toBe("Document mode: Suggest");
  });

  it("the L4 ⋯ radio rows switch mode, and the roving focus reaches them", async () => {
    const h = await mount({ ws: "01WSFITOVERFLOW000000000AA", widths: baseWidths(450) });
    await h.open();
    expect(level()).toBe("4");

    await act(async () => {
      fireEvent.click(overflowTrigger()!);
    });
    const menu = screen.getByRole("menu", { name: "Document actions" });
    const group = within(menu).getByRole("group", { name: "Document mode" });
    const radios = within(group).getAllByRole("menuitemradio");
    expect(radios.map((r) => r.textContent)).toEqual(["Read", "Suggest", "Edit"]);
    expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
    // The group is FIRST: the menu opens on the Read radio, and ArrowDown
    // moves through the radios before any ordinary row.
    await waitFor(() => expect(document.activeElement).toBe(radios[0]));
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    await waitFor(() => expect(document.activeElement).toBe(radios[1]));
    // End leaves the group for the last row; Home wraps back into it.
    fireEvent.keyDown(menu, { key: "End" });
    await waitFor(() => expect(group.contains(document.activeElement)).toBe(false));
    fireEvent.keyDown(menu, { key: "Home" });
    await waitFor(() => expect(document.activeElement).toBe(radios[0]));

    await act(async () => {
      fireEvent.click(within(group).getByRole("menuitemradio", { name: "Edit" }));
    });
    await waitFor(() => {
      expect(indicator()?.getAttribute("data-dm-mode-indicator")).toBe("edit");
    });
    expect(document.querySelector("[data-dm-mode-current]")?.textContent).toBe("Edit");
  });

  it("the option builder keeps both disabled reasons", () => {
    const pm = headerModeOptions({
      suggest: true,
      edit: true,
      source: false,
      pmSwitchBlocked: true,
      canModify: true,
    });
    expect(pm.map((o) => o.mode)).toEqual(["view", "suggest", "edit"]);
    expect(pm[0]?.disabled).toBe(true);
    expect(pm[0]?.title).toMatch(/.+/);
    expect(pm[1]?.disabled).toBe(true);
    expect(pm[1]?.title).toBe(pm[0]?.title);
    expect(pm[2]?.disabled).toBeUndefined();

    const overlay = headerModeOptions({
      suggest: true,
      edit: true,
      source: true,
      pmSwitchBlocked: false,
      canModify: false,
    });
    expect(overlay.map((o) => o.label)).toEqual(["Read", "Suggest", "Edit", "Source"]);
    expect(overlay[2]?.disabled).toBe(true);
    expect(overlay[2]?.title).toBe(
      "Can't edit while previewing a version or the latest server content"
    );
    expect(overlay[0]?.disabled).toBeUndefined();
  });
});

describe("focus and open popovers across a fold", () => {
  it("focus moves from a segment to the menu trigger to ⋯, and back", async () => {
    const h = await mount({ ws: "01WSFITFOCUS00000000000AA", widths: baseWidths(1000) });
    await h.open();
    const read = within(segmentGroup()!).getByRole("button", { name: "Read" });
    read.focus();
    expect(document.activeElement).toBe(read);

    h.widths = baseWidths(600);
    await h.rerender();
    expect(level()).toBe("2");
    expect(document.activeElement).toBe(modeTrigger());

    h.widths = baseWidths(450);
    await h.rerender();
    expect(level()).toBe("4");
    expect(document.activeElement).toBe(overflowTrigger());

    // Unfolding reverses only what the folds did: ⋯ → trigger → the active
    // segment.
    h.widths = baseWidths(1000);
    await h.rerender();
    expect(level()).toBe("0");
    expect(document.activeElement?.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement?.textContent).toBe("Read");
  });

  it("an open Review popover keeps its typed note through L2 → L3", async () => {
    const h = await mount({
      ws: "01WSFITREVIEW0000000000AA",
      widths: baseWidths(600),
      markers: [myStaleApproval()],
      currentPrincipal: ME,
    });
    await h.open();
    expect(level()).toBe("2");

    const review = document.querySelector<HTMLElement>("[data-dm-signoff-review]");
    expect(review).not.toBeNull();
    await act(async () => {
      fireEvent.click(review!);
    });
    const dialog = await screen.findByRole("dialog");
    const note = within(dialog).getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(note, { target: { value: "Close — one more pass on section 2." } });

    h.widths = baseWidths(500);
    await h.rerender();
    expect(level()).toBe("3");
    const still = within(screen.getByRole("dialog")).getByRole("textbox") as HTMLTextAreaElement;
    expect(still).toBe(note);
    expect(still.value).toBe("Close — one more pass on section 2.");
  });

  it("an open mode menu closes on L2 → L4 and focus moves to ⋯", async () => {
    const h = await mount({ ws: "01WSFITMENUCLOSE0000000AA", widths: baseWidths(600) });
    await h.open();
    expect(level()).toBe("2");
    await act(async () => {
      fireEvent.click(modeTrigger()!);
    });
    const menu = screen.getByRole("menu", { name: "Document mode" });
    await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));

    h.widths = baseWidths(450);
    await h.rerender();
    expect(level()).toBe("4");
    expect(screen.queryByRole("menu", { name: "Document mode" })).toBeNull();
    expect(document.activeElement).toBe(overflowTrigger());

    // The menu does not spring back open when the header unfolds to L2.
    h.widths = baseWidths(600);
    await h.rerender();
    expect(level()).toBe("2");
    expect(screen.queryByRole("menu", { name: "Document mode" })).toBeNull();
    expect(modeTrigger()?.getAttribute("aria-expanded")).toBe("false");
  });

  it("unfolding waits while ⋯ is open, and proceeds once it closes", async () => {
    const h = await mount({ ws: "01WSFITDEFER000000000000AA", widths: baseWidths(450) });
    await h.open();
    expect(level()).toBe("4");
    await act(async () => {
      fireEvent.click(overflowTrigger()!);
    });
    expect(screen.getByRole("menu", { name: "Document actions" })).toBeTruthy();

    h.widths = baseWidths(1000);
    await h.rerender();
    expect(level()).toBe("4");
    expect(screen.getByRole("menu", { name: "Document actions" })).toBeTruthy();

    await act(async () => {
      fireEvent.click(overflowTrigger()!);
    });
    expect(screen.queryByRole("menu", { name: "Document actions" })).toBeNull();
    expect(level()).toBe("0");
  });
});
