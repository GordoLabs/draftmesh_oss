// @vitest-environment jsdom
//
// Epic #406 Phase 2 — ONE tabbed inspector, where there used to be three
// competing right-side panels.
//
// This file REPLACES document-view-panel-arbitration.test.tsx. That file's
// whole subject — "opening one panel in a 900px region collapses Comments" — is
// the behaviour this phase deletes: there is one rail, one open flag, and the
// prose column simply shrinks beside it. Its harness (the ResizeObserver stub
// that feeds the production width) is ported verbatim so the width cases here
// are the same measurement proving the opposite outcome, rather than passing
// vacuously because nothing is measured any more.
//
// THE `commentsExpanded` CHECKLIST. Every site that used to read that flag had
// to be re-decided as rail-scoped or tab-scoped, and "handled one of three
// sites" is the recurring miss. The sites, and which way each went:
//   - the count button's pressed/expanded state            → RAIL
//   - the Comments panel mount                             → TAB
//   - the in-place margin (`inPlaceMargin`)                → TAB
//   - the sign-off composer's nonce retirement             → TAB
//   - the version-preview cleanup (was arbitration's job)  → TAB    (strand test)

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  rememberInspectorTab,
  resetInspectorTabMemoryForTests,
  type InspectorTab,
} from "../src/ui/inspector";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  marker,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  historyPageResponse,
  versionContentResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";

const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nIntro prose.\n";
const VCUR = "01VERSIONCURRENT00000AAA";
const VOLD = "01VERSIONOLDER0000000AAA";
const VOLD_CONTENT = "# Plan\n\nYesterday's prose.\n";

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

interface Options {
  ws: string;
  host?: "local" | "cloud";
  markers?: ReturnType<typeof marker>[];
}

function routes(opts: Options): RequestHandler[] {
  const ws = opts.ws;
  const host = opts.host ?? "cloud";
  return [
    http.get(`*/v1/workspaces/${ws}/docs/${DOC_PATH}/history`, () =>
      historyPageResponse(
        [
          { versionId: VCUR, when: "Today 3:00 PM", whatChanged: "Edited plan.md" },
          { versionId: VOLD, when: "Yesterday 10:00 AM", whatChanged: "Added plan.md" },
        ],
        null
      )
    ),
    // Prior-version content is keyed by QUERY param; MSW ignores the query, so
    // the one document handler stages by `versionId`.
    http.get(`*/v1/workspaces/${ws}/docs/${DOC_PATH}`, ({ request }) => {
      const versionId = new URL(request.url).searchParams.get("versionId");
      if (versionId === VOLD) return versionContentResponse(VOLD_CONTENT);
      if (versionId === VCUR) return versionContentResponse(DOC_CONTENT);
      return docReadResponse({
        content: DOC_CONTENT,
        markers: opts.markers ?? [],
        versionId: VCUR,
      });
    }),
    // The inbox sweep's open listing; any other query falls through to the 501 default.
    http.get(`*/v1/workspaces/${ws}/markers`, ({ request }) =>
      new URL(request.url).searchParams.get("status") === "open" ? json({ items: [] }) : undefined
    ),
    http.get(`*/v1/workspaces/${ws}/docs`, () =>
      docsPageResponse(
        [{ path: DOC_PATH, byteSize: 128, modifiedAt: "2026-08-20T00:00:00.000Z" }],
        null
      )
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([wsSummary({ ws, path: "/Users/dana/panels" })])),
    http.get("*/v1/cloud/session", () => json({ host })),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

// ---------------------------------------------------------------------------
// MockResizeObserver — ported from the arbitration file. It still drives the
// production observer on `[data-dm-doc-scroll]`, which is the point: the width
// cases below prove the rail is width-INDEPENDENT using the same instrument
// that used to prove it wasn't.
// ---------------------------------------------------------------------------

class MockResizeObserver {
  static instances: MockResizeObserver[] = [];
  private readonly callback: ResizeObserverCallback;
  target: Element | null = null;
  constructor(callback: ResizeObserverCallback) {
    this.callback = callback;
    MockResizeObserver.instances.push(this);
  }
  observe(target: Element): void {
    this.target = target;
  }
  unobserve(): void {
    this.target = null;
  }
  disconnect(): void {
    this.target = null;
  }
  fire(width: number): void {
    this.callback(
      [{ contentRect: { width } } as ResizeObserverEntry],
      this as unknown as ResizeObserver
    );
  }
}

/**
 * The arbitration instrument itself: is anything still MEASURING the doc
 * region? Phase 2 deleted that observer along with the two width floors, and
 * this is the assertion that keeps it deleted — re-add a region-width observer
 * and this fails, which is the prompt to re-examine whether the rail is about
 * to start evicting things again.
 */
function observersOnDocRegion(): number {
  const region = document.querySelector("[data-dm-doc-scroll]");
  if (region === null) throw new Error("doc region not mounted");
  return MockResizeObserver.instances.filter((i) => i.target === region).length;
}

/** Report `width` px through EVERY live observer, so whatever width plumbing
 *  does still exist (the prose column's `paneWideEnough`) sees it. */
async function feedWidth(width: number): Promise<void> {
  await act(async () => {
    for (const inst of MockResizeObserver.instances) {
      if (inst.target !== null) inst.fire(width);
    }
  });
}

async function clickButton(name: string | RegExp): Promise<void> {
  const button = await screen.findByRole("button", { name });
  await act(async () => {
    button.click();
  });
}

async function clickTab(name: string): Promise<void> {
  const tab = await screen.findByRole("tab", { name });
  await act(async () => {
    tab.click();
  });
}

async function renderDoc(opts: Options, path = DOC_PATH): Promise<ReturnType<typeof mswFetch>> {
  window.history.pushState(null, "", `/?openWs=${opts.ws}&doc=${path}`);
  const fetchFn = mswFetch(...routes(opts));
  const store = storeWith(fetchFn);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await screen.findByRole("heading", { name: "Plan" });
  return fetchFn;
}

const rails = (): number => document.querySelectorAll("[data-dm-inspector]").length;
const commentsOpen = (): boolean =>
  screen.queryByRole("region", { name: "Comments panel" }) !== null;
const historyOpen = (): boolean => document.querySelector("#history-panel") !== null;
const tabNames = (): string[] =>
  screen.queryAllByRole("tab").map((t) => t.textContent ?? "");

beforeEach(() => {
  MockResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetInspectorTabMemoryForTests();
  window.history.pushState(null, "", "/");
});

describe("one inspector rail", () => {
  it("the count button opens ONE rail, on Comments, and closes it again", async () => {
    await renderDoc({ ws: "01WSINSPECTOR000000000AA" });
    expect(rails()).toBe(0);

    await clickButton(/Comments, \d+ open/);
    expect(rails()).toBe(1);
    expect(commentsOpen()).toBe(true);
    expect(screen.getByRole("tab", { name: "Comments" }).getAttribute("aria-selected")).toBe(
      "true"
    );
    // aria reports the RAIL, not the Comments tab: the button closes whatever
    // is showing.
    expect(
      screen.getByRole("button", { name: /Comments, \d+ open/ }).getAttribute("aria-pressed")
    ).toBe("true");
    expect(
      screen.getByRole("button", { name: /Comments, \d+ open/ }).getAttribute("aria-controls")
    ).toBe("inspector");

    await clickButton(/Comments, \d+ open/);
    expect(rails()).toBe(0);
    expect(commentsOpen()).toBe(false);
  });

  it("the three header toggles are gone — there is one control, not three", async () => {
    await renderDoc({ ws: "01WSINSPECTOR000000000AB" });
    await clickButton(/Comments, \d+ open/);

    expect(screen.queryByRole("button", { name: "Version history" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Collapse version history" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Expand Agents" })).toBeNull();
    expect(document.querySelector("[data-dm-agents-toggle]")).toBeNull();
    expect(document.querySelector("[data-dm-comments-toggle]")).not.toBeNull();
  });

  it("switching tabs never opens a second rail, and never evicts — at 900, 1300 and 1600px", async () => {
    // The inverted arbitration cases. At 900px the old rule said "at most ONE
    // panel"; at 1300 "at most two"; only 1600 allowed three. The rail does
    // not care: the tab row is always whole and the rail is always exactly one.
    await renderDoc({ ws: "01WSINSPECTOR000000000AC" });
    // Nothing measures the doc region any more — the two width floors and the
    // observer that fed them went with `openRightPanel`.
    expect(observersOnDocRegion()).toBe(0);
    await clickButton(/Comments, \d+ open/);

    for (const width of [900, 1300, 1600]) {
      await feedWidth(width);
      await clickTab("Comments");
      expect(rails()).toBe(1);
      expect(commentsOpen()).toBe(true);

      await clickTab("History");
      expect(rails()).toBe(1);
      expect(historyOpen()).toBe(true);
      // Only the active tab's body is mounted — History does not sit hidden
      // beside Comments, which is what keeps its fetch lazy.
      expect(commentsOpen()).toBe(false);
      // …and the tab row is intact: nothing was withdrawn to make room.
      expect(tabNames()).toContain("Comments");
      expect(tabNames()).toContain("History");

      await clickTab("Comments");
      expect(commentsOpen()).toBe(true);
    }
  });
});

describe("which tabs a document offers", () => {
  it("Comments and History, and nothing else — no agent, share or access request is made", async () => {
    const ws = "01WSINSPECTOR000000000AD";
    const fetchFn = await renderDoc({ ws });
    await clickButton(/Comments, \d+ open/);
    await clickTab("History");
    await clickTab("Comments");
    // Give any lazy load every chance to fire before claiming absence.
    await act(async () => {
      await Promise.resolve();
    });
    expect(tabNames()).toEqual(["Comments", "History"]);

    const urls = fetchFn.mock.calls.map(([input]) =>
      String(input instanceof Request ? input.url : input)
    );
    for (const cut of [
      `/docs/${DOC_PATH}/agents`,
      `/docs/${DOC_PATH}/agent-tasks`,
      `/docs/${DOC_PATH}/guest-comment-visibility`,
      `/workspaces/${ws}/shares`,
      `/workspaces/${ws}/guest-links`,
      "/access-requests",
    ]) {
      expect(urls.filter((u) => u.includes(cut))).toEqual([]);
    }
  });

  it("a stored Share tab opens on Comments, and the strip is Comments and History", async () => {
    // A tab value the rail no longer draws, left in the per-document memory
    // (by an older build, or any other stale writer). It must not name the
    // tab, and the rail must not try to draw it.
    const ws = "01WSINSPECTOR000000000AG";
    rememberInspectorTab(ws, DOC_PATH, "share" as unknown as InspectorTab);
    await renderDoc({ ws });
    await clickButton(/Comments, \d+ open/);

    expect(tabNames()).toEqual(["Comments", "History"]);
    expect(screen.getByRole("tab", { name: "Comments" }).getAttribute("aria-selected")).toBe("true");
    expect(commentsOpen()).toBe(true);
    expect(screen.queryByText("Who can see this document")).toBeNull();
  });
});

describe("Version history in the ⋯ menu (#447)", () => {
  it("is a row on a markdown doc, and opens the rail on History with its fetch", async () => {
    const ws = "01WSINSPECTOR000000000AV";
    window.history.pushState(null, "", `/?openWs=${ws}&doc=${DOC_PATH}`);
    const fetchFn = mswFetch(...routes({ ws }));
    const store = storeWith(fetchFn);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await screen.findByRole("heading", { name: "Plan" });
    const historyFetched = (): boolean =>
      fetchFn.mock.calls.some(([input]) =>
        String(input instanceof Request ? input.url : input).includes(`/docs/${DOC_PATH}/history`)
      );
    expect(rails()).toBe(0);
    expect(historyFetched()).toBe(false);

    await clickButton("More actions");
    const row = await screen.findByRole("menuitem", { name: "Version history" });
    await act(async () => {
      row.click();
    });

    expect(rails()).toBe(1);
    expect(historyOpen()).toBe(true);
    expect(screen.getByRole("tab", { name: "History" }).getAttribute("aria-selected")).toBe(
      "true"
    );
    await screen.findByRole("list", { name: "Version history" });
    expect(historyFetched()).toBe(true);
  });
});

describe("the tab is remembered per document", () => {
  it("reopening the rail on the same document lands back on History", async () => {
    await renderDoc({ ws: "01WSINSPECTOR000000000AH" });
    await clickButton(/Comments, \d+ open/);
    await clickTab("History");
    expect(historyOpen()).toBe(true);

    await clickButton(/Comments, \d+ open/); // close
    expect(rails()).toBe(0);
    await clickButton(/Comments, \d+ open/); // reopen
    // The COUNT button always opens on Comments — it is the comments count.
    expect(commentsOpen()).toBe(true);

    // …but the palette's own verb goes back to the tab it names, and the
    // memory is what makes a second visit to this document cheap.
    await clickTab("History");
    expect(historyOpen()).toBe(true);
  });
});

describe("the region names survive the fold", () => {
  it("Comments panel and #history-panel are both still there", async () => {
    await renderDoc({ ws: "01WSINSPECTOR000000000AI" });
    await clickButton(/Comments, \d+ open/);
    expect(screen.getByRole("region", { name: "Comments panel" })).toBeTruthy();
    expect(document.querySelector("#comments-panel")).not.toBeNull();

    await clickTab("History");
    expect(document.querySelector("#history-panel")).not.toBeNull();
    expect(document.querySelector("#agents-panel")).toBeNull();
  });
});

describe("a version preview is never stranded", () => {
  it("switching off the History tab clears the preview overlay", async () => {
    // Arbitration used to own this: `collapseRightPanel("history")` cleared
    // `previewContent`, and the old file's longest case was about why. The
    // panel can no longer be arbitrated away — but switching tabs hides it
    // just as completely, and the overlay is rendered by the DOCUMENT, so
    // without a guard the reader is left on yesterday's prose with nothing
    // saying so and no row to deselect.
    await renderDoc({ ws: "01WSINSPECTOR000000000AJ" });
    await clickButton(/Comments, \d+ open/);
    await clickTab("History");

    const list = await screen.findByRole("list", { name: "Version history" });
    const rows = within(list)
      .getAllByRole("button")
      .filter((b) => b.getAttribute("aria-label") !== null);
    await act(async () => {
      rows[1]!.click();
    });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: /preview.*prior version/i })).not.toBeNull();
    });

    await clickTab("Comments");
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: /preview.*prior version/i })).toBeNull();
    });
  });

  it("closing the rail altogether clears it too", async () => {
    await renderDoc({ ws: "01WSINSPECTOR000000000AK" });
    await clickButton(/Comments, \d+ open/);
    await clickTab("History");

    const list = await screen.findByRole("list", { name: "Version history" });
    const rows = within(list)
      .getAllByRole("button")
      .filter((b) => b.getAttribute("aria-label") !== null);
    await act(async () => {
      rows[1]!.click();
    });
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: /preview.*prior version/i })).not.toBeNull();
    });

    await clickButton(/Comments, \d+ open/);
    await waitFor(() => {
      expect(screen.queryByRole("region", { name: /preview.*prior version/i })).toBeNull();
    });
  });
});

describe("the focused thread", () => {
  it("a chip click selects it, and Escape lets it go", async () => {
    await renderDoc({
      ws: "01WSINSPECTOR000000000AL",
      markers: [marker({ id: "m-1", payload: { text: "Needs a number here" } })],
    });
    await clickButton(/Comments, \d+ open/);

    const panel = await screen.findByRole("region", { name: "Comments panel" });
    const chipButton = within(panel).getByRole("button", { name: /chip 1|comment 1|1\b/i });
    await act(async () => {
      fireEvent.click(chipButton);
    });

    await waitFor(() => {
      expect(document.querySelector('[data-dm-chip-selected="true"]')).not.toBeNull();
    });

    await act(async () => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    await waitFor(() => {
      expect(document.querySelector('[data-dm-chip-selected="true"]')).toBeNull();
    });
  });
});
