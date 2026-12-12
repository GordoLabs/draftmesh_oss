// @vitest-environment jsdom
//
// STORY-017 (Phase 2b interaction-hardening): DocumentView-level cross-
// feature seam coverage for the Suggesting mode's suggest-capture pipeline,
// beyond document-view-suggest-mode.test.tsx's own flush/POST/adopt/failure
// coverage. Real-browser cases (IME, multi-click) are explicitly out of
// scope here — see the sibling e2e task. Harness/helpers are copied from
// document-view-suggest-mode.test.tsx (mocked daemon routes with advancing
// versionIds, telemetry stub, suggest-mode entry, typing via editor
// commands) and document-view-suggestion-decision.test.tsx (Reject flow).

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi as vitest } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { serializeMarker, type Annotation } from "@draftmesh/contracts";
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
  markerAddResponse,
  decisionResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { getDocString, getPmEditor } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Same minimal polyfills as
// document-view-suggest-mode.test.tsx.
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
// FakeWebSocket — copied verbatim from document-view-suggest-mode.test.tsx.
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  readonly protocols: string[];

  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;

  readyState: number = 0; // CONNECTING

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = Array.isArray(protocols) ? protocols : protocols !== undefined ? [protocols] : [];
    FakeWebSocket.instances.push(this);
  }

  send(_data: string): void {}
  close(): void {}

  simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({} as Event);
  }
}

async function flushOpen(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

function lastSocket(): FakeWebSocket {
  const inst = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (!inst) throw new Error("No FakeWebSocket instance found");
  return inst;
}

let originalWebSocket: typeof WebSocket | undefined;

beforeEach(() => {
  FakeWebSocket.instances = [];
  originalWebSocket = (globalThis as Record<string, unknown>)["WebSocket"] as typeof WebSocket | undefined;
  (globalThis as Record<string, unknown>)["WebSocket"] = FakeWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
  cleanup();
  vitest.restoreAllMocks();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
  FakeWebSocket.instances = [];
  if (originalWebSocket === undefined) {
    delete (globalThis as Record<string, unknown>)["WebSocket"];
  } else {
    (globalThis as Record<string, unknown>)["WebSocket"] = originalWebSocket;
  }
});

// ---------------------------------------------------------------------------
// Render / navigation helpers (mirrors document-view-suggest-mode.test.tsx)
// ---------------------------------------------------------------------------

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSSHM${tag.padEnd(19, "0").slice(0, 19).toUpperCase()}`,
    path: `/Users/hardening/${tag}`,
  });
}

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-07-06T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function baseRoutes(ws: ReturnType<typeof wsSummary>, paths: string[]): RequestHandler[] {
  return [
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () => docsPageResponse(paths.map(doc), null)),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  render(<App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} telemetry={telemetry} />);
  await act(async () => {
    await store.connect();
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

async function pickWorkspace(ws: ReturnType<typeof wsSummary>): Promise<void> {
  const lastSegment = ws.path.split("/").filter((s) => s.length > 0).pop() ?? ws.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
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
      (item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName)
    );
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

async function expandCommentsPanel(): Promise<void> {
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    await act(async () => {
      fireEvent.click(toggle);
    });
  }
}

/** Render `<App/>` over `fetchFn`, pick `ws`, open `docPath`, switch to
 *  Suggesting, and wait for the live PM editor to mount. Returns the
 *  FakeWebSocket the App opened. */
async function openSuggestDoc(
  ws: ReturnType<typeof wsSummary>,
  docPath: string,
  fetchFn: typeof fetch,
  telemetry?: Telemetry
): Promise<FakeWebSocket> {
  await renderAndSettle(storeWith(fetchFn), telemetry);
  await pickWorkspace(ws);
  await openDocument(docPath);
  // The first open in a file pays the editor's cold dynamic imports, which
  // takes seconds on a loaded machine; the default 1 s waitFor read that as
  // a failure to render.
  await waitFor(
    () => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    },
    { timeout: 10_000 }
  );

  fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });

  await flushOpen();
  const socket = lastSocket();
  socket.simulateOpen();
  return socket;
}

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

interface MarkersPostCall {
  anchor?: { quote: string; spliceByteOffset: number };
  payload?: { op: string; replacement?: string };
  baseVersionId?: string;
}

// ---------------------------------------------------------------------------
// 1. Undo cannot un-send; never corrupts
// ---------------------------------------------------------------------------

describe("STORY-017: undo after adoption never resurrects or corrupts a sent suggestion", () => {
  it("repeated undo after flush->POST->adopt leaves the CM6 buffer and doc byte-identical, then Reject removes the marker", async () => {
    const content = "# Doc\n\nHello world.\n";
    const wordStart = content.indexOf("world");
    const ws = makeWs("undo1");
    const docPath = "doc.md";

    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-undo-1",
      author: "you",
      status: "open",
      replies: [],
      anchor: "Hello ",
      spliceByteOffset: wordStart,
      payload: { op: "insert", replacement: "TYPED " },
    };
    const ser = serializeMarker(createdMarker);
    if (!ser.ok) throw new Error(`test fixture: failed to serialize marker: ${ser.error}`);
    const ADOPTED_CONTENT = content.slice(0, wordStart) + ser.marker + content.slice(wordStart);

    // Mutable "current daemon state" — every GET reflects it; POST/PATCH
    // mutate it. Simpler than counting GET calls, and naturally supports the
    // Reject step's own subsequent GETs without extra branching.
    let currentContent = content;
    let currentMarkers: Annotation[] = [];
    let currentVersion = "V0";
    const postCalls: MarkersPostCall[] = [];
    const patchCalls: unknown[] = [];

    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        currentContent = ADOPTED_CONTENT;
        currentMarkers = [createdMarker];
        currentVersion = "V1";
        return markerAddResponse(createdMarker, currentVersion);
      }
      if (method === "PATCH" && url.pathname.includes("/markers/")) {
        const body = JSON.parse(init?.body as string) as unknown;
        patchCalls.push(body);
        currentContent = content;
        currentMarkers = [];
        currentVersion = "V2";
        return decisionResponse(currentVersion, currentContent);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        return docReadResponse({ content: currentContent, markers: currentMarkers, versionId: currentVersion });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });

    await waitFor(() => {
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-suggest-ins")).not.toBeNull();
    });
    expect(document.querySelector(".ProseMirror .dm-suggest-ins")?.textContent).toBe("TYPED ");

    // Snapshot the document right after adoption (#1461 U5.2: as the PM
    // editor stands for it, `getDocString()`).
    const cmAfterAdopt = getDocString();
    expect(cmAfterAdopt).toBe(ADOPTED_CONTENT);

    // Confirm there really IS something to undo before driving the loop —
    // otherwise "doc unchanged after undo" would be vacuously true (undo
    // never actually attempting anything). The typed insertion + its
    // suggestIns stamp form ONE history event (pm-suggest-capture.test.ts's
    // own "undo/redo" test), so this must be true here.
    expect(editor.can().undo()).toBe(true);

    // Drive MANY more undos than there is real history depth for. Verified
    // empirically (not assumed): the FIRST call really does apply — Tiptap's
    // `undo` command dispatches a transaction and `editor.state` advances to
    // a NEW state object — but the resulting doc is byte-identical to before
    // it. That isn't the backstop silently vetoing it (this is a HISTORY
    // command, not a fresh user gesture the backstop would even see
    // differently) — it's ProseMirror's own history rebasing the stale
    // pre-adoption undo item through the intervening pre-adopt reprojection
    // transaction (a single whole-doc `replaceWith`, `addToHistory: false`):
    // mapping the old insertion's positions through that StepMap collapses
    // them to an empty range, so the "undo" step nets to nothing. Either way
    // — rebase-neutralized or backstop-blocked — the content-level invariant
    // below is what actually matters, and it held. `can().undo()` reports
    // false after this single attempt (the one history event is consumed),
    // so only the first of these 10 calls does anything at all; the rest are
    // confirmed no-ops via `editor.can().undo()`.
    for (let i = 0; i < 10; i++) {
      editor.commands.undo();
    }
    expect(editor.can().undo()).toBe(false);

    // (a)/(c): the document is untouched by any of those undos — a
    // corrupting undo that slipped past would surface here, since the
    // document is what the PM doc serializes to (`getDocString()`).
    expect(getDocString()).toBe(cmAfterAdopt);
    // (b): no suggestIns/suggestDel pending marks resurrected.
    expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    expect(document.querySelector(".ProseMirror del.dm-suggest-pending")).toBeNull();
    // The adopted decoration itself is undisturbed too.
    expect(document.querySelector(".ProseMirror .dm-suggest-ins")?.textContent).toBe("TYPED ");

    // Reject the (still-live) suggestion via its card — mirrors
    // document-view-suggestion-decision.test.tsx's Reject flow. handleReject
    // flushes pending suggestions first (a no-op here — nothing pending).
    await expandCommentsPanel();
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-undo-1']")).not.toBeNull();
    });
    const chip = document.querySelector("[data-dm-marker-id='s-undo-1']")! as HTMLElement;
    // #762: Reject is a button on the card (it left the "⋯" menu). #1171:
    // it arms the reason step; nothing is sent until its confirm, and a
    // blank reason sends no `reason` key at all.
    const rejectBtn = within(chip).getByRole("button", { name: "Reject suggestion" });
    await act(async () => {
      fireEvent.click(rejectBtn);
    });
    expect(patchCalls).toHaveLength(0);
    await act(async () => {
      fireEvent.click(chip.querySelector("[data-dm-reject-confirm]") as HTMLElement);
    });

    await waitFor(() => {
      expect(patchCalls.length).toBeGreaterThanOrEqual(1);
    });
    expect(patchCalls[0]).toEqual({ baseVersionId: "V1", action: "reject" });
    expect(Object.prototype.hasOwnProperty.call(patchCalls[0], "reason")).toBe(false);
    await waitFor(() => {
      expect(document.querySelector("[data-dm-marker-id='s-undo-1']")).toBeNull();
    });
    await waitFor(() => {
      expect(getDocString()).toBe(content);
    });
  });
});

// ---------------------------------------------------------------------------
// 2. Rapid mode cycling with pending marks
// ---------------------------------------------------------------------------

describe("STORY-017: rapid mode cycling around a pending suggestion never corrupts the buffer", () => {
  it("suggest->view->suggest->edit->suggest cycles cleanly; CM6 bytes only ever change via adoption; POSTed payloads dedupe", async () => {
    const content = "# Doc\n\nHello world.\n";
    const wordStart = content.indexOf("world");
    const ws = makeWs("cycle1");
    const docPath = "doc.md";

    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-cycle-1",
      author: "you",
      status: "open",
      replies: [],
      anchor: "Hello ",
      spliceByteOffset: wordStart,
      payload: { op: "insert", replacement: "TYPED " },
    };
    const ser = serializeMarker(createdMarker);
    if (!ser.ok) throw new Error(`test fixture: failed to serialize marker: ${ser.error}`);
    const ADOPTED_CONTENT = content.slice(0, wordStart) + ser.marker + content.slice(wordStart);

    let currentContent = content;
    let currentMarkers: Annotation[] = [];
    let currentVersion = "V0";
    const postCalls: MarkersPostCall[] = [];

    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        currentContent = ADOPTED_CONTENT;
        currentMarkers = [createdMarker];
        currentVersion = `V${postCalls.length}`;
        return markerAddResponse(createdMarker, currentVersion);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        return docReadResponse({ content: currentContent, markers: currentMarkers, versionId: currentVersion });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });

    // Rapidly cycle modes: leaving suggest always flushes any live pending
    // region first (switchMode's own synchronous, imperative flush — see
    // switchMode's own `if (mode === "suggest") pmRef.current?.
    // flushPendingSuggestions()` — independent of cursor-leave).
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => {
      expect(document.querySelector('[data-dm-mode-indicator]')?.getAttribute("data-dm-mode-indicator")).toBe(
        "view"
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
    await waitFor(() => {
      expect(document.querySelector('[data-dm-mode-indicator]')?.getAttribute("data-dm-mode-indicator")).toBe(
        "suggest"
      );
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector('[data-dm-mode-indicator]')?.getAttribute("data-dm-mode-indicator")).toBe(
        "edit"
      );
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
    await waitFor(() => {
      expect(document.querySelector('[data-dm-mode-indicator]')?.getAttribute("data-dm-mode-indicator")).toBe(
        "suggest"
      );
    });
    // Give the mode-cycle's own deferred `Editor.destroy()` timers (STORY-012
    // finding — @tiptap/react defers `Editor.destroy()` by a 1ms `setTimeout`
    // on unmount) time to settle before inspecting `postCalls` below.
    await new Promise((r) => setTimeout(r, 30));

    // No crash: the app is still alive and responsive.
    expect(document.querySelector(".ProseMirror")).not.toBeNull();

    await waitFor(() => {
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
    });
    // RELATED FINDING (same family as the "Navigation away mid-POST" test's
    // pre-fix bug; this one was already benign and stays benign after the
    // fix): leaving suggest mode here logs
    // "[pm-suggest-payload] snapshotRegionPayload: region.blockIndex out of
    // range in parse — unreachable" console.error — now observed TWICE per
    // run (previously once), since the fix added a SECOND synchronous
    // unmount-time flush attempt (pm-editor.tsx) on top of the plugin's own
    // deferred destroy-cause one; both are redundant duplicates of the ONE
    // real submission, which lands via switchMode's own pre-existing
    // synchronous imperative flush (`pmRef.current?.flushPendingSuggestions()`)
    // — that one runs FIRST, while `pmSourceRef.current` still holds the
    // pre-switch content, so its snapshot succeeds. Both later duplicates
    // (the new unmount-time one and the pre-existing deferred one) fire
    // AFTER switchMode has already nulled `pmSourceRef.current` (leaving
    // suggest mode), so `getParse()` re-parses the EMPTY string, whose
    // near-empty block list can't contain the region's `blockIndex`,
    // `snapshotRegionPayload` returns null (logged, not thrown), and each
    // redundant duplicate is silently dropped. Confirmed benign here:
    // exactly ONE POST call ever lands, with the correct, undamaged payload —
    // noisier than before, still not a lost edit. Asserting the exact count
    // (not just >=1) pins that no duplicate submission slips through.
    expect(postCalls.length).toBe(1);
    for (const call of postCalls) {
      expect(call).toMatchObject({
        anchor: { quote: "Hello ", spliceByteOffset: wordStart },
        payload: { op: "insert", replacement: "TYPED " },
      });
    }

    // The CM6 buffer only ever reads as one of the two legitimate daemon
    // states this test's own mock can produce — original or adopted — never
    // a garbled hybrid.
    const finalCm = getDocString();
    expect([content, ADOPTED_CONTENT]).toContain(finalCm);
  });
});

// ---------------------------------------------------------------------------
// 3. Navigation away mid-POST
// ---------------------------------------------------------------------------

describe("STORY-017: switching documents while a suggest-flush POST is in flight doesn't bleed state", () => {
  it("resolving a held POST after navigating away targets the ORIGINAL doc's path and leaves the new doc clean", async () => {
    const contentA = "# Doc A\n\nHello world.\n";
    const wordStartA = contentA.indexOf("world");
    const contentB = "# Doc B\n\nSecond document.\n";
    const ws = makeWs("nav1");
    const docPathA = "docA.md";
    const docPathB = "docB.md";

    let resolvePost!: (r: Response) => void;
    const heldPost = new Promise<Response>((res) => {
      resolvePost = res;
    });
    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-nav-1",
      author: "you",
      status: "open",
      replies: [],
      anchor: "Hello ",
      spliceByteOffset: wordStartA,
      payload: { op: "insert", replacement: "TYPED " },
    };

    let postCallCount = 0;
    let capturedPostUrl: string | null = null;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        postCallCount++;
        capturedPostUrl = url.pathname;
        return heldPost;
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPathA}`) {
        return docReadResponse({ content: contentA, versionId: "V0" });
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPathB}`) {
        return docReadResponse({ content: contentB, versionId: "V0" });
      }
      return mswFetch(...baseRoutes(ws, [docPathA, docPathB]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPathA, fetchFn);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });

    await waitFor(() => {
      expect(postCallCount).toBeGreaterThanOrEqual(1);
    });

    // FIXED (was a confirmed uncaught-exception bug — see git history for
    // this comment's prior form, which pinned the regression before the
    // fix): navigating away to a different document while this flush POST
    // is still unresolved used to reliably throw an UNCAUGHT exception a
    // tick later, from document-view.tsx's `getSuggestFlushController().
    // getParse` guard — "no live or cached PM schema". Root cause was a
    // race between @tiptap/react's deferred `Editor.destroy()` (a 1ms
    // `setTimeout` — STORY-012 finding) and docB's doc-open effect
    // synchronously resetting doc-session refs first. Fixed by three
    // coordinated changes (see their own doc comments in source):
    //   1. pm-editor.tsx now flushes pending regions SYNCHRONOUSLY on REACT
    //      unmount (well before tiptap's deferred destroy), via the same
    //      `requestFullFlush` path `flushPendingSuggestions()` uses — so the
    //      real snapshot+POST happens while docA's session refs are still
    //      valid, and the LATER deferred destroy-cause flush degrades to a
    //      harmless duplicate.
    //   2. document-view.tsx captures `suggestController` ONCE per render
    //      and routes it through refs, so a trailing flush from an
    //      unmounted PmEditor instance can only ever reach ITS OWN doc
    //      session's controller — never a freshly built one for whatever
    //      document has since loaded.
    //   3. `pmSchemaCacheRef` is no longer reset on a doc switch (a schema
    //      is projection-wide, not per-document), so even a stale/duplicate
    //      flush attempt's `getParse()` always finds a valid schema to parse
    //      with instead of throwing.
    // A scoped `process.on("uncaughtException", ...)` listener still spans
    // the exact window that used to throw, to keep this test failing loudly
    // (rather than silently) if this regresses.
    const uncaughtErrors: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaughtErrors.push(err);
    };
    process.on("uncaughtException", onUncaught);
    try {
      // Navigate away to a different document WHILE the flush POST is held.
      await act(async () => {
        await openDocument(docPathB);
      });
      await waitFor(() => {
        expect(document.body.textContent ?? "").toContain("Second document");
      });

      // Resolve the held POST only now.
      await act(async () => {
        resolvePost(markerAddResponse(createdMarker, "V1"));
        await new Promise<void>((r) => setTimeout(r, 20));
      });

      // Give the deferred `Editor.destroy()` time to fire so its
      // (now-harmless-duplicate) "destroy"-cause flush attempt has already
      // run before this test inspects `uncaughtErrors` below.
      await new Promise<void>((r) => setTimeout(r, 20));
    } finally {
      process.off("uncaughtException", onUncaught);
    }

    // The fix: no uncaught exception across the whole window above.
    expect(uncaughtErrors).toEqual([]);

    // No state bleed into the new doc — no pending marks, no stuck "paused"
    // banner, docB's own content is what's showing.
    expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    expect(document.querySelector(".ProseMirror .dm-suggest-ins")).toBeNull();
    expect(screen.queryByText(/Editing is paused while your last change is applied/)).toBeNull();
    expect(document.body.textContent ?? "").toContain("Second document");

    // The (single) flush POST that fired targeted the ORIGINAL doc's path —
    // the later duplicate destroy-cause attempt never reaches the network
    // (its snapshot/submit degrades harmlessly upstream — see the source
    // comments referenced above).
    expect(postCallCount).toBe(1);
    expect(capturedPostUrl).toBe(`/v1/workspaces/${ws.ws}/docs/${docPathA}/markers`);
  });
});

// ---------------------------------------------------------------------------
// 4. Blur triggers full flush
// ---------------------------------------------------------------------------

describe("STORY-017: blurring the PM surface flushes every pending suggestion", () => {
  it("dispatching blur on the PM contenteditable fires the flush POST", async () => {
    const content = "# Doc\n\nHello world.\n";
    const ws = makeWs("blur1");
    const docPath = "doc.md";
    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-blur-1",
      author: "you",
      status: "open",
      replies: [],
      payload: { op: "insert", replacement: "TYPED " },
      spliceByteOffset: 0,
    };

    let postCallCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        postCallCount++;
        return markerAddResponse(createdMarker, `V${postCallCount}`);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        return docReadResponse({ content, versionId: "V0" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });

    await act(async () => {
      fireEvent.blur(editor.view.dom);
    });

    await waitFor(() => {
      expect(postCallCount).toBeGreaterThanOrEqual(1);
    });
  });
});
