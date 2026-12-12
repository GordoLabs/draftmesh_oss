// @vitest-environment jsdom
//
// WEB-019 (part B): navigation-triggered leaving-doc save. When the user
// switches documents via the navigator tree (or back / conflict-resolve, both
// of which route through the same shell `loadDoc` chokepoint as tree nav),
// the doc being LEFT must be flushed + force-saved, bound to ITS OWN
// ws/path/base, and that PUT must actually reach the daemon (durable) even
// though the UI immediately rebinds to the newly-opened document.
//
// Harness mirrors document-view-save.test.tsx's two-doc setup (see its
// "edge: doc-switch mid-save" describe block): renderAndSettle → pickWorkspace
// → openDocument → interact → assert, with an mswFetch exposing two
// sibling documents in the same workspace so a tree click can switch between
// them.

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
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  docSaveResponse,
  staleResponse,
  wsSummary,
} from "./helpers";
import { getCmView } from "./cm-test-utils";
import { ensureCodeView, findDocSurface } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

// ---------------------------------------------------------------------------
// Fixed workspace + two sibling documents
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSNAVSAVE0000000000000A", path: "/Users/maya/docs" });
const DOC_PATH = "plan.md";
const DOC_PATH_2 = "notes.md";
const DOC_CONTENT = "# Plan\n\nSome initial content.";
const DOC_VERSION_V0 = "V0";
const EDITED_CONTENT = "# Plan\n\nEdited content.";
const DOC_2_CONTENT = "# Notes";
const DOC_2_VERSION = "VN0";

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-12T10:00:00.000Z" };
}

interface CapturedPut {
  path: string;
  body: { content?: string; baseVersionId?: string };
}

/**
 * Builds an mswFetch exposing both DOC_PATH and DOC_PATH_2 in the
 * same workspace, and wraps it with a spy that records every PUT (path +
 * parsed body) so tests can assert exactly which doc/base a save targeted —
 * this is also how "durability" is verified: a recorded PUT means the request
 * actually reached the (mocked) daemon, independent of whatever the UI shows
 * after navigating away.
 */
function buildTrackedFetch(): { fetchFn: typeof fetch; puts: CapturedPut[] } {
  const puts: CapturedPut[] = [];
  const routed = mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })
    ),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docSaveResponse("V1")),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH_2}`, () =>
      docReadResponse({ content: DOC_2_CONTENT, versionId: DOC_2_VERSION })
    ),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH_2}`, () => docSaveResponse("VN1")),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH), doc(DOC_PATH_2)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );

  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const method = (
      (input instanceof Request ? input.method : (init as RequestInit | undefined)?.method) ?? "GET"
    ).toUpperCase();
    const url = input instanceof Request ? input.url : String(input);
    if (method === "PUT") {
      const rawBody =
        input instanceof Request ? await input.clone().text() : (init as RequestInit | undefined)?.body;
      let parsed: { content?: string; baseVersionId?: string } = {};
      try {
        parsed = JSON.parse(typeof rawBody === "string" ? rawBody : "{}");
      } catch {
        parsed = {};
      }
      // Record before dispatching, so a PUT is captured even if the response
      // is never awaited by the UI (e.g. its result is dropped post-navigate).
      puts.push({ path: url, body: parsed });
    }
    return routed(input, init);
  });

  return { fetchFn, puts };
}

/**
 * Like buildTrackedFetch, but doc A's PUT resolves 412 precondition_failed
 * instead of 200 — used to pin the WEB-019 cross-doc deferral: the leaving
 * doc's 412 conflict signal is a known, intentional drop (see the describe
 * block below), not something this test is asserting should be fixed.
 */
function buildTrackedFetchWithStaleLeavingSave(): { fetchFn: typeof fetch; puts: CapturedPut[] } {
  const puts: CapturedPut[] = [];
  const routed = mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })
    ),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => staleResponse()),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH_2}`, () =>
      docReadResponse({ content: DOC_2_CONTENT, versionId: DOC_2_VERSION })
    ),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH_2}`, () => docSaveResponse("VN1")),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH), doc(DOC_PATH_2)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );

  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const method = (
      (input instanceof Request ? input.method : (init as RequestInit | undefined)?.method) ?? "GET"
    ).toUpperCase();
    const url = input instanceof Request ? input.url : String(input);
    if (method === "PUT") {
      const rawBody =
        input instanceof Request ? await input.clone().text() : (init as RequestInit | undefined)?.body;
      let parsed: { content?: string; baseVersionId?: string } = {};
      try {
        parsed = JSON.parse(typeof rawBody === "string" ? rawBody : "{}");
      } catch {
        parsed = {};
      }
      // Record before dispatching, so a PUT is captured even if the response
      // is never awaited by the UI (e.g. its result is dropped post-navigate).
      puts.push({ path: url, body: parsed });
    }
    return routed(input, init);
  });

  return { fetchFn, puts };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

/** Select the workspace in the Workspaces listbox (single-select UX). */
async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox).getAllByRole("option").find(
      (o) => (o.textContent ?? "").includes(lastSegment)
    );
    if (option === undefined) throw new Error(`no workspace option for ${lastSegment}`);
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

/** Click the leaf treeitem for the given workspace-relative path (WEB-007). */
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
    if (leaf === undefined) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/** Wait for the CM6 editor to mount for the currently-open document. */
async function waitForEditor(): Promise<void> {
  await findDocSurface();
}

/** Replace the whole CM6 buffer (SPIKE-ER-01: imperative dispatch stands in
 *  for typing under jsdom — see test/cm-test-utils.ts). */
async function typeIntoEditor(value: string): Promise<void> {
  ensureCodeView(); // #1461 U5.2: the CM6 buffer is live only in Code
  const view = getCmView();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// AC 1 + AC 3: navigating (tree) saves the leaving doc bound to its own base,
// and that save is durable — the PUT actually reaches the daemon as part of
// the switch (not merely reflected in transient UI state that then navigates
// away).
// ---------------------------------------------------------------------------

describe("WEB-019: tree navigation saves the leaving document", () => {
  it("switching from an edited doc A to doc B fires a PUT for A carrying A's edited bytes and A's own base, and B opens against its own base", async () => {
    const { fetchFn, puts } = buildTrackedFetch();
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Edit doc A but never manually save — the buffer is dirty when we switch.
    await typeIntoEditor(EDITED_CONTENT);
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Edited"))).toBe(true);
    });

    // Tree-switch to doc B. loadDoc's beforeLeave hook must flush+save A
    // BEFORE docSaveStore.reset()/docReadStore.open() rebind to B.
    await openDocument(DOC_PATH_2);

    // B opens successfully. Note: per the binding invariant exercised by the
    // sibling "edge: doc-switch mid-save" test in document-view-save.test.tsx,
    // A's still-dirty buffer (its "navigate" save response was dropped by the
    // generation guard, not resolved as "saved") is preserved rather than
    // silently discarded — so the editor may stay on the Code surface rather
    // than re-showing the Rich sentinel. Wait on [data-dm-doc-bar] instead; it
    // is only rendered in the "loaded" branch (regardless of Rich/Code
    // surface), which is the reliable signal that B has finished loading.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    // A durable PUT for doc A's path fired, carrying A's edited bytes and A's
    // own baseVersionId (V0) — never B's path or B's base.
    await waitFor(() => {
      const aPut = puts.find((p) => p.path.includes(`/docs/${DOC_PATH}`));
      expect(aPut).toBeDefined();
      expect(aPut?.body).toMatchObject({
        content: EDITED_CONTENT,
        baseVersionId: DOC_VERSION_V0,
      });
    });

    // No cross-binding: doc A's edited bytes are never sent against doc B's
    // base, nor is a PUT for doc B's path ever issued (B was never edited).
    const bPuts = puts.filter((p) => p.path.includes(`/docs/${DOC_PATH_2}`));
    expect(bPuts).toHaveLength(0);
    for (const p of puts) {
      expect(p.body.baseVersionId).not.toBe(DOC_2_VERSION);
    }

    // Exactly one PUT total (doc A's leaving-save) — the switch itself never
    // issues a save for the freshly-opened doc B.
    expect(puts).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// AC 2: a clean leaving doc never issues a PUT on switch (no-op guard).
// ---------------------------------------------------------------------------

describe("WEB-019: clean leaving document is a no-op on switch", () => {
  it("switching from an unedited doc A to doc B fires zero PUTs", async () => {
    const { fetchFn, puts } = buildTrackedFetch();
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // No edit made — buffer === lastSaved, so beforeLeave's saveCurrent must
    // no-op (docSaveStore.save is never called).
    await openDocument(DOC_PATH_2);
    await waitForEditor();

    // Give any (incorrectly-fired) async save a moment to reach the fetch spy.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(puts).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// AC 3 (explicit durability framing): the leaving-doc PUT is dispatched to
// the daemon even though doc-save-store.reset() runs immediately afterward
// and bumps the generation counter (dropping the response from the UI). The
// request itself must not be aborted/cancelled by that reset.
// ---------------------------------------------------------------------------

describe("WEB-019: leaving-doc save survives the store reset that follows it", () => {
  it("the leaving doc's PUT is recorded by the fetch layer despite the immediate docSaveStore.reset()", async () => {
    const { fetchFn, puts } = buildTrackedFetch();
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();
    await typeIntoEditor(EDITED_CONTENT);

    await openDocument(DOC_PATH_2);
    // See the note in the previous describe block: A's dirty buffer is
    // preserved (its save response is dropped, not resolved), so B may load
    // with the editor still on the Code surface. [data-dm-doc-bar] is the
    // reliable "B finished loading" signal (present in the "loaded" branch
    // regardless of Rich/Code surface).
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    // The request reached the mocked daemon layer (fetchFn was actually
    // invoked with a PUT for doc A) — this is the durability guarantee: reset()
    // no longer aborts the in-flight/just-dispatched controller, it only bumps
    // the generation so the (still-completing) response is dropped from the UI.
    await waitFor(() => {
      expect(puts.some((p) => p.path.includes(`/docs/${DOC_PATH}`))).toBe(true);
    });

    // The new doc B's UI is unaffected by A's now-stale save resolving late —
    // no stale/save banners bleed onto B.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const statuses = screen.getAllByRole("status");
    expect(
      statuses.every(
        (s) =>
          !s.textContent?.includes("This document changed since you loaded it")
      )
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Known deferral (WEB-019 open question): a 412 on the leaving doc's
// navigate-save is dispatched (durable attempt reaches the daemon) but its
// conflict signal is dropped by the save store's generation guard before it
// can be surfaced — a proper cross-doc "unsaved changes on <path>" recovery
// affordance is future work. This test PINS that current behavior so it
// stays a conscious, documented decision rather than an accident.
// ---------------------------------------------------------------------------

describe("WEB-019: leaving-doc navigate-save 412 does not surface on the newly-opened doc (known deferral)", () => {
  it("a 412 on the leaving doc's navigate-save is dispatched but its conflict signal is not surfaced on the newly-opened doc (known deferral)", async () => {
    const { fetchFn, puts } = buildTrackedFetchWithStaleLeavingSave();
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Edit doc A but never manually save — the buffer is dirty when we switch.
    await typeIntoEditor(EDITED_CONTENT);
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Edited"))).toBe(true);
    });

    // Tree-switch to doc B. The leaving-doc save for A is dispatched and the
    // mocked daemon rejects it 412 (A was advanced elsewhere) — but
    // docSaveStore.reset() has already bumped the generation counter by the
    // time that 412 resolves, so the generation guard drops the result and no
    // UI state is written from it (this is the WEB-019 cross-doc deferral).
    await openDocument(DOC_PATH_2);

    // B still finishes loading normally.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-doc-bar]")).not.toBeNull();
    });

    // (a) The leaving-doc save for A WAS dispatched/durable — a PUT for A's
    // path reached the (mocked) daemon, even though its 412 result is
    // discarded by the generation guard.
    await waitFor(() => {
      expect(puts.some((p) => p.path.includes(`/docs/${DOC_PATH}`))).toBe(true);
    });

    // Give the (already-resolved) 412 response a moment to be processed by
    // the generation-guarded handler, so we're asserting on settled state.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    // (b) No stale/"catching up"/conflict banner bleeds onto newly-opened doc
    // B — A's dropped 412 conflict signal is not surfaced anywhere in the UI.
    const statuses = screen.getAllByRole("status");
    expect(
      statuses.every(
        (s) =>
          !s.textContent?.includes("This document changed since you loaded it") &&
          !s.textContent?.includes("Catching up")
      )
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Issue #883 Part B (AC 10/11): the trail survives tree opens and Home, and
// Forward returns what Back stepped off.
// ---------------------------------------------------------------------------

function openTitle(): string {
  return document.querySelector("[data-dm-doc-title]")?.textContent ?? "";
}

function pressAlt(key: "ArrowLeft" | "ArrowRight"): KeyboardEvent {
  (document.activeElement as HTMLElement | null)?.blur?.();
  const ev = new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true });
  act(() => {
    document.dispatchEvent(ev);
  });
  return ev;
}

describe("#883: the navigation trail in the shell", () => {
  it("tree-open after a doc then Back returns to the first; Forward returns; Home then Alt+← reopens the doc", async () => {
    const { fetchFn } = buildTrackedFetch();
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();

    await openDocument(DOC_PATH);
    await waitFor(() => expect(openTitle()).toContain("Plan"));
    // A lone document: nothing to go back to, and Alt+← stays the browser's.
    expect(screen.queryByRole("button", { name: "Back to previous document" })).toBeNull();
    expect(pressAlt("ArrowLeft").defaultPrevented).toBe(false);

    // A second TREE open pushes (D6) rather than starting a fresh root.
    await openDocument(DOC_PATH_2);
    await waitFor(() => expect(openTitle()).toContain("Notes"));
    fireEvent.click(await screen.findByRole("button", { name: "Back to previous document" }));
    await waitFor(() => expect(openTitle()).toContain("Plan"));

    // Forward appears after Back and returns.
    fireEvent.click(await screen.findByRole("button", { name: "Forward to next document" }));
    await waitFor(() => expect(openTitle()).toContain("Notes"));
    expect(screen.queryByRole("button", { name: "Forward to next document" })).toBeNull();

    // Alt+← / Alt+→ move the stack when focus is not in an editable.
    expect(pressAlt("ArrowLeft").defaultPrevented).toBe(true);
    await waitFor(() => expect(openTitle()).toContain("Plan"));
    expect(pressAlt("ArrowRight").defaultPrevented).toBe(true);
    await waitFor(() => expect(openTitle()).toContain("Notes"));
    // Nothing ahead now: Alt+→ is left alone.
    expect(pressAlt("ArrowRight").defaultPrevented).toBe(false);

    // Home keeps the trail: Back from Home reopens the last document.
    fireEvent.click(screen.getByRole("button", { name: /^Home/ }));
    await waitFor(() => expect(document.querySelector("[data-dm-doc-bar]")).toBeNull());
    expect(pressAlt("ArrowLeft").defaultPrevented).toBe(true);
    await waitFor(() => expect(openTitle()).toContain("Notes"));
    // …and the trail below it is intact.
    fireEvent.click(await screen.findByRole("button", { name: "Back to previous document" }));
    await waitFor(() => expect(openTitle()).toContain("Plan"));
  });

  it("the trail menu jumps back and Forward then holds what was above it (AC 12)", async () => {
    const { fetchFn } = buildTrackedFetch();
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();

    await openDocument(DOC_PATH);
    await waitFor(() => expect(openTitle()).toContain("Plan"));
    await openDocument(DOC_PATH_2);
    await waitFor(() => expect(openTitle()).toContain("Notes"));

    fireEvent.click(await screen.findByRole("button", { name: "Recent documents trail" }));
    const menu = screen.getByRole("menu");
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual(["plan"]);
    fireEvent.click(items[0]!);
    await waitFor(() => expect(openTitle()).toContain("Plan"));
    fireEvent.click(await screen.findByRole("button", { name: "Forward to next document" }));
    await waitFor(() => expect(openTitle()).toContain("Notes"));
  });
});
