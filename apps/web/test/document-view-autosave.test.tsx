// @vitest-environment jsdom
//
// WEB-018: debounced idle auto-save. Component integration tests over the
// real <App/> — mirrors document-view-save.test.tsx's harness (renderAndSettle
// → pickWorkspace → openDocument → interact → assert) with fake timers added
// to drive the debounce/max-wait scheduler deterministically.
//
// jsdom + fake-timer caveat: @testing-library's waitFor polls via a real
// setInterval/MutationObserver combo that is NOT fake-timer-aware unless a
// global `jest` shim is present (this repo has none — see
// node_modules/@testing-library/dom/dist/helpers.js:jestFakeTimersAreEnabled,
// which gates on `typeof jest !== "undefined"`). So fake timers are scoped
// tightly around the debounce-dependent steps only (matching the working
// precedent in shell-sync-conflict-wiring.test.tsx), with connect/open/pick
// driven under REAL timers so waitFor's polling still works. Timer-driven
// assertions are read synchronously right after `act(vi.advanceTimersByTimeAsync)`
// — the `act()` flush already settles React state and resolved fetch promises,
// so a second real-timer waitFor is unnecessary at that point.
//
// Stage A (editor rebuild, Task 3.1): the textarea-driven "Code surface"
// typing helper retired along with the rich/code surface split — CM6 IS the
// edit surface. Per SPIKE-ER-01, "typing" is simulated by dispatching a
// change directly against the live `EditorView` (exposed via the
// `[data-testid="cm-host"]` element's `__cmView` back-reference — see
// test/cm-test-utils.ts), matching apps/web/test/editor/thesis-roundtrip.test.tsx.
// AC5 (un-flushed rich-editor DOM typing flushed by auto-save) retired
// entirely: CM6 has no separate DOM→model flush step — every keystroke is
// reflected in the buffer synchronously via `EditorView.updateListener`, so
// there is no "un-flushed" state left to test.

import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  docSaveResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView } from "./cm-test-utils";
import { ensureCodeView, getPmEditor, findDocSurface } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";
import { CLOUD_AUTOSAVE_FLOOR_MS } from "../src/ui/autosave-policy";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Polyfill the minimum needed to mount
// (same polyfills as document-view-edit-mode.test.tsx).
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

// ---------------------------------------------------------------------------
// Fixed workspace + document used across all tests (mirrors document-view-save.test.tsx)
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSAUTOSAVE0000000000AA", path: "/Users/maya/autosave-docs" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nSome initial content.";
const DOC_VERSION_V0 = "V0";
const EDITED_CONTENT = "# Plan\n\nEdited content.";

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-12T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/** A recording telemetry stub — captures every emitted event + tags. */
function recordingTelemetry(): {
  telemetry: Telemetry;
  events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }>;
} {
  const events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }> = [];
  return {
    events,
    telemetry: {
      emit(event, tags) {
        events.push({ event, tags: tags as TelemetryTags | undefined });
      },
    },
  };
}

/** Method-aware routes (GET + PUT share the same doc URL). */
function makeMethodRoutes(
  docPath: string,
  getHandler: () => Response | Promise<Response>,
  putHandler: () => Response | Promise<Response>,
  extraHandlers: RequestHandler[] = []
): ReturnType<typeof mswFetch> {
  return mswFetch(
    ...extraHandlers,
    http.get(`*/v1/workspaces/${WS.ws}/docs/${docPath}`, () => getHandler()),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${docPath}`, () => putHandler()),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(docPath)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
}

// ---------------------------------------------------------------------------
// Render / drive helpers (mirrors document-view-save.test.tsx)
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  await import("../src/ui/document-view");
  render(<App store={store} telemetry={telemetry} />);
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
    if (option === undefined) throw new Error(`no workspace option for ${lastSegment}`);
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
    if (leaf === undefined) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/** Wait for the CM6 editor to mount for the currently-open document. */
async function waitForEditor(): Promise<void> {
  await findDocSurface();
}

/** Replace the whole CM6 buffer with `value` (mirrors the old
 *  "type into the Code surface textarea" helper's whole-value-replace
 *  semantics) via a single imperative dispatch (SPIKE-ER-01). */
async function typeIntoEditor(value: string): Promise<void> {
  ensureCodeView(); // #1461 U5.2: the CM6 buffer is live only in Code
  const view = getCmView();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  });
}

/** Advance the fake clock and let pending microtasks (fetch promises) settle. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function expectNoTokenAndNoGitInDom(): void {
  const html = document.documentElement.outerHTML;
  expect(html).not.toContain(TOKEN);
  expect(document.body.textContent ?? "").not.toMatch(
    /\bcommit\b|\bbranch\b|\bmerge\b|\boid\b|\bsha\b/i
  );
}

/** Capture PUT request bodies via a wrapping fetch spy (mirrors document-view-save.test.tsx). */
function capturingFetch(inner: typeof fetch): {
  fetchFn: typeof fetch;
  puts: Array<{ content?: string; baseVersionId?: string }>;
} {
  const puts: Array<{ content?: string; baseVersionId?: string }> = [];
  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const req = input instanceof Request ? input : null;
    const method = ((req?.method ?? (init as RequestInit | undefined)?.method) ?? "GET").toUpperCase();
    if (method === "PUT") {
      const bodyText = req
        ? await req.clone().text()
        : String((init as RequestInit | undefined)?.body ?? "");
      try {
        puts.push(JSON.parse(bodyText) as { content?: string; baseVersionId?: string });
      } catch {
        puts.push({});
      }
    }
    return inner(input, init);
  });
  return { fetchFn, puts };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// AC 1: single coalesced auto-save after idle
// ---------------------------------------------------------------------------

describe("WEB-018: single coalesced auto-save after 1.5s idle", () => {
  it("one edit, no Save click — a single PUT fires after the debounce, base/lastSaved advance, status reads Saved, telemetry carries trigger:auto", async () => {
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse("V1")
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const { telemetry, events } = recordingTelemetry();
    const store = storeWith(fetchFn);

    await renderAndSettle(store, telemetry);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);

    // No PUT yet — still inside the debounce window.
    expect(puts.length).toBe(0);

    // Advance past the 1.5s idle debounce.
    await advance(1500);

    // Exactly one PUT, with the correct body — indistinguishable on the wire
    // from a manual save (same shape, same baseVersionId binding).
    expect(puts.length).toBe(1);
    expect(puts[0]).toMatchObject({ content: EDITED_CONTENT, baseVersionId: DOC_VERSION_V0 });

    // Status chip reads "Saved" (base/lastSaved advanced to the returned version).
    const statuses = screen.getAllByRole("status");
    expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);

    // No Save button click occurred anywhere in this test — this was auto-save only.
    // Telemetry carries trigger:"auto" on the attempt/success events.
    const saveEvents = events.filter((e) => e.event === "web.doc.save");
    expect(saveEvents.length).toBeGreaterThan(0);
    expect(saveEvents.every((e) => e.tags?.["trigger"] === "auto")).toBe(true);
    expect(saveEvents.some((e) => e.tags?.["event"] === "success")).toBe(true);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 2: rapid edits coalesce (debounce reset) — single PUT with final content
// ---------------------------------------------------------------------------

describe("WEB-018: rapid edits coalesce into a single auto-save", () => {
  it("~10 edits each spaced under 1.5s produce exactly one PUT with the final content", async () => {
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse("V1")
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    let lastValue = "";
    for (let i = 0; i < 10; i++) {
      lastValue = `${DOC_CONTENT}\n\nedit ${i}`;
      await typeIntoEditor(lastValue);
      // Each gap is well under the 1.5s debounce — the trailing timer keeps resetting.
      await advance(1000);
    }

    // No PUT fired yet — the debounce (or max-wait, whichever governs) has not
    // elapsed relative to the LAST edit's reset.
    // (10 edits * 1000ms = 10000ms elapsed since the first edit, right at the
    // max-wait boundary — settle past it to force a deterministic single fire.)
    await advance(2000);

    expect(puts.length).toBe(1);
    expect(puts[0]?.content).toBe(lastValue);
    expect(puts[0]?.baseVersionId).toBe(DOC_VERSION_V0);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 3: no-op guard — net-zero edit fires zero PUTs
// ---------------------------------------------------------------------------

describe("WEB-018: no-op guard suppresses a net-zero auto-save", () => {
  it("edit then revert to the original bytes fires no PUT, held version unchanged, no stuck Saving", async () => {
    let putCount = 0;
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        return docSaveResponse("V1");
      }
    );
    const store = storeWith(inner);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    // Change, then revert to the EXACT original bytes before the debounce fires.
    await typeIntoEditor(EDITED_CONTENT);
    await advance(500); // still well inside the 1.5s window
    await typeIntoEditor(DOC_CONTENT);

    await advance(1500);

    // No PUT was ever issued — the flushed content equals lastSaved.
    expect(putCount).toBe(0);

    // Status never got stuck on "Saving…" and never falsely claims "Edited"
    // after the net-zero settles.
    const statuses = screen.getAllByRole("status");
    expect(statuses.every((s) => !s.textContent?.includes("Saving"))).toBe(true);
    expect(statuses.every((s) => !s.textContent?.includes("Edited"))).toBe(true);

    // Held version unchanged: the buffer is genuinely clean (not dirty), so a
    // further Cmd-S (the sole manual save path now that the Save button is
    // gone — WEB-020a) is a no-op and fires no PUT.
    await act(async () => {
      fireEvent.keyDown(document, { key: "s", metaKey: true });
    });
    await advance(0);
    expect(putCount).toBe(0);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 4: auto-save never overlaps an in-flight PUT — routes through the
// save-store's single pending-queue slot instead of firing a second PUT.
// ---------------------------------------------------------------------------

describe("WEB-018: auto-save coalesces into the pending-queue instead of overlapping", () => {
  it("an edit that fires while a PUT is in flight is queued, not double-PUT; the queued save follows with the advanced base", async () => {
    let resolveFirstPut!: (r: Response) => void;
    const firstPutPromise = new Promise<Response>((resolve) => {
      resolveFirstPut = resolve;
    });

    let putCount = 0;
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        if (putCount === 1) return firstPutPromise;
        return docSaveResponse("V2");
      }
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    // First edit — debounce fires, PUT #1 issued and held pending (in flight).
    await typeIntoEditor(EDITED_CONTENT);
    await advance(1500);

    expect(putCount).toBe(1);
    const statuses1 = screen.getAllByRole("status");
    expect(statuses1.some((s) => s.textContent?.includes("Saving"))).toBe(true);

    // A second edit arrives while the first PUT is still in flight.
    const secondEdit = `${DOC_CONTENT}\n\nsecond edit while in flight`;
    await typeIntoEditor(secondEdit);
    await advance(CLOUD_AUTOSAVE_FLOOR_MS);

    // The single-PUT invariant: no second concurrent PUT was issued — the
    // triggerSave fired by the second debounce was coalesced into
    // docSaveStore's single `pending` slot (store-level inflight-dedup).
    expect(putCount).toBe(1);

    // Resolve the first PUT — the queued save should now fire automatically
    // against the advanced base (V1), producing exactly one follow-up PUT.
    await act(async () => {
      resolveFirstPut(docSaveResponse("V1"));
      await vi.advanceTimersByTimeAsync(0);
    });

    await advance(0);

    expect(putCount).toBe(2);
    expect(puts[1]).toMatchObject({ content: secondEdit, baseVersionId: "V1" });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Regression: an edit typed while a save is in flight must not be stranded —
// the save-success effect must not cancel a debounce timer armed by a
// during-flight edit (that timer is the ONLY thing standing between that edit
// and a lost auto-save).
// ---------------------------------------------------------------------------

describe("WEB-018: an edit typed while a save is in flight is not stranded", () => {
  it("saves an undo to the old bytes when a different save is in flight", async () => {
    let resolveFirstPut!: (response: Response) => void;
    const firstPut = new Promise<Response>((resolve) => { resolveFirstPut = resolve; });
    let putCount = 0;
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => ++putCount === 1 ? firstPut : docSaveResponse("V2")
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const store = storeWith(fetchFn);
    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();
    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);
    await advance(1500);
    expect(putCount).toBe(1);
    await typeIntoEditor(DOC_CONTENT);
    await advance(CLOUD_AUTOSAVE_FLOOR_MS);
    expect(putCount).toBe(1);

    await act(async () => {
      resolveFirstPut(docSaveResponse("V1"));
      await vi.advanceTimersByTimeAsync(0);
    });
    await advance(0);
    expect(putCount).toBe(2);
    expect(puts[1]).toMatchObject({ content: DOC_CONTENT, baseVersionId: "V1" });
  });

  it("a later auto-save still persists an edit made during an in-flight PUT", async () => {
    let resolveFirstPut!: (r: Response) => void;
    const firstPutPromise = new Promise<Response>((resolve) => {
      resolveFirstPut = resolve;
    });

    let putCount = 0;
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        if (putCount === 1) return firstPutPromise;
        return docSaveResponse("V2");
      }
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    // Edit A — debounce fires, PUT #1 (edit A) is issued and held in flight.
    await typeIntoEditor(EDITED_CONTENT);
    await advance(1500);
    expect(putCount).toBe(1);

    // Edit B arrives WHILE PUT #1 is still in flight. This arms its own
    // debounce timer via scheduleAutoSave, but that timer has not fired yet.
    const editB = `${DOC_CONTENT}\n\nedit B while PUT1 in flight`;
    await typeIntoEditor(editB);

    // Resolve PUT #1. The save-success effect must NOT cancel edit B's
    // still-pending debounce timer — doing so would strand edit B with no
    // scheduled auto-save.
    await act(async () => {
      resolveFirstPut(docSaveResponse("V1"));
      await vi.advanceTimersByTimeAsync(0);
    });

    // Edit B is still unsaved (its bytes never went out in PUT #1) — the
    // status must not read a clean "Saved".
    let statuses = screen.getAllByRole("status");
    expect(statuses.some((s) => s.textContent === "Saved")).toBe(false);
    expect(statuses.some((s) => s.textContent?.includes("Edited"))).toBe(true);
    expect(putCount).toBe(1); // still just the one PUT so far

    // Edit B's debounce timer must have survived PUT #1's resolution and
    // fires a second PUT carrying edit B's content against the advanced base.
    await advance(CLOUD_AUTOSAVE_FLOOR_MS);

    expect(putCount).toBe(2);
    expect(puts[1]).toMatchObject({ content: editB, baseVersionId: "V1" });

    statuses = screen.getAllByRole("status");
    expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 6: max-wait cap — continuous typing that never leaves a 1.5s gap still
// saves at least once within the cloud floor (a minute).
// ---------------------------------------------------------------------------

describe("WEB-018: max-wait cap saves under continuous typing", () => {
  it("an edit every ~1s for over a minute (never a 1.5s gap) still fires at least one PUT by the cap", async () => {
    let putCount = 0;
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        return docSaveResponse("V1");
      }
    );
    const store = storeWith(inner);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    // Fire an edit every 900ms (< 1.5s debounce) for over a minute of fake
    // time. The trailing debounce alone would never settle — only the max-wait
    // cap can produce a save here.
    const edits = Math.ceil(CLOUD_AUTOSAVE_FLOOR_MS / 900) + 2;
    for (let i = 0; i < edits; i++) {
      await typeIntoEditor(`${DOC_CONTENT}\n\ncontinuous edit ${i}`);
      await advance(900);
    }

    // Past the minute cap.
    expect(putCount).toBeGreaterThanOrEqual(1);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// STORY-008: edit-mode variant — a PM edit flows into the SAME autosave
// pipeline as a CM6 edit. No parallel save path: the PM insertion below
// reaches the daemon exclusively via `handlePmDocChanged` ->
// `adoptCanonicalContent` -> CM6's own `updateListener` -> `handleDocChange`
// -> `scheduleAutoSave` (document-view.tsx) — the exact same debounce/PUT
// code this file's CM6-driven tests above already exercise.
// ---------------------------------------------------------------------------

describe("STORY-008: a PM edit in \"edit\" mode debounce-saves via the existing autosave pipeline", () => {
  const EDIT_HEADING = "# Autosave Edit Fixture";
  const EDIT_PARA_A = "First plain paragraph alpha.";
  const EDIT_PARA_B = "Second plain paragraph beta.";
  const EDIT_FIXTURE = `${EDIT_HEADING}\n\n${EDIT_PARA_A}\n\n${EDIT_PARA_B}\n`;

  /** Absolute PM position of the start of the first text run containing `needle`. */
  function findPmPos(doc: PMNode, needle: string): number {
    let found = -1;
    doc.descendants((node, pos) => {
      if (found !== -1) return false;
      if (node.isText && (node.text ?? "").includes(needle)) {
        found = pos + (node.text as string).indexOf(needle);
        return false;
      }
      return true;
    });
    if (found === -1) throw new Error(`findPmPos: "${needle}" not found in doc`);
    return found;
  }

  it("a PM text insertion produces exactly one PUT whose body is the dirty-block-spliced serialization (untouched blocks byte-verbatim)", async () => {
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: EDIT_FIXTURE, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse("V1")
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Enter "edit" mode and wait for the live PM editor to mount.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "alpha.");

    vi.useFakeTimers();

    // A single insertion into the FIRST plain paragraph — the heading and the
    // second paragraph are never touched, so the dirty-block serializer must
    // emit them byte-verbatim; only the edited paragraph is re-serialized.
    act(() => {
      editor.commands.insertContentAt(pos, "EDITED ");
    });

    // No PUT yet — still inside the debounce window.
    expect(puts.length).toBe(0);

    await advance(1500);

    // Exactly one save pipeline ran — no duplicate PUT from a parallel path.
    expect(puts.length).toBe(1);

    const expectedBody = `${EDIT_HEADING}\n\nFirst plain paragraph EDITED alpha.\n\n${EDIT_PARA_B}\n`;
    expect(puts[0]?.content).toBe(expectedBody);
    expect(puts[0]?.baseVersionId).toBe(DOC_VERSION_V0);

    const statuses = screen.getAllByRole("status");
    expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });

  // Regression: prepending a brand-new top-level block ahead of the existing
  // first block (the heading) must autosave with a normalizing "\n\n"
  // boundary, not glue the new block's bytes directly onto the heading's
  // (the bug reproduced when the source begins immediately with a block, so
  // its recorded leading gap is "").
  it("a PM insertion of a new first block debounce-saves with a \\n\\n boundary against the original content, not glued", async () => {
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: EDIT_FIXTURE, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse("V1")
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const editor = getPmEditor(document);

    vi.useFakeTimers();

    act(() => {
      editor.commands.insertContentAt(0, {
        type: "paragraph",
        content: [{ type: "text", text: "PREPENDED" }],
      });
    });

    expect(puts.length).toBe(0);

    await advance(1500);

    expect(puts.length).toBe(1);
    expect(puts[0]?.content).toBe(`PREPENDED\n\n${EDIT_FIXTURE}`);
    expect(puts[0]?.baseVersionId).toBe(DOC_VERSION_V0);

    const statuses = screen.getAllByRole("status");
    expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Issue #1295: a save the host answers with `reanchoredMarkers` stored bytes
// that differ from the buffer it was sent (a table-row comment's anchor moved
// to the row line the save rewrote). The view re-reads once to adopt them —
// the same once-per-version silent refresh as #1102's `restamped`.
// ---------------------------------------------------------------------------

describe("#1295: a save answered with reanchoredMarkers re-reads the document once", () => {
  const ROW_OLD = "| Boss wall at port | 2.60 mm | | **TBD** |";
  const ROW_NEW = "| Boss wall at port | 2.68 mm | | **TBD** |";
  const TABLE = (row: string) =>
    `| Feature | Value | Owner | Status |\n| --- | --- | --- | --- |\n${row}\n| Boss wall at lid | 2.60 mm | | **TBD** |\n`;
  const SENT = `# Plan\n\n${TABLE(ROW_NEW)}<!-- old anchor -->\n`;
  const STORED = `# Plan\n\n${TABLE(ROW_NEW)}<!-- host moved anchor -->\n`;

  async function runSave(putBody: Record<string, unknown>): Promise<{ getsAfterPut: number }> {
    let putSeen = false;
    let getsAfterPut = 0;
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => {
        if (putSeen) {
          getsAfterPut += 1;
          return docReadResponse({ content: STORED, versionId: "V1" });
        }
        return docReadResponse({ content: `# Plan\n\n${TABLE(ROW_OLD)}`, versionId: DOC_VERSION_V0 });
      },
      () => {
        putSeen = true;
        return new Response(JSON.stringify(putBody), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
    );
    const { fetchFn, puts } = capturingFetch(inner);
    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();
    await typeIntoEditor(SENT);
    await advance(1500);
    expect(puts.length).toBe(1);
    // Let the effect's silentRefresh fetch (if any) settle.
    await advance(100);
    return { getsAfterPut };
  }

  it("fires exactly one refresh GET and adopts the host's stored bytes", async () => {
    const { getsAfterPut } = await runSave({
      versionId: "V1",
      contentHash: "h",
      reanchoredMarkers: [{ markerId: "c1", type: "comment", from: ROW_OLD, to: ROW_NEW }],
    });
    expect(getsAfterPut).toBe(1);
    expect(getCmView().state.doc.toString()).toBe(STORED);
  });

  // F4 (#1295 fix round): a reanchored answer that lands while the buffer is
  // dirty must not be marked adopted and then forgotten — once the buffer is
  // clean again with that save still the latest, the view re-reads once.
  it("an answer that lands while the buffer is dirty is adopted once the buffer is clean again", async () => {
    let putSeen = false;
    let getsAfterPut = 0;
    let releasePut: (() => void) | undefined;
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => {
        if (putSeen) {
          getsAfterPut += 1;
          return docReadResponse({ content: STORED, versionId: "V1" });
        }
        return docReadResponse({ content: `# Plan\n\n${TABLE(ROW_OLD)}`, versionId: DOC_VERSION_V0 });
      },
      () => {
        putSeen = true;
        return new Promise<Response>((resolve) => {
          releasePut = () =>
            resolve(
              new Response(
                JSON.stringify({
                  versionId: "V1",
                  contentHash: "h",
                  reanchoredMarkers: [{ markerId: "c1", type: "comment", from: ROW_OLD, to: ROW_NEW }],
                }),
                { status: 200, headers: { "Content-Type": "application/json" } }
              )
            );
        });
      }
    );
    const { fetchFn, puts } = capturingFetch(inner);
    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();
    await typeIntoEditor(SENT);
    await advance(1500);
    expect(puts.length).toBe(1);
    // Typing while the save is in flight: its answer lands on a dirty buffer.
    await typeIntoEditor(`${SENT}more`);
    await act(async () => {
      releasePut!();
    });
    await advance(50);
    expect(getsAfterPut).toBe(0);
    // The typing is undone before the next autosave: the buffer is the saved
    // one again, and the host's moved anchor is adopted now.
    await typeIntoEditor(SENT);
    await advance(100);
    expect(puts.length).toBe(1);
    expect(getsAfterPut).toBe(1);
    expect(getCmView().state.doc.toString()).toBe(STORED);
  });

  it("a plain save (no reanchoredMarkers, no restamped) does not re-read", async () => {
    const { getsAfterPut } = await runSave({ versionId: "V1", contentHash: "h" });
    expect(getsAfterPut).toBe(0);
    expect(getCmView().state.doc.toString()).toBe(SENT);
  });
});
