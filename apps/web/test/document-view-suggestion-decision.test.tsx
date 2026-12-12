// @vitest-environment jsdom
//
// Component integration tests for P1-4/P1-5: suggestion Accept/Reject wired
// through the marker-op store to the daemon's decision PATCH contract
// (`{ baseVersionId, action }` → 200 `{ versionId, content }`, no `marker`
// field), and orphaned-suggestion visibility (stays in the normal
// list/margin with a disabled Accept + reason, never dropped into the
// "Orphaned comments" section other orphaned marker types use).
//
// Harness mirrors document-view-annotate.test.tsx's scenario 2 pattern
// (reply-then-resolve): renderAndSettle → pickWorkspace → openDocument →
// expandCommentsPanel → interact → assert PATCH body + adopted content.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  decisionResponse,
  suggestionOrphanedResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";
import { findDocSurface, getDocString } from "./pm-test-utils";
import { INSERT_6000 } from "./fixtures/suggestion-fixtures";

/**
 * Epic #406 Phase 0+1 made each chip a SUMMARY: one primary verb on the card
 * and everything else behind the "⋯" (Thread actions) menu. #762 brought
 * Reject back out: a decider sees Accept (primary) and Reject (secondary)
 * on the card, and the "⋯" no longer carries a Reject row. The PATCH
 * contract Reject sends is unchanged, which is what these cases buy; the
 * menu helper stays for the cases that assert what the "⋯" does NOT hold.
 */
function chipMenu(chip: HTMLElement): HTMLElement {
  fireEvent.click(within(chip).getByRole("button", { name: "Thread actions" }));
  return within(chip).getByRole("menu", { name: "Thread actions" });
}

const WS = wsSummary({ ws: "01WSSUGDEC00000000000AA", path: "/Users/maya/docs" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nship by Q3\n\nOther content.";

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-12T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

type RouteMap = RequestHandler[];

function baseRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  await import("../src/ui/document-view");
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox).getAllByRole("option").find(
      (o) => (o.textContent ?? "").includes(lastSegment)
    );
    if (!option) throw new Error(`no workspace option for ${lastSegment}`);
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

async function openDocument(path: string): Promise<void> {
  const leafName = path.split("/").filter((s) => s.length > 0).pop() ?? path;
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const items = within(tree).getAllByRole("treeitem");
    const leaf = items.find(
      (item) =>
        item.hasAttribute("aria-selected") &&
        (item.textContent ?? "").includes(leafName)
    );
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

async function expandCommentsPanel(): Promise<void> {
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    await act(async () => { fireEvent.click(toggle); });
  }
}

function suggestionMarker(over?: Partial<Annotation>): Annotation {
  return {
    type: "suggestion",
    id: "s-1",
    author: "alice",
    status: "open",
    replies: [],
    anchor: "ship by Q3",
    payload: { op: "replace", replacement: "ship by Q4" },
    spliceByteOffset: 10,
    ...over,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Accept: confirm flow → PATCH {baseVersionId, action:"accept"} → adopt
// ---------------------------------------------------------------------------

describe("suggestion Accept", () => {
  it("Confirm accept PATCHes {baseVersionId:'V1', action:'accept'} with no other fields; on 200 the marker is gone and content is adopted", async () => {
    const s1 = suggestionMarker();
    let docGetCount = 0;
    const capturedPatches: unknown[] = [];

    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("s-1")}`, () =>
        decisionResponse("V2", "# Plan\n\nship by Q4\n\nOther content.")
      ),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content: DOC_CONTENT, markers: [s1], versionId: "V1" });
        return docReadResponse({ content: "# Plan\n\nship by Q4\n\nOther content.", markers: [], versionId: "V2" });
      }),
      ...baseRoutes(),
    ];
    const baseFetch = mswFetch(...routes);
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        try { capturedPatches.push(JSON.parse(init?.body as string)); } catch { /* */ }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).not.toBeNull();
    });

    const chip = document.querySelector("[data-dm-marker-id='s-1']")!;
    const acceptBtn = within(chip as HTMLElement).getByRole("button", { name: "Accept suggestion" });
    await act(async () => { fireEvent.click(acceptBtn); });
    const confirmBtn = within(chip as HTMLElement).getByRole("button", { name: "Confirm accept" });
    await act(async () => { fireEvent.click(confirmBtn); });

    await waitFor(() => {
      expect(capturedPatches.length).toBeGreaterThanOrEqual(1);
    });
    expect(capturedPatches[0]).toEqual({ baseVersionId: "V1", action: "accept" });

    // The suggestion marker is removed server-side — its chip disappears once
    // the canonical content is adopted, and the accepted text is visible.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).toBeNull();
    });
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("ship by Q4");
    });
  });
});

// ---------------------------------------------------------------------------
// Reject: arm → (optional reason) → confirm → PATCH {baseVersionId,
// action:"reject"[, reason]} (#1171)
// ---------------------------------------------------------------------------

describe("suggestion Reject", () => {
  /** Open the doc with one suggestion, arm Reject on its card, optionally
   *  type a reason, confirm, and return every PATCH body sent. */
  async function rejectThroughCard(reason: string | null): Promise<unknown[]> {
    const s1 = suggestionMarker();
    let docGetCount = 0;
    const capturedPatches: unknown[] = [];

    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("s-1")}`, () =>
        decisionResponse("V2", DOC_CONTENT)
      ),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content: DOC_CONTENT, markers: [s1], versionId: "V1" });
        return docReadResponse({ content: DOC_CONTENT, markers: [], versionId: "V2" });
      }),
      ...baseRoutes(),
    ];
    const baseFetch = mswFetch(...routes);
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        try { capturedPatches.push(JSON.parse(init?.body as string)); } catch { /* */ }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).not.toBeNull();
    });

    const chip = document.querySelector("[data-dm-marker-id='s-1']")! as HTMLElement;
    // #762: Reject is a button on the card. #1171: it ARMS the reason step.
    const rejectBtn = within(chip).getByRole("button", { name: "Reject suggestion" });
    await act(async () => { fireEvent.click(rejectBtn); });
    expect(capturedPatches).toHaveLength(0);
    const field = within(chip).getByRole("textbox", { name: "Reason for rejecting (optional)" });
    if (reason !== null) fireEvent.change(field, { target: { value: reason } });
    await act(async () => {
      fireEvent.click(chip.querySelector("[data-dm-reject-confirm]") as HTMLElement);
    });

    await waitFor(() => {
      expect(capturedPatches.length).toBeGreaterThanOrEqual(1);
    });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).toBeNull();
    });
    return capturedPatches;
  }

  it("Reject with a blank reason PATCHes {baseVersionId:'V1', action:'reject'} — no reason key", async () => {
    const patches = await rejectThroughCard(null);
    expect(patches[0]).toEqual({ baseVersionId: "V1", action: "reject" });
    expect(Object.prototype.hasOwnProperty.call(patches[0], "reason")).toBe(false);
  });

  it("Reject with a typed reason PATCHes the trimmed reason beside the action", async () => {
    const patches = await rejectThroughCard("  Out of scope for v1  ");
    expect(patches[0]).toEqual({ baseVersionId: "V1", action: "reject", reason: "Out of scope for v1" });
  });

  it("whitespace-only reason is no reason", async () => {
    const patches = await rejectThroughCard("   ");
    expect(patches[0]).toEqual({ baseVersionId: "V1", action: "reject" });
  });
});

// ---------------------------------------------------------------------------
// Orphaned suggestion: stays visible outside "Orphaned comments"
// ---------------------------------------------------------------------------

describe("orphaned suggestion visibility", () => {
  it("renders in the normal comments list (not the Orphaned comments section) with the reason and Reject as the card's button", async () => {
    const s1 = suggestionMarker({ orphaned: true });
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [s1], versionId: "V1" })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).not.toBeNull();
    });

    // Never dropped into the separate orphaned-only section.
    expect(screen.queryByRole("region", { name: "Orphaned comments" })).toBeNull();

    const chip = document.querySelector("[data-dm-marker-id='s-1']")!;
    expect(within(chip as HTMLElement).getByText("The original text has changed")).toBeTruthy();

    // #447: an orphaned suggestion can only be rejected, so Reject is the
    // card's one button — no dead Accept, and no second Reject in the "⋯".
    expect(within(chip as HTMLElement).queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    const rejectBtn = within(chip as HTMLElement).getByRole("button", { name: "Reject suggestion" });
    expect(rejectBtn.hasAttribute("disabled")).toBe(false);
    expect(
      within(chipMenu(chip as HTMLElement)).queryByRole("menuitem", { name: "Reject suggestion" })
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 409 suggestion_orphaned on accept: daemon message surfaced verbatim
// ---------------------------------------------------------------------------

describe("409 suggestion_orphaned on accept", () => {
  it("surfaces the daemon's envelope message in the marker failure banner", async () => {
    const s1 = suggestionMarker();
    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("s-1")}`, () =>
        suggestionOrphanedResponse()
      ),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [s1], versionId: "V1" })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).not.toBeNull();
    });

    const chip = document.querySelector("[data-dm-marker-id='s-1']")!;
    const acceptBtn = within(chip as HTMLElement).getByRole("button", { name: "Accept suggestion" });
    await act(async () => { fireEvent.click(acceptBtn); });
    const confirmBtn = within(chip as HTMLElement).getByRole("button", { name: "Confirm accept" });
    await act(async () => { fireEvent.click(confirmBtn); });

    await waitFor(() => {
      expect(
        screen.getByText("This suggestion no longer applies — the text it referenced has changed")
      ).toBeTruthy();
    });
  });
});

// ---------------------------------------------------------------------------
// Resolve absent; Accept is the ONE primary on a decider's suggestion card
// ---------------------------------------------------------------------------

describe("suggestion card affordances in the live document view", () => {
  it("never renders Resolve anywhere; Accept is the primary, Reject is on the card, and Reply is not drawn for a decider", async () => {
    const s1 = suggestionMarker();
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, markers: [s1], versionId: "V1" })
      ),
      ...baseRoutes(),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-1']")).not.toBeNull();
    });

    const chip = document.querySelector("[data-dm-marker-id='s-1']")! as HTMLElement;
    // The original invariant, unchanged and now checked on BOTH surfaces: a
    // suggestion is decided, never "resolved", so Resolve is offered neither
    // as the primary nor as a row of the "⋯" menu.
    expect(within(chip).queryByRole("button", { name: "Resolve" })).toBeNull();
    const menu = chipMenu(chip);
    expect(within(menu).queryByRole("menuitem", { name: "Resolve" })).toBeNull();
    // #762: Reject is on the card for a decider, and the "⋯" holds none.
    expect(within(menu).queryByRole("menuitem", { name: "Reject suggestion" })).toBeNull();
    expect(within(chip).getByRole("button", { name: "Reject suggestion" })).toBeTruthy();

    // The board's `primaryFor`: a viewer who can DECIDE gets Accept as the one
    // primary verb. Reply is the primary only for a suggest-mode viewer who
    // cannot decide — so on this card it is drawn nowhere.
    expect(within(chip).getByRole("button", { name: "Accept suggestion" })).toBeTruthy();
    expect(within(chip).queryByRole("button", { name: "Reply" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #762 §5 "No write from reading": clamp, expand, Show full change and the
// Rendered/Source toggle are view state only.
// ---------------------------------------------------------------------------

describe("no write from reading a suggestion (#762)", () => {
  it("expanding the reason, opening Show full change, toggling Source and closing send no write and leave the buffer unchanged", async () => {
    const anchor = INSERT_6000.anchor ?? "";
    const content = `# Plan\n\n${anchor}\n\nOther content.`;
    const s1: Annotation = { ...INSERT_6000, spliceByteOffset: content.indexOf(anchor) };
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content, markers: [s1], versionId: "V1" })
      ),
      ...baseRoutes(),
    ];
    const baseFetch = mswFetch(...routes);
    // Every request's METHOD, so the assertion is "no non-GET", never a total
    // (AGENTS.md: a blanket count breaks the moment a new probe lands).
    const methods: string[] = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      methods.push(method);
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await expandCommentsPanel();

    const selector = `[data-dm-marker-id='${INSERT_6000.id}']`;
    await waitFor(() => {
      expect(document.querySelector(selector)).not.toBeNull();
    });
    // #1461 U5.5: the document as the live surface stands for it (PM in Read).
    await findDocSurface();
    const docBefore = getDocString();
    const writesBefore = methods.filter((m) => m !== "GET").length;

    const chip = document.querySelector(selector)! as HTMLElement;
    // The card's change is clipped, and its reason (239 chars) is clamped.
    expect(chip.querySelector("[data-dm-sc-clipped]")).not.toBeNull();
    const more = within(chip).getByRole("button", { name: "More" });
    await act(async () => { fireEvent.click(more); });
    expect(more.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Show full change" }));
    });
    const dialog = screen.getByRole("dialog");
    const toggle = within(dialog).getByRole("group", { name: "Change view" });
    const source = within(toggle).getByRole("button", { name: "Source" });
    await act(async () => { fireEvent.click(source); });
    expect(source.getAttribute("aria-pressed")).toBe("true");
    // Source is the exact bytes.
    const payload = INSERT_6000.payload as { replacement: string };
    expect(dialog.querySelector("ins pre")?.textContent).toBe(payload.replacement);

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    // Collapse the reason again, for good measure — still view state.
    await act(async () => { fireEvent.click(within(chip).getByRole("button", { name: "Less" })); });

    expect(methods.filter((m) => m !== "GET").length).toBe(writesBefore);
    expect(methods.filter((m) => m !== "GET")).toEqual([]);
    expect(getDocString()).toBe(docBefore);
    expect(document.querySelector(selector)).not.toBeNull();
  });
});
