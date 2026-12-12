// @vitest-environment jsdom
//
// STORY-015: deep integration coverage for Suggesting mode's suggest-capture
// pipeline at the DocumentView level, beyond the mode-matrix coverage already
// in document-view-mode.test.tsx (Phase 2b sections 9-11). Covers the full
// flush -> POST -> adopt -> decor round trip, editor locking while a flush
// POST is in flight, failed-POST retry, mode-switch flush ordering with CM6
// buffer immutability, the PmSerializeError defensive contract in suggest
// mode, and the pre-adopt full-flush loss guard on an external change.
//
// Harness notes (found while writing this file — see pm-selection-popup
// .test.tsx's identical header note):
//   - `editor.commands.insertContentAt(...)` alone is enough to trigger an
//     immediate flush of the region it just created in THIS harness — real
//     typing keeps the caret trailing the inserted text, but this
//     imperative stand-in (SPIKE-ER-01 convention) doesn't reliably do the
//     same, so the flush-trigger plugin's cursor-leave check can fire on the
//     very same transaction. Tests below don't fight this — they assert the
//     INVARIANTS that hold regardless (ordering, buffer immutability,
//     eventual POST) rather than pinning an exact call count where a
//     still-live pending region can legitimately be re-snapshotted more than
//     once by a full re-projection (see pm-suggest-flush.ts's own module doc
//     comment: worst case is a duplicate submission, never silent loss).
//   - use-marker-op-adopt's `editingLocked` never clears unless a
//     subsequent GET's versionId actually advances past what the read-store
//     held when the adopt started — every GET route below advances
//     versionId on each call after a successful marker POST.

import { vi } from "vitest";

// Defensive-contract coverage (bottom of this file): mock pm-serialize's
// serializeDocument to throw a PmSerializeError whenever the current PM doc
// contains a magic trigger string — mirrors document-view-edit-mode.test.tsx's
// identical top-of-file mock exactly (hoisted per vitest's vi.mock contract).
vi.mock("../src/editor/pm/pm-serialize", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/editor/pm/pm-serialize")>();
  const { PmSerializeError } = await import("../src/editor/pm/pm-block-serialize");
  return {
    ...original,
    serializeDocument: (
      parse: Parameters<typeof original.serializeDocument>[0],
      currentDoc: Parameters<typeof original.serializeDocument>[1]
    ) => {
      const text = currentDoc.textBetween(0, currentDoc.content.size, "\n");
      if (text.includes("TRIGGERSERIALIZEFAILURE")) {
        throw new PmSerializeError("node", "triggerNode", "simulated serialize failure for test");
      }
      return original.serializeDocument(parse, currentDoc);
    },
  };
});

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
import { serializeMarker, type Annotation, type DaemonEvent } from "@draftmesh/contracts";
import { App } from "../src/App";
import { canAutoResumeSuggestDrain, suggestAdoptWaitTimeout } from "../src/ui/document-view";
import type { MarkerOpState } from "../src/workspaces/marker-op-store";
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
  markerAddResponse,
  markerPatchResponse,
  staleResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { buildTypeOverTr } from "../src/editor/pm/pm-suggest-capture";
import { PROSE_MARKER_SUGGEST_REASON } from "../src/editor/pm/pm-suggest-payload";
import { TABLE_AMBIGUOUS_ROW_REASON } from "../src/editor/pm/pm-table-cell-text";
import { TextSelection } from "@tiptap/pm/state";
import { getDocString, getPmEditor } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";
import { editRecoveryKey, readEditRecovery } from "../src/workspaces/edit-recovery";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Same minimal polyfills as
// document-view-mode.test.tsx / document-view-edit-mode.test.tsx.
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
// FakeWebSocket — copied verbatim from document-view-edit-mode-adopt.test.tsx
// (this file doesn't share a module with it) — used only by the pre-adopt
// external-change scenario, to push a real `workspace.file.changed` frame.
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
    if (/document-event-subscription-store/.test(new Error().stack ?? "")) documentSockets.add(this);
  }

  send(_data: string): void {}
  close(): void {}

  simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({} as Event);
  }

  pushFrame(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

async function flushOpen(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/**
 * Sockets opened by the open document's live store. It also rides `/v1/events`,
 * so the URL no longer tells the two apart; the constructing module does.
 */
const documentSockets = new WeakSet<object>();

/**
 * The latest WORKSPACE events socket (`/v1/events`), which carries
 * `workspace.file.changed`. The shell also opens a second `/v1/events` socket
 * for the open document's live store, so "the last socket constructed" is no
 * longer the workspace socket once a document is open. That socket is left
 * unopened here: these tests drive the workspace stream.
 */
function lastSocket(): FakeWebSocket {
  const events = FakeWebSocket.instances.filter(
    (s) => s.url.includes("/v1/events") && !documentSockets.has(s)
  );
  const inst = events[events.length - 1];
  if (!inst) throw new Error("No /v1/events FakeWebSocket instance found");
  return inst;
}

async function pushFileChanged(socket: FakeWebSocket, ws: string, path: string): Promise<void> {
  const event: DaemonEvent = { type: "workspace.file.changed", ws, path };
  await act(async () => {
    socket.pushFrame(JSON.stringify(event));
    await new Promise<void>((r) => setTimeout(r, 20));
  });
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
// Render / navigation helpers (mirrors document-view-mode.test.tsx /
// pm-selection-popup.test.tsx)
// ---------------------------------------------------------------------------

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSSGM${tag.padEnd(19, "0").slice(0, 19).toUpperCase()}`,
    path: `/Users/suggestmode/${tag}`,
  });
}

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-07-06T10:00:00.000Z" };
}

type RouteMap = RequestHandler[];

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function baseRoutes(ws: ReturnType<typeof wsSummary>, paths: string[]): RouteMap {
  return [
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () => docsPageResponse(paths.map(doc), null)),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

// Set by `renderAndSettle` on every render — lets the unmount-handoff test
// below tear down the CURRENT `<App/>` instance without needing every other
// call site (which never cares about unmounting) to change its signature.
let lastRenderResult: ReturnType<typeof render> | null = null;

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  lastRenderResult = render(
    <App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} telemetry={telemetry} />
  );
  await act(async () => {
    await store.connect();
  });
}

/** A recording telemetry stub — captures every emitted event + tags (mirrors
 *  document-view-edit-mode.test.tsx's helper of the same name). */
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

/** Render `<App/>` over `fetchFn`, pick `ws`, open `docPath`, switch to
 *  Suggesting, and wait for the live PM editor to mount. Returns the
 *  FakeWebSocket the App opened (for tests that push `workspace.file.changed`
 *  frames). */
async function openSuggestDoc(
  ws: ReturnType<typeof wsSummary>,
  docPath: string,
  fetchFn: typeof fetch,
  telemetry?: Telemetry
): Promise<FakeWebSocket> {
  await renderAndSettle(storeWith(fetchFn), telemetry);
  await pickWorkspace(ws);
  await openDocument(docPath);
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });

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
// 1. Cursor-leave flush -> POST -> adopt -> decor continuity
// ---------------------------------------------------------------------------

describe("STORY-015: pending suggestion flush -> POST -> adopt -> decor renders", () => {
  it("typing a pending insertion flushes, adopts the daemon's canonical bytes, and the pending mark is replaced by suggestion decor", async () => {
    const content = "# Doc\n\nHello world.\n";
    const wordStart = content.indexOf("world");
    const ws = makeWs("adopt1");
    const docPath = "doc.md";

    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-adopt-1",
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

    const postCalls: MarkersPostCall[] = [];
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        return markerAddResponse(createdMarker, `V${postCalls.length}`);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content, markers: [], versionId: "V0" })
          : docReadResponse({ content: ADOPTED_CONTENT, markers: [createdMarker], versionId: "V1" });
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
    // Explicitly move the cursor OFF the pending region to reliably trigger
    // the flush-trigger plugin's cursor-leave check (this harness's
    // `insertContentAt` doesn't consistently leave the selection touching
    // the region the way real typing would — see this file's header note).
    act(() => {
      editor.commands.setTextSelection(1);
    });

    await waitFor(() => {
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
    });
    expect(postCalls[0]).toMatchObject({
      type: "suggestion",
      anchor: { quote: "Hello ", spliceByteOffset: wordStart },
      payload: { op: "insert", replacement: "TYPED " },
    });

    // Adoption: the pending mark is gone, replaced by the real suggestion
    // decor (an `<ins>` widget carrying the replacement, right after the
    // marker's anchor).
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-suggest-ins")).not.toBeNull();
    });
    expect(document.querySelector(".ProseMirror .dm-suggest-ins")?.textContent).toBe("TYPED ");
  });
});

// ---------------------------------------------------------------------------
// 2. Editor lock during POST
// ---------------------------------------------------------------------------

describe("STORY-015: PM editor locks while a suggest-flush POST is in flight", () => {
  it("the ProseMirror surface is non-editable and the paused status renders while the flush POST is held, then clears on resolve", async () => {
    const content = "# Doc\n\nHello world.\n";
    const ws = makeWs("lock1");
    const docPath = "doc.md";

    let resolvePost!: (r: Response) => void;
    const heldPost = new Promise<Response>((res) => {
      resolvePost = res;
    });
    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-lock-1",
      author: "you",
      status: "open",
      replies: [],
      payload: { op: "insert", replacement: "TYPED " },
      spliceByteOffset: 0,
    };

    let postCallIndex = 0;
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        postCallIndex++;
        if (postCallIndex === 1) return heldPost;
        return markerAddResponse(createdMarker, `V${postCallIndex}`);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content, versionId: "V0" })
          : docReadResponse({ content, versionId: `V${docGetCount - 1}` });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    // Explicitly move the cursor OFF the just-created pending region — the
    // flush-trigger plugin fires "cursor-leave" the moment a transaction
    // (this selection move) leaves the current selection outside every
    // pending region's bounds.
    act(() => {
      editor.commands.setTextSelection(1);
    });

    // While the flush POST is held: PM is non-editable and the paused status renders.
    await waitFor(() => {
      const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
      expect(pmRoot.getAttribute("contenteditable")).toBe("false");
    });
    expect(screen.getByText(/Editing is paused while your last change is applied/)).toBeTruthy();

    await act(async () => {
      resolvePost(markerAddResponse(createdMarker, "V1"));
      await new Promise<void>((r) => setTimeout(r, 20));
    });

    await waitFor(() => {
      const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
      expect(pmRoot.getAttribute("contenteditable")).toBe("true");
    });
    expect(screen.queryByText(/Editing is paused while your last change is applied/)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. Failed POST retains marks + banner + retry
// ---------------------------------------------------------------------------

describe("STORY-015: a failed suggest-flush POST retains the pending marks and a subsequent flush retries", () => {
  it("a 500 leaves the pending mark + renders the failure banner; a later imperative flush POSTs again", async () => {
    const content = "# Doc\n\nHello world.\n";
    const ws = makeWs("fail1");
    const docPath = "doc.md";
    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-fail-1",
      author: "you",
      status: "open",
      replies: [],
      payload: { op: "insert", replacement: "TYPED " },
      spliceByteOffset: 0,
    };

    let postCallIndex = 0;
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        postCallIndex++;
        if (postCallIndex === 1) {
          return new Response(
            JSON.stringify({ code: "server_error", action: "retry", message: "Something broke.", retryable: true }),
            { status: 500, headers: { "Content-Type": "application/json" } }
          );
        }
        return markerAddResponse(createdMarker, `V${postCallIndex}`);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content, versionId: "V0" })
          : docReadResponse({ content, versionId: `V${docGetCount - 1}` });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    // Explicitly move the cursor OFF the pending region to reliably trigger
    // cursor-leave (see this file's header note).
    act(() => {
      editor.commands.setTextSelection(1);
    });

    await waitFor(() => {
      expect(postCallIndex).toBeGreaterThanOrEqual(1);
    });
    await waitFor(() => {
      expect(document.querySelectorAll("[role='alert']").length).toBeGreaterThan(0);
    });

    // The pending mark is still live — nothing was adopted, nothing lost.
    expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();

    const callsBeforeRetry = postCallIndex;
    // Re-trigger the flush-trigger plugin: move the selection INTO the
    // pending region, then back OUT of it — a plain selection move is a
    // transaction the plugin's own view.update hook observes, and
    // clearScheduledFlushes() (called by document-view.tsx's submit wrapper
    // on failure) already unscheduled this region, so it's eligible to fire
    // again on the next such transaction.
    act(() => {
      editor.commands.setTextSelection(insertAt + 1);
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });

    await waitFor(() => {
      expect(postCallIndex).toBeGreaterThan(callsBeforeRetry);
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Mode-switch flush ordering + CM6 buffer immutability
// ---------------------------------------------------------------------------

describe("STORY-015: leaving suggest mode flushes pending regions without ever touching the CM6 buffer directly", () => {
  it("the CM6 buffer's bytes are unchanged by the pending text at every step up to and including the flush POST", async () => {
    const content = "# Doc\n\nHello world.\n";
    const ws = makeWs("switchflush1");
    const docPath = "doc.md";
    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-switch-1",
      author: "you",
      status: "open",
      replies: [],
      payload: { op: "insert", replacement: "TYPED " },
      spliceByteOffset: 0,
    };

    let docGetCount = 0;
    const mockFetch = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        return markerAddResponse(createdMarker, "V1");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content, versionId: "V0" })
          : docReadResponse({ content, markers: [createdMarker], versionId: "V1" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    });
    const fetchFn = mockFetch as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn);
    expect(getDocString()).toBe(content);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });
    // The pending text is a PM-only decoration — the hidden CM6 buffer is
    // completely untouched by suggest-capture typing.
    expect(getDocString()).toBe(content);

    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => {
      expect(document.querySelector('[data-dm-mode-indicator]')?.getAttribute("data-dm-mode-indicator")).toBe(
        "view"
      );
    });
    // Still unchanged immediately after the mode flip — switchMode's flush
    // is a snapshot-and-POST, never a local splice into CM6.
    expect(getDocString()).toBe(content);

    await waitFor(() => {
      expect(
        mockFetch.mock.calls.some(([, init]) => {
          const method = ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase();
          return method === "POST";
        })
      ).toBe(true);
    });
    // The flush POST fired, but CM6 STILL only changes on an actual adopt —
    // this test's GET route never advances the read-store's content, so the
    // buffer stays byte-identical to the ORIGINAL throughout.
    expect(getDocString()).toBe(content);
  });
});

// ---------------------------------------------------------------------------
// 5. Serialize-failure containment in suggest mode
// ---------------------------------------------------------------------------

describe("STORY-015: a PM serialize failure in suggest mode surfaces the banner and blocks mode switches", () => {
  it("a doc containing the trigger string fails to serialize once leaving Suggest asks, showing the banner and disabling every mode button", async () => {
    // The trigger text must already be REAL, committed content — a pending
    // suggestIns insertion gets STRIPPED before serialization (Phase 2b's
    // buffer-cleanliness invariant), so typing the trigger string itself
    // would never reach serializeDocument. Any doc-changing capture
    // transaction (even one unrelated to the trigger text) re-runs
    // onUpdate's serialize, which fails because the trigger text is already
    // sitting in the doc's real, committed bytes. Deliberately no underscores
    // in this file's magic string (unlike document-view-edit-mode.test.tsx's
    // "TRIGGER_SERIALIZE_FAILURE") — baked into the INITIAL source here
    // (rather than typed live), an underscore-heavy run trips md-to-pm.ts's
    // parse-time round-trip check and degrades the whole paragraph to a
    // non-editable opaqueBlock island before any test code ever runs.
    const content = "# Doc\n\nHello TRIGGERSERIALIZEFAILURE world.\n\nOther text.\n";
    const ws = makeWs("serialfail1");
    const docPath = "doc.md";

    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => docReadResponse({ content, versionId: "V0" })),
      ...baseRoutes(ws, [docPath])
    );

    await openSuggestDoc(ws, docPath, fetchFn);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "Other text.");
    act(() => {
      editor.commands.insertContentAt(insertAt, "X");
    });
    // #1461 U5.3: a capture transaction serializes nothing any more; leaving
    // Suggest is what asks, and the failure refuses that first attempt.
    expect(document.querySelector("[data-dm-pm-serialize-failed]")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Read" }));
    });

    await waitFor(() => {
      expect(document.querySelector("[data-dm-pm-serialize-failed]")).not.toBeNull();
    });
    expect(screen.getByRole("alert")).toBe(document.querySelector("[data-dm-pm-serialize-failed]"));

    const viewingButton = screen.getByRole("button", { name: "Read" });
    const suggestingButton = screen.getByRole("button", { name: "Suggest" });
    for (const button of [viewingButton, suggestingButton]) {
      expect(button.hasAttribute("disabled")).toBe(true);
      expect(button.getAttribute("title")).toMatch(/Can't switch views/);
    }
    // Epic #406: the source view is an overflow row now, and the same failure
    // reaches it there — it is a mode switch under another name.
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const sourceRow = screen.getByRole("menuitem", { name: "View markdown source" });
    expect(sourceRow.hasAttribute("disabled")).toBe(true);
    expect(sourceRow.getAttribute("title")).toMatch(/Can't switch views/);
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));

    // No silent mode flip: still Suggesting, PM still mounted.
    expect(document.querySelector('[data-dm-mode-indicator]')?.getAttribute("data-dm-mode-indicator")).toBe(
      "suggest"
    );
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 6. Pre-adopt full flush on external change
// ---------------------------------------------------------------------------

describe("STORY-015: an external content change triggers the pre-adopt full flush without dropping pending marks", () => {
  it("a workspace.file.changed refresh flushes the pending region (a markers POST fires) and never emits web.suggest.pending_dropped", async () => {
    const ORIGINAL = "# Doc\n\nHello world.\n";
    const EXTERNAL = "# Doc\n\nHello world.\n\nA new external paragraph.\n";
    const ws = makeWs("preadopt1");
    const docPath = "doc.md";
    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-pre-1",
      author: "you",
      status: "open",
      replies: [],
      payload: { op: "insert", replacement: "TYPED " },
      spliceByteOffset: 0,
    };
    const { telemetry, events } = recordingTelemetry();

    let docGetCount = 0;
    const postCalls: MarkersPostCall[] = [];
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        postCalls.push(JSON.parse(init?.body as string) as MarkersPostCall);
        return markerAddResponse(createdMarker, `V${postCalls.length}`);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content: ORIGINAL, versionId: "V0" })
          : docReadResponse({ content: EXTERNAL, versionId: "V1" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    const socket = await openSuggestDoc(ws, docPath, fetchFn, telemetry);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });

    await pushFileChanged(socket, ws.ws, docPath);

    await waitFor(() => {
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
    });
    expect(events).not.toContainEqual(expect.objectContaining({ event: "web.suggest.pending_dropped" }));
  });
});

// ---------------------------------------------------------------------------
// 7. Pre-adopt dedupe regression (Phase 2b): exactly ONE markers POST across
// the full type -> cursor-leave -> flush -> adopt cycle
// ---------------------------------------------------------------------------

describe("STORY-015/Phase 2b: the pre-adopt full flush never re-POSTs the region it just submitted", () => {
  it("type -> cursor-leave -> flush POST -> daemon adopt (re-projection) results in EXACTLY ONE markers POST total", async () => {
    // Regression coverage for the duplicate-suggestion-marker bug: the CM6
    // -> PM mirror effect used to advance `pmSourceRef.current` to the
    // incoming `liveDoc` BEFORE PmEditor's source-change effect actually
    // re-projected the doc. That made the flush controller's pre-adopt full
    // flush (which runs on every pmSource change, BEFORE the doc-wiping
    // replaceWith) see the NEW source via `getParse().source` while the doc
    // still held the OLD projection — `pruneSubmitted` wrongly evicted the
    // just-submitted descriptor as stale, so the redundant pre-adopt flush
    // re-POSTed the same region a second time. The fix keeps `pmSourceRef`
    // pinned to the CURRENT projection's source until `handlePmDocChanged`
    // observes the re-projection actually landing. This test drives the
    // whole cycle — including the adoption re-projection that used to
    // trigger the duplicate POST — and asserts only one POST ever fires.
    const content = "# Doc\n\nHello world.\n";
    const wordStart = content.indexOf("world");
    const ws = makeWs("dedupe1");
    const docPath = "doc.md";

    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-dedupe-1",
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

    const postCalls: MarkersPostCall[] = [];
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        return markerAddResponse(createdMarker, `V${postCalls.length}`);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content, markers: [], versionId: "V0" })
          : docReadResponse({ content: ADOPTED_CONTENT, markers: [createdMarker], versionId: "V1" });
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
    // Move the cursor OFF the pending region to trigger the flush-trigger
    // plugin's cursor-leave check (see this file's header note).
    act(() => {
      editor.commands.setTextSelection(1);
    });

    // Wait for the full round trip to settle: the pending mark is replaced
    // by adopted suggestion decor, which only happens after the daemon's
    // canonical bytes (containing the real marker) have been adopted.
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-suggest-ins")).not.toBeNull();
    });
    expect(document.querySelector(".ProseMirror .dm-suggest-ins")?.textContent).toBe("TYPED ");

    // Give any errant redundant pre-adopt flush a chance to fire before
    // asserting — the bug's second POST landed asynchronously, shortly after
    // the adopt GET, not synchronously with it.
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 20));
    });

    expect(postCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 8. AT-64: multi-region drain serializes with adoption
// ---------------------------------------------------------------------------
//
// Regression coverage for the live-QA cross-block-sweep bug: a sweep
// spanning two paragraphs produces TWO pending regions, which the flush
// controller's drain (pm-suggest-flush.ts, frozen) submits SEQUENTIALLY —
// one `submit()` at a time, awaiting each before starting the next. Before
// the fix, document-view.tsx's `submit` binding resolved the instant
// `markerOpStore` reported "succeeded", before `markerAdopt` had adopted the
// daemon's canonical bytes and advanced `baseRef` — so the drain's SECOND
// descriptor immediately POSTed against the now-stale pre-adopt base and
// 412'd against the FIRST descriptor's own write, silently losing the
// user's second region. The fix awaits adoption (`baseRef.current` reaching
// the succeeded op's own returned versionId) before resolving `submit`,
// serializing the drain with adoption.
//
// Both pending regions are created (via two separate `insertContentAt`
// calls into two distinct paragraphs, using disjoint search text so
// `findPmPos` never picks up the wrong occurrence) with NO intervening
// `waitFor`/real-timer gap, so neither descriptor's async submit+adopt cycle
// can fully settle before the next test step runs — reproducing the
// overlap the fix targets regardless of whether the harness happens to
// flush the first region eagerly (see this file's header note) or only on
// the final, explicit cursor-leave below: either way the second region's
// descriptor is guaranteed to reach the shared queue while the first is
// still in flight.
describe("AT-64: multi-region drain serializes submit with adoption", () => {
  const content = "# Doc\n\nHello alpha.\n\nGoodbye beta.\n";
  const wordStart1 = content.indexOf("alpha");
  const wordStart2 = content.indexOf("beta");

  const marker1: Annotation = {
    type: "suggestion",
    id: "s-at64-1",
    author: "you",
    status: "open",
    replies: [],
    anchor: "Hello ",
    spliceByteOffset: wordStart1,
    payload: { op: "insert", replacement: "TYPED1 " },
  };
  const marker2: Annotation = {
    type: "suggestion",
    id: "s-at64-2",
    author: "you",
    status: "open",
    replies: [],
    anchor: "Goodbye ",
    spliceByteOffset: wordStart2,
    payload: { op: "insert", replacement: "TYPED2 " },
  };

  const ser1 = serializeMarker(marker1);
  if (!ser1.ok) throw new Error(`test fixture: failed to serialize marker1: ${ser1.error}`);
  const ser2 = serializeMarker(marker2);
  if (!ser2.ok) throw new Error(`test fixture: failed to serialize marker2: ${ser2.error}`);

  // Content as it stands after adopting ONLY marker1.
  const ADOPTED_CONTENT_1 = content.slice(0, wordStart1) + ser1.marker + content.slice(wordStart1);
  // Content after ALSO adopting marker2, on top of ADOPTED_CONTENT_1 — the
  // second marker's offset is shifted by marker1's own serialized length,
  // since marker1 already precedes it in this snapshot.
  const shiftedWordStart2 = wordStart2 + ser1.marker.length;
  const ADOPTED_CONTENT_2 =
    ADOPTED_CONTENT_1.slice(0, shiftedWordStart2) + ser2.marker + ADOPTED_CONTENT_1.slice(shiftedWordStart2);

  async function createBothPendingRegions(): Promise<void> {
    const editor = getPmEditor(document);
    const insertAt1 = findPmPos(editor.state.doc, "alpha");
    act(() => {
      editor.commands.insertContentAt(insertAt1, "TYPED1 ");
    });
    // Re-find on the UPDATED doc — inserting into paragraph 1 shifts every
    // later position. "beta" is unique to paragraph 2, so this can never
    // accidentally re-match paragraph 1's own (now "TYPED1 alpha") text.
    const insertAt2 = findPmPos(editor.state.doc, "beta");
    act(() => {
      editor.commands.insertContentAt(insertAt2, "TYPED2 ");
    });
    // Single cursor-leave for BOTH regions at once — mirrors the AT-64
    // gesture (one sweep spanning two paragraphs, one flush trigger).
    act(() => {
      editor.commands.setTextSelection(1);
    });
  }

  it("the second region's POST uses the freshly-adopted base, and both regions land with no pending marks left", async () => {
    const ws = makeWs("at64ok");
    const docPath = "doc.md";

    const postCalls: MarkersPostCall[] = [];
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        return postCalls.length === 1
          ? markerAddResponse(marker1, "V1")
          : markerAddResponse(marker2, "V2");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content, markers: [], versionId: "V0" });
        if (docGetCount === 2) {
          return docReadResponse({ content: ADOPTED_CONTENT_1, markers: [marker1], versionId: "V1" });
        }
        return docReadResponse({
          content: ADOPTED_CONTENT_2,
          markers: [marker1, marker2],
          versionId: "V2",
        });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    const errorSpy = vitest.spyOn(console, "error").mockImplementation(() => {});

    await openSuggestDoc(ws, docPath, fetchFn);
    await createBothPendingRegions();

    await waitFor(() => {
      expect(postCalls.length).toBe(2);
    });
    // The crux of the fix: the SECOND descriptor must post against the
    // FIRST descriptor's own freshly-adopted base ("V1"), never the stale
    // pre-episode base ("V0") — that stale-base POST is exactly what 412'd
    // and silently dropped the user's second region before the fix.
    expect(postCalls[0]?.baseVersionId).toBe("V0");
    expect(postCalls[1]?.baseVersionId).toBe("V1");

    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    });
    await waitFor(() => {
      expect(document.querySelectorAll(".ProseMirror .dm-suggest-ins")).toHaveLength(2);
    });
    const insTexts = Array.from(document.querySelectorAll(".ProseMirror .dm-suggest-ins")).map(
      (el) => el.textContent
    );
    expect(insTexts).toContain("TYPED1 ");
    expect(insTexts).toContain("TYPED2 ");

    // D-6 invariant: no "descriptor dropped" console signature — the second
    // region was never silently lost.
    expect(
      errorSpy.mock.calls.some(([msg]) => typeof msg === "string" && msg.includes("descriptor dropped"))
    ).toBe(false);
  });

  it("a second region that 412s against the freshly-adopted base is never silently dropped — the stale banner renders and retry resubmits the op", async () => {
    const ws = makeWs("at64stale");
    const docPath = "doc.md";

    const postCalls: MarkersPostCall[] = [];
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        if (postCalls.length === 1) return markerAddResponse(marker1, "V1");
        if (postCalls.length === 2) return staleResponse();
        // Retry (3rd POST): the daemon accepts against the SAME "V1" base —
        // nothing else changed server-side between the 412 and the retry.
        return markerAddResponse(marker2, "V2");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content, markers: [], versionId: "V0" });
        if (docGetCount <= 3) {
          // count 2: region 1's own adopt (post-succeed). count 3: the
          // document-view.tsx effect that fires a `silentRefresh` the
          // moment `markerOpState.status` becomes "stale" (used to remap a
          // stale marker-op's anchor against latest — see that effect near
          // its own `docReadStore.silentRefresh(ws, path)` call). Nothing
          // ELSE actually changed server-side between those two GETs in
          // this scenario (the 412 was a fixture, not a real concurrent
          // write) — same content/versionId both times, so `baseRef`
          // legitimately stays pinned at "V1" for the retry below.
          return docReadResponse({ content: ADOPTED_CONTENT_1, markers: [marker1], versionId: "V1" });
        }
        // count 4: the retry's OWN successful adopt.
        return docReadResponse({
          content: ADOPTED_CONTENT_2,
          markers: [marker1, marker2],
          versionId: "V2",
        });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    vitest.spyOn(console, "error").mockImplementation(() => {});

    await openSuggestDoc(ws, docPath, fetchFn);
    await createBothPendingRegions();

    await waitFor(() => {
      expect(postCalls.length).toBe(2);
    });
    // Confirms the second region genuinely raced a REAL concurrent write
    // (not a self-inflicted stale against its own batch's earlier write —
    // the whole point of the fix): it posted against the freshly-adopted
    // "V1" base and STILL got a 412 from the (mocked) daemon.
    expect(postCalls[1]?.baseVersionId).toBe("V1");

    // Region 1 adopted and landed. NOTE: region 2's own in-editor pending
    // mark does NOT survive this — that's expected, pre-existing (frozen)
    // behavior, not something this fix touches: adopting region 1 mirrors
    // the daemon's canonical bytes into `liveDoc`/`pmSource`
    // (document-view.tsx's own CM6->PM mirror effect), which drives
    // PmEditor's source-change re-projection — a FULL doc replace that
    // necessarily drops any mark not present in that snapshot, including
    // region 2's still-unsubmitted one. `pm-suggest-flush.ts`'s own
    // "pre-adopt" trigger snapshots region 2's descriptor synchronously
    // BEFORE that replace runs specifically so this is safe — see this
    // file's test 6/7 and pm-suggest-flush.ts's module doc comment ("a
    // visible orphaned card, never silent loss"). The D-6 contract this
    // test actually verifies is that region 2's DESCRIPTOR still reaches
    // the daemon (asserted above: exactly 2 POSTs, the second with the
    // fresh base) and that a failure surfaces recoverable state (below) —
    // never that its transient in-editor highlight survives a sibling's
    // adopt.
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-suggest-ins")).not.toBeNull();
    });

    // The stale banner renders — the visible "orphaned card" for this
    // failure.
    await waitFor(() => {
      expect(screen.getByText(/Catching up/)).toBeTruthy();
    });

    // Retry preserves the ORIGINAL composed op (anchor/payload) — nothing
    // was discarded when the in-editor mark was reprojected away above; a
    // retry against the (unchanged) "V1" base succeeds and region 2's
    // marker finally lands too.
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    await waitFor(() => {
      expect(postCalls.length).toBe(3);
    });
    expect(postCalls[2]?.baseVersionId).toBe("V1");
    expect(postCalls[2]?.anchor?.quote).toBe("Goodbye ");

    await waitFor(() => {
      expect(document.querySelectorAll(".ProseMirror .dm-suggest-ins")).toHaveLength(2);
    });
    expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    expect(screen.queryByText(/Catching up/)).toBeNull();
  });

  // (c) timeout path — now deterministically covered below (typeover-drain
  // fix): `suggestAdoptWaitTimeout.ms` is mutable exactly so a test can
  // shrink the bound instead of waiting out a real 10s timer or fighting
  // fake timers against the several real `await`/microtask hops this
  // harness's fetch mock and PmEditor's own lifecycle depend on. See the
  // "typeover-drain fix" describe blocks below.
});

// ---------------------------------------------------------------------------
// Typeover-drain fix: match-or-newer adopt waiter + adopt-timeout + doc-switch
// detached completion (see pm-suggest-flush.ts's `SuggestSubmitOutcome` doc
// comment and document-view.tsx's `waitForSuggestAdopt` doc comment for the
// full rationale).
// ---------------------------------------------------------------------------

describe("typeover-drain fix: adopt waiter match-or-newer + bounded timeout", () => {
  afterEach(() => {
    suggestAdoptWaitTimeout.ms = 10_000;
  });

  it("an adopt refresh landing on a NEWER (not exact-match) versionId still resolves the submit — not a false timeout", async () => {
    suggestAdoptWaitTimeout.ms = 300;
    const content = "# Doc\n\nHello world.\n";
    const wordStart = content.indexOf("world");
    const ws = makeWs("newer1");
    const docPath = "doc.md";

    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-newer-1",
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

    const { telemetry, events } = recordingTelemetry();
    const postCalls: MarkersPostCall[] = [];
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        // The op's OWN returned versionId — never reached exactly by any
        // later GET below, simulating a concurrent write landing between the
        // POST succeeding and the adopt refresh actually running.
        return markerAddResponse(createdMarker, "v-op");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content, markers: [], versionId: "V0" });
        // The adopt refresh lands on a version NEWER than both the pre-submit
        // base ("V0") and the op's own versionId ("v-op") — an exact-match
        // waiter would never resolve against this.
        return docReadResponse({ content: ADOPTED_CONTENT, markers: [createdMarker], versionId: "v-newer" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn, telemetry);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });

    await waitFor(() => {
      expect(postCalls.length).toBe(1);
    });

    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-suggest-ins")).not.toBeNull();
    });

    // De-race the discriminating assertion below: the three
    // waitFors above all pass regardless of which adopt-wait predicate is
    // live (re-projection is driven by the adopt effect, not the waiter, and
    // `postCalls.length` stays 1 either way) — the ABSENCE assertion below is
    // the only discriminator, and under a REVERTED exact-match predicate it
    // only fails once the bounded wait has actually expired. Deterministically
    // wait past that bound (+ margin) before asserting, so a regression back
    // to exact-match is caught every run instead of racing a fast jsdom pass.
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, suggestAdoptWaitTimeout.ms + 50));
    });

    // Never a false timeout, never a duplicate POST.
    expect(events).not.toContainEqual(expect.objectContaining({ event: "web.suggest.flush_adopt_timeout" }));
    expect(postCalls.length).toBe(1);
  });

  it("a bounded adopt-wait timeout dedupes the timed-out submit; a later, delayed adoption does not re-POST it", async () => {
    suggestAdoptWaitTimeout.ms = 30;
    const content = "# Doc\n\nHello world.\n";
    const wordStart = content.indexOf("world");
    const ws = makeWs("timeout1");
    const docPath = "doc.md";

    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-timeout-1",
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

    const { telemetry, events } = recordingTelemetry();
    const postCalls: MarkersPostCall[] = [];
    let docGetCount = 0;
    let resolveAdoptGet!: (r: Response) => void;
    const heldAdoptGet = new Promise<Response>((res) => {
      resolveAdoptGet = res;
    });

    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        return markerAddResponse(createdMarker, "V1");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content, markers: [], versionId: "V0" });
        // The adopt refresh is held past the (shrunk) bound below.
        return heldAdoptGet;
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn, telemetry);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });

    await waitFor(() => {
      expect(postCalls.length).toBe(1);
    });

    // Let the (shrunk) bounded wait actually expire.
    await waitFor(() => {
      expect(events).toContainEqual(expect.objectContaining({ event: "web.suggest.flush_adopt_timeout" }));
    });

    // Deliver the late adoption — this also fires PmEditor's pre-adopt full
    // flush over the still-pending (still-marked) region.
    await act(async () => {
      resolveAdoptGet(docReadResponse({ content: ADOPTED_CONTENT, markers: [createdMarker], versionId: "V1" }));
      await new Promise<void>((r) => setTimeout(r, 20));
    });

    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-suggest-ins")).not.toBeNull();
    });

    // The dedupe memory absorbed the pre-adopt full flush's re-fire — the
    // daemon received exactly ONE suggestion POST for this content.
    expect(postCalls.length).toBe(1);
  });
});

describe("typeover-drain fix: doc-switch detached completion", () => {
  it("a descriptor retained by a mid-drain doc switch completes out-of-band against the OLD document, never the new one", async () => {
    const ws = makeWs("detach1");
    const docPathA = "docA.md";
    const docPathB = "docB.md";
    const contentA = "# Doc\n\nHello alpha.\n\nGoodbye beta.\n";
    const wordStartA1 = contentA.indexOf("alpha");
    const wordStartA2 = contentA.indexOf("beta");
    const contentB = "# Other doc\n\nNothing here.\n";

    let resolveFirstPost!: (r: Response) => void;
    const heldFirstPost = new Promise<Response>((res) => {
      resolveFirstPost = res;
    });

    const postCallsA: MarkersPostCall[] = [];
    const postCallsB: MarkersPostCall[] = [];
    let docAGetCount = 0;

    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (method === "POST" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPathA}/markers`) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCallsA.push(body);
        if (postCallsA.length === 1) return heldFirstPost;
        return markerAddResponse(
          {
            type: "suggestion",
            id: "s-detach-2",
            author: "you",
            status: "open",
            replies: [],
            anchor: "Goodbye ",
            spliceByteOffset: wordStartA2,
            payload: { op: "insert", replacement: "TYPED2 " },
          },
          "VA-detached"
        );
      }
      if (method === "POST" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPathB}/markers`) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCallsB.push(body);
        return markerAddResponse(
          { type: "suggestion", id: "s-wrong", author: "you", status: "open", replies: [], spliceByteOffset: 0, payload: { op: "insert", replacement: "TYPED2 " } },
          "VB1"
        );
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPathA}`) {
        docAGetCount++;
        if (docAGetCount === 1) return docReadResponse({ content: contentA, markers: [], versionId: "VA0" });
        // The doc-switch detached-completion path's refresh GET.
        return docReadResponse({ content: contentA, markers: [], versionId: "VA-refresh" });
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPathB}`) {
        return docReadResponse({ content: contentB, markers: [], versionId: "VB0" });
      }
      return mswFetch(...baseRoutes(ws, [docPathA, docPathB]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPathA, fetchFn);

    const editor = getPmEditor(document);
    const insertAt1 = findPmPos(editor.state.doc, "alpha");
    act(() => {
      editor.commands.insertContentAt(insertAt1, "TYPED1 ");
    });
    const insertAt2 = findPmPos(editor.state.doc, "beta");
    act(() => {
      editor.commands.insertContentAt(insertAt2, "TYPED2 ");
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });

    // The first descriptor's POST is held indefinitely — the drain is
    // mid-flight, and the second descriptor is still queued, un-POSTed.
    await waitFor(() => {
      expect(postCallsA.length).toBe(1);
    });

    // Switch to the OTHER document in the SAME workspace while the first
    // POST is still held.
    await openDocument(docPathB);
    await waitFor(() => {
      expect(document.body.textContent ?? "").toContain("Other doc");
    });

    // The doc-switch handoff completes the SECOND (still-queued) descriptor
    // out-of-band against the OLD document: a fresh GET for docA, then a
    // suggestion POST to docA's own markers endpoint, carrying a
    // baseVersionId equal to that GET's returned versionId.
    await waitFor(() => {
      expect(postCallsA.length).toBe(2);
    });
    expect(docAGetCount).toBeGreaterThanOrEqual(2);
    expect(postCallsA[1]).toMatchObject({
      baseVersionId: "VA-refresh",
      anchor: { quote: "Goodbye ", spliceByteOffset: wordStartA2 },
      payload: { op: "insert", replacement: "TYPED2 " },
    });

    // Nothing was ever POSTed to the new document's path for this.
    expect(postCallsB.length).toBe(0);

    resolveFirstPost(
      markerAddResponse(
        {
          type: "suggestion",
          id: "s-detach-1",
          author: "you",
          status: "open",
          replies: [],
          anchor: "Hello ",
          spliceByteOffset: wordStartA1,
          payload: { op: "insert", replacement: "TYPED1 " },
        },
        "VA1"
      )
    );
  });
});

// ---------------------------------------------------------------------------
// Coverage for the resume-gate fix on document-view.tsx's check-and-resolve
// effect. The test below starts from the same shape: two suggest regions,
// the first submit fails (leaving the second retained in the flush
// controller's internal queue — never POSTed, independent of any live PM
// mark).
// ---------------------------------------------------------------------------

describe("typeover-drain fix: resume gate does not fire while unsafe, then resumes once safe", () => {
  it("a retained descriptor does not POST while another marker op is inflight, then POSTs exactly once after that op adopts on a clean buffer", async () => {
    const content = "# Doc\n\nHello alpha.\n\nGoodbye beta.\n";
    const wordStart1 = content.indexOf("alpha");
    const wordStart2 = content.indexOf("beta");
    const ws = makeWs("gate1");
    const docPath = "doc.md";

    const marker1: Annotation = {
      type: "suggestion",
      id: "s-gate-1",
      author: "you",
      status: "open",
      replies: [],
      anchor: "Hello ",
      spliceByteOffset: wordStart1,
      payload: { op: "insert", replacement: "TYPED1 " },
    };
    const ser1 = serializeMarker(marker1);
    if (!ser1.ok) throw new Error(`test fixture: failed to serialize marker1: ${ser1.error}`);
    const ADOPTED_CONTENT_1 = content.slice(0, wordStart1) + ser1.marker + content.slice(wordStart1);

    const shiftedWordStart2 = wordStart2 + ser1.marker.length;
    const marker2: Annotation = {
      type: "suggestion",
      id: "s-gate-2",
      author: "you",
      status: "open",
      replies: [],
      anchor: "Goodbye ",
      spliceByteOffset: shiftedWordStart2,
      payload: { op: "insert", replacement: "TYPED2 " },
    };
    const ser2 = serializeMarker(marker2);
    if (!ser2.ok) throw new Error(`test fixture: failed to serialize marker2: ${ser2.error}`);
    const ADOPTED_CONTENT_2 =
      ADOPTED_CONTENT_1.slice(0, shiftedWordStart2) + ser2.marker + ADOPTED_CONTENT_1.slice(shiftedWordStart2);

    const { telemetry, events } = recordingTelemetry();
    const postCalls: MarkersPostCall[] = [];
    let docGetCount = 0;
    let helloPostCount = 0;
    let resolveRetryPost!: (r: Response) => void;
    const heldRetryPost = new Promise<Response>((res) => {
      resolveRetryPost = res;
    });

    // Routed by anchor content (not call index): d1's own region stays
    // "pending" in the live PM doc for as long as it's unresolved (a failed
    // submit never clears a pending mark — see pm-suggest-flush.ts's own
    // comment), so once SOME adoption re-projects the doc, the pre-adopt
    // full-flush trigger legitimately re-snapshots and re-submits d1 too
    // (unrelated, pre-existing behavior — "a later trigger re-snapshots it
    // fresh"). This test only cares about d2 (the RETAINED descriptor under
    // test), so d1's anchor always resolves whatever attempt it's on, and
    // only its FIRST attempt fails / its retry (SECOND attempt) is held.
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        if (body.anchor?.quote === "Hello ") {
          helloPostCount++;
          if (helloPostCount === 1) {
            // d1's ORIGINAL attempt: a transport failure (not a 4xx/5xx) —
            // this is what gives `markerOpState.failure.kind ===
            // "unreachable"`, the ONLY failure kind the failure banner
            // renders a Retry ("Try again") button for.
            throw new Error("simulated network failure");
          }
          if (helloPostCount === 2) {
            // The "Try again" retry of d1's OWN op — held, so the test can
            // assert nothing else POSTs while it's inflight.
            return heldRetryPost;
          }
          return markerAddResponse(marker1, `V-hello${helloPostCount}`);
        }
        // d2's own (retained) descriptor, once the resume gate lets it
        // through after the retry adopts on a clean buffer.
        return markerAddResponse(marker2, "V-d2");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content, markers: [], versionId: "V0" });
        if (docGetCount === 2) {
          return docReadResponse({ content: ADOPTED_CONTENT_1, markers: [marker1], versionId: "V-retry" });
        }
        return docReadResponse({ content: ADOPTED_CONTENT_2, markers: [marker1, marker2], versionId: "V-d2" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn, telemetry);

    const editor = getPmEditor(document);
    const insertAt1 = findPmPos(editor.state.doc, "alpha");
    act(() => {
      editor.commands.insertContentAt(insertAt1, "TYPED1 ");
    });
    const insertAt2 = findPmPos(editor.state.doc, "beta");
    act(() => {
      editor.commands.insertContentAt(insertAt2, "TYPED2 ");
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });

    // d1's own submit fails — the drain retains d2 and stops.
    await waitFor(() => {
      expect(helloPostCount).toBe(1);
    });
    await waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({ event: "web.suggest.flush_drain_failed", tags: { retainedCount: 1 } })
      );
    });
    const retryButton = await screen.findByRole("button", { name: "Try again" });

    // (a) Start a DIFFERENT marker op — the failure banner's own Retry,
    // which calls `markerOpStore.submit` DIRECTLY (bypassing the suggest
    // controller entirely, so no `suggestAdoptWaiter` is ever registered for
    // it). While it's inflight, the retained d2 descriptor must NOT POST —
    // if the resume gate were missing, `markerOpStore`'s inflight-dedup would
    // silently fold a d2 submit attempt into THIS retry's own promise, and
    // the binding would misread the retry's "succeeded" as d2's own success.
    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(helloPostCount).toBe(2);
    });
    // Give any (buggy) premature resume a chance to fire before asserting its absence.
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    expect(postCalls.some((c) => c.anchor?.quote === "Goodbye ")).toBe(false);

    // Resolve the retry — its own adoption lands, the buffer stays clean
    // throughout (suggest-mode typing never touches `liveDoc`/CM6 bytes).
    await act(async () => {
      resolveRetryPost(markerAddResponse(marker1, "V-retry"));
      await new Promise<void>((r) => setTimeout(r, 20));
    });

    // (c) Once that op's adoption has landed and the buffer is clean, the
    // retained descriptor (d2) POSTs — exactly once (wire-level count). d1's
    // own still-pending region may legitimately get swept up and re-attempted
    // again by the ordinary pre-adopt full-flush trigger (unrelated,
    // pre-existing "later trigger re-snapshots it fresh" behavior) — this
    // test only asserts on d2, the descriptor the resume gate is responsible
    // for.
    await waitFor(() => {
      expect(postCalls.filter((c) => c.anchor?.quote === "Goodbye ")).toHaveLength(1);
    });
    expect(postCalls.find((c) => c.anchor?.quote === "Goodbye ")).toMatchObject({
      anchor: { quote: "Goodbye ", spliceByteOffset: wordStart2 },
      payload: { op: "insert", replacement: "TYPED2 " },
    });

    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    });

    // Settle, then confirm d2 never posts a second (duplicate) time.
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    expect(postCalls.filter((c) => c.anchor?.quote === "Goodbye ")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Regression coverage: a SETTLED failure ("failed"/"stale") is not the same
// as "safe to resume" just because it isn't "posting". This is a
// deliberately NEGATIVE test — nothing in it ever succeeds — because an
// end-to-end "does d2 eventually POST" assertion can't discriminate this
// gate at all: a re-projection independent of `resumeDrain()` (the
// pre-adopt full flush re-snapshotting d2's still-live PM mark once ANY
// adoption lands) would revive d2 anyway and mask a broken gate — exactly
// pr-test-analyzer's "the pre-adopt full flush provides an alternate
// revival path" finding. Keeping every attempt in this test a failure means
// no adoption EVER lands, so that alternate path never fires — the ONLY way
// a second `web.suggest.flush_drain_failed` telemetry event can appear here
// is if `resumeDrain()` itself fired for the retained descriptor.
//
// Sequence: d1 fails on its own first attempt (the controller's own drain
// retains d2 and exits — for good, since nothing re-enters
// `pm-suggest-flush.ts`'s controller except this effect's own
// `resumeDrain()` call). The user then clicks the failure banner's "Try
// again", which re-submits d1's SAME op directly via `markerOpStore.submit`
// (bypassing the controller entirely) — and that retry ALSO fails,
// resettling `markerOpState` at "failed" a SECOND time, with the
// controller's `draining` flag definitively (not racily) false the whole
// time. The buggy gate this test targets (`status !== "posting"`) is
// satisfied by "failed" too, so THIS settling alone used to auto-resume d2
// right there — and since d2's own mocked submit ALSO fails, that
// self-driven resume shows up as an unmistakable SECOND
// `flush_drain_failed` telemetry event, with no user action around it.
// ---------------------------------------------------------------------------

describe("typeover-drain fix: a settled failed status does not auto-resume the retained tail", () => {
  it("a second settled failure of d1 does not itself drain d2 — exactly one flush_drain_failed event fires with no user action past the first", async () => {
    const content = "# Doc\n\nHello alpha.\n\nGoodbye beta.\n";
    const wordStart1 = content.indexOf("alpha");
    const wordStart2 = content.indexOf("beta");
    const ws = makeWs("gate2");
    const docPath = "doc.md";

    const { telemetry, events } = recordingTelemetry();
    const postCalls: MarkersPostCall[] = [];
    let helloPostCount = 0;
    let goodbyePostCount = 0;

    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        if (body.anchor?.quote === "Hello ") {
          helloPostCount++;
          // d1's ORIGINAL attempt AND its "Try again" retry both fail —
          // nothing in this test ever succeeds (see header comment: no
          // success means no adoption, means no alternate revival path to
          // confound the result).
          throw new Error("simulated network failure");
        }
        // d2's own (retained) descriptor — also fails, so ANY resume
        // attempt (legitimate or premature) is visible as its own
        // `flush_drain_failed` telemetry event.
        goodbyePostCount++;
        throw new Error("simulated network failure");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        return docReadResponse({ content, markers: [], versionId: "V0" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn, telemetry);

    const editor = getPmEditor(document);
    const insertAt1 = findPmPos(editor.state.doc, "alpha");
    act(() => {
      editor.commands.insertContentAt(insertAt1, "TYPED1 ");
    });
    const insertAt2 = findPmPos(editor.state.doc, "beta");
    act(() => {
      editor.commands.insertContentAt(insertAt2, "TYPED2 ");
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });

    function drainFailedCount(): number {
      return events.filter((e) => e.event === "web.suggest.flush_drain_failed").length;
    }

    // d1's own submit fails — the drain retains d2 and stops, settling
    // `markerOpState.status` at "failed". The controller's own drain has now
    // exited for good.
    await waitFor(() => {
      expect(events).toContainEqual(
        expect.objectContaining({ event: "web.suggest.flush_drain_failed", tags: { retainedCount: 1 } })
      );
    });
    expect(helloPostCount).toBe(1);
    expect(drainFailedCount()).toBe(1);
    const retryButton = await screen.findByRole("button", { name: "Try again" });

    // Explicit Retry — d1's own re-attempt, a raw, standalone
    // `markerOpStore.submit()` call from the banner that never touches
    // `pm-suggest-flush.ts`'s controller. It ALSO fails, resettling
    // `markerOpState` at "failed" a second time with `draining` definitively
    // false throughout — THE regression window: with the buggy gate, this
    // settling alone used to auto-resume d2, and since d2's own mocked
    // submit also fails, that would show up as a SECOND
    // `flush_drain_failed` event despite there being no second user action.
    fireEvent.click(retryButton);
    await waitFor(() => {
      expect(helloPostCount).toBe(2);
    });
    // Give the (pre-fix) gate every chance to wrongly auto-resume d2 before
    // asserting the event count didn't move.
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 50));
    });
    expect(goodbyePostCount).toBe(0);
    expect(drainFailedCount()).toBe(1);
    // The failure banner still owns recovery — it wasn't displaced by a
    // self-driven resume attempt.
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Exhaustive status-matrix coverage for `canAutoResumeSuggestDrain` itself —
// every value of `MarkerOpState["status"]` against the expected resume-gate
// outcome, so a future status addition (or a future gate edit) fails a test
// here instead of shipping a fourth regression at this same seam. Kept in
// this file (not split into its own unit-test module) at the same level as
// the integration coverage above, which exercises the SAME predicate wired
// into the live effect; this table pins the predicate's own contract in
// isolation so every status is covered without needing five separate full
// App-level fixtures.
// ---------------------------------------------------------------------------

describe("canAutoResumeSuggestDrain: exhaustive status-matrix", () => {
  const cases: Array<{ status: MarkerOpState["status"]; resumes: boolean }> = [
    { status: "idle", resumes: true },
    { status: "posting", resumes: false },
    { status: "succeeded", resumes: true },
    { status: "stale", resumes: false },
    { status: "failed", resumes: false },
  ];

  it.each(cases)("status=$status → resumes=$resumes", ({ status, resumes }) => {
    expect(canAutoResumeSuggestDrain(status)).toBe(resumes);
  });

  it("covers every status the MarkerOpState union actually declares (fails if one is added/renamed without a case above)", () => {
    expect(cases.map((c) => c.status).sort()).toEqual(["failed", "idle", "posting", "stale", "succeeded"].sort());
  });
});

// ---------------------------------------------------------------------------
// The doc-switch handoff to detached completion (above) is covered — the
// FULL-UNMOUNT twin (component unmount, not a navigation to another doc) was
// not. Mirrors the doc-switch test's shape exactly, but tears down the whole
// `<App/>` instead of clicking to a different document.
// ---------------------------------------------------------------------------

describe("typeover-drain fix: unmount handoff to detached completion", () => {
  it("a descriptor retained when the component fully unmounts completes out-of-band against the OLD document", async () => {
    const ws = makeWs("unmount1");
    const docPath = "doc.md";
    const contentDoc = "# Doc\n\nHello alpha.\n\nGoodbye beta.\n";
    const wordStart1 = contentDoc.indexOf("alpha");
    const wordStart2 = contentDoc.indexOf("beta");

    let resolveFirstPost!: (r: Response) => void;
    const heldFirstPost = new Promise<Response>((res) => {
      resolveFirstPost = res;
    });

    const postCalls: MarkersPostCall[] = [];
    let docGetCount = 0;

    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (method === "POST" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}/markers`) {
        const body = JSON.parse(init?.body as string) as MarkersPostCall;
        postCalls.push(body);
        if (postCalls.length === 1) return heldFirstPost;
        return markerAddResponse(
          {
            type: "suggestion",
            id: "s-unmount-2",
            author: "you",
            status: "open",
            replies: [],
            anchor: "Goodbye ",
            spliceByteOffset: wordStart2,
            payload: { op: "insert", replacement: "TYPED2 " },
          },
          "V-unmount-detached"
        );
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content: contentDoc, markers: [], versionId: "VA0" });
        // The unmount-handoff path's own refresh GET.
        return docReadResponse({ content: contentDoc, markers: [], versionId: "VA-refresh" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await openSuggestDoc(ws, docPath, fetchFn);

    const editor = getPmEditor(document);
    const insertAt1 = findPmPos(editor.state.doc, "alpha");
    act(() => {
      editor.commands.insertContentAt(insertAt1, "TYPED1 ");
    });
    const insertAt2 = findPmPos(editor.state.doc, "beta");
    act(() => {
      editor.commands.insertContentAt(insertAt2, "TYPED2 ");
    });
    act(() => {
      editor.commands.setTextSelection(1);
    });

    // The first descriptor's POST is held indefinitely — the drain is
    // mid-flight, and the second descriptor is still queued, un-POSTed.
    await waitFor(() => {
      expect(postCalls.length).toBe(1);
    });

    // Unmount the WHOLE component tree (not a navigation to another
    // document) — the mount-scoped cleanup effect's handoff (mirroring the
    // doc-switch handoff above) must still hand the retained tail to
    // detached completion.
    act(() => {
      lastRenderResult?.unmount();
    });

    // The unmount handoff completes the SECOND (still-queued) descriptor
    // out-of-band against the OLD document: a fresh GET, then a suggestion
    // POST to the same doc's markers endpoint, carrying a baseVersionId
    // equal to that GET's returned versionId.
    await waitFor(() => {
      expect(postCalls.length).toBe(2);
    });
    expect(docGetCount).toBeGreaterThanOrEqual(2);
    expect(postCalls[1]).toMatchObject({
      baseVersionId: "VA-refresh",
      anchor: { quote: "Goodbye ", spliceByteOffset: wordStart2 },
      payload: { op: "insert", replacement: "TYPED2 " },
    });

    resolveFirstPost(
      markerAddResponse(
        {
          type: "suggestion",
          id: "s-unmount-1",
          author: "you",
          status: "open",
          replies: [],
          anchor: "Hello ",
          spliceByteOffset: wordStart1,
          payload: { op: "insert", replacement: "TYPED1 " },
        },
        "VA1"
      )
    );
  });
});

// ---------------------------------------------------------------------------
// Issue #451: a type-over saves without the caret having to leave it (idle
// autosave), the page going away flushes it (keepalive POST), closing the tab
// while one is still unsaved prompts, and the strip under the editor shows
// its state and takes a note that PATCHes onto the created marker.
// ---------------------------------------------------------------------------

describe("issue #451: type-over autosave, hide flush, unload prompt, status + note", () => {
  const content = "# Doc\n\nWe need explicit opt-in here.\n";
  const quote = "explicit opt-in";
  const quoteEnd = content.indexOf(quote) + quote.length;
  const docPath = "doc.md";

  function suggestionMarker(text?: string): Annotation {
    return {
      type: "suggestion",
      id: "s-451",
      author: "you",
      status: "open",
      replies: [],
      anchor: quote,
      spliceByteOffset: quoteEnd,
      payload: { op: "replace", replacement: "clear consent", ...(text !== undefined ? { text } : {}) },
    };
  }

  function withMarker(m: Annotation): string {
    const ser = serializeMarker(m);
    if (!ser.ok) throw new Error(`test fixture: failed to serialize marker: ${ser.error}`);
    return content.slice(0, quoteEnd) + ser.marker + content.slice(quoteEnd);
  }

  interface Recorded {
    posts: Array<{ body: MarkersPostCall; keepalive: boolean | undefined }>;
    patches: Array<{ path: string; body: Record<string, unknown> }>;
  }

  function fetchFor(ws: ReturnType<typeof wsSummary>, rec: Recorded): typeof fetch {
    let docGetCount = 0;
    return vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        rec.posts.push({ body: JSON.parse(init?.body as string) as MarkersPostCall, keepalive: init?.keepalive });
        return markerAddResponse(suggestionMarker(), `V${rec.posts.length}`);
      }
      if (method === "PATCH" && url.pathname.includes("/markers/")) {
        const body = JSON.parse(init?.body as string) as Record<string, unknown>;
        rec.patches.push({ path: url.pathname, body });
        const payload = body["payload"] as { text?: string };
        return markerPatchResponse(suggestionMarker(payload.text), "V-note");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        if (docGetCount === 1) return docReadResponse({ content, markers: [], versionId: "V0" });
        if (rec.patches.length > 0) {
          const noted = suggestionMarker("Legal asked for this wording");
          return docReadResponse({ content: withMarker(noted), markers: [noted], versionId: "V-note" });
        }
        return docReadResponse({
          content: withMarker(suggestionMarker()),
          markers: [suggestionMarker()],
          versionId: `V${Math.max(rec.posts.length, 1)}`,
        });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;
  }

  /** Type "clear consent" over "explicit opt-in" the way real typing does: the caret ends at the region's tail, so the cursor-leave trigger does NOT fire. */
  function typeOver(): void {
    const editor = getPmEditor(document);
    const from = findPmPos(editor.state.doc, quote);
    act(() => {
      const tr = buildTypeOverTr(editor.state, from, from + quote.length, "clear consent");
      if (tr === null) throw new Error("buildTypeOverTr returned null");
      editor.view.dispatch(tr);
    });
  }

  it("saves after a typing pause with the caret still inside it, shows Suggestion saved, and Add note PATCHes the note onto the new marker", async () => {
    const ws = makeWs("idle451");
    const rec: Recorded = { posts: [], patches: [] };
    await openSuggestDoc(ws, docPath, fetchFor(ws, rec));

    typeOver();
    // Nothing moves the caret: before #451 this sat unsaved indefinitely.
    expect(rec.posts).toHaveLength(0);

    await waitFor(
      () => {
        expect(rec.posts.length).toBeGreaterThanOrEqual(1);
      },
      { timeout: 5000 }
    );
    expect(rec.posts[0]!.body).toMatchObject({
      type: "suggestion",
      anchor: { quote },
      payload: { op: "replace", replacement: "clear consent" },
    });
    expect(rec.posts[0]!.keepalive).toBe(true);

    await waitFor(() => {
      expect(document.querySelector('[data-dm-typeover-status="saved"]')).not.toBeNull();
    });
    expect(screen.getByText("Suggestion saved")).toBeTruthy();
    // One type-over, one suggestion — however many triggers fired on it.
    expect(rec.posts).toHaveLength(1);

    await waitFor(() => {
      expect((screen.getByRole("button", { name: "Add note" }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Add note" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Note (optional)" }), {
      target: { value: "Legal asked for this wording" },
    });
    await waitFor(() => {
      expect((screen.getByRole("button", { name: "Save note" }) as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(screen.getByRole("button", { name: "Save note" }));

    await waitFor(() => {
      expect(rec.patches).toHaveLength(1);
    });
    expect(rec.patches[0]!.path).toBe(`/v1/workspaces/${ws.ws}/docs/${docPath}/markers/s-451`);
    expect(rec.patches[0]!.body).toMatchObject({
      payload: { op: "replace", replacement: "clear consent", text: "Legal asked for this wording" },
    });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-typeover-status]")?.textContent).toContain("Note saved");
    });
    expect(rec.posts).toHaveLength(1);
  }, 15000);

  it("retains actual Suggest-only pending regions when page dismissal cannot finish its POST", async () => {
    const ws = makeWs("recover451");
    const rec: Recorded = { posts: [], patches: [] };
    const normal = fetchFor(ws, rec);
    const fetchFn: typeof fetch = async (input, init) => {
      const pathname = new URL(input instanceof Request ? input.url : String(input)).pathname;
      if (pathname === "/v1/identity") return new Response(JSON.stringify({ principalId: "p-recovery",
        displayName: "Recovery tester", email: null, principalKind: "user" }));
      if (init?.method === "POST" && pathname.endsWith("/markers")) {
        return new Response(JSON.stringify({ code: "server_error", message: "Save unavailable", retryable: true }), { status: 500 });
      }
      const response = await normal(input, init);
      if ((init?.method ?? "GET") === "GET" && pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        response.headers.set("x-dm-capability", "suggest");
      }
      return response;
    };
    await openSuggestDoc(ws, docPath, fetchFn);
    expect(screen.queryByRole("button", { name: /^Edit$/ })).toBeNull();
    typeOver();
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(readEditRecovery(editRecoveryKey("p-recovery", ws.ws, docPath), "p-recovery"))
      .toMatchObject({ content, pendingSuggestions: [{ before: quote, after: "clear consent" }] });
    await waitFor(() => expect(screen.getByText(/Couldn.t save/)).toBeTruthy());
  });

  it("pagehide flushes a still-pending type-over as a keepalive POST", async () => {
    const ws = makeWs("hide451");
    const rec: Recorded = { posts: [], patches: [] };
    await openSuggestDoc(ws, docPath, fetchFor(ws, rec));

    typeOver();
    expect(rec.posts).toHaveLength(0);
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await waitFor(() => {
      expect(rec.posts).toHaveLength(1);
    });
    expect(rec.posts[0]!.keepalive).toBe(true);
    // A second hide signal on the same (now saved) type-over adds nothing.
    act(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    delete (document as { visibilityState?: unknown }).visibilityState;
    await waitFor(() => {
      expect(document.querySelector('[data-dm-typeover-status="saved"]')).not.toBeNull();
    });
    expect(rec.posts).toHaveLength(1);
  });

  it("beforeunload prompts while a type-over is unsaved, and starts saving it", async () => {
    const ws = makeWs("unload451");
    const rec: Recorded = { posts: [], patches: [] };
    await openSuggestDoc(ws, docPath, fetchFor(ws, rec));

    // Nothing pending: no prompt.
    const clean = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    typeOver();
    const pending = new Event("beforeunload", { cancelable: true });
    act(() => {
      window.dispatchEvent(pending);
    });
    expect(pending.defaultPrevented).toBe(true);
    await waitFor(() => {
      expect(rec.posts).toHaveLength(1);
    });
    expect(rec.posts[0]!.keepalive).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Issue #1466: a proposal the payload refuses (its quote cannot avoid `-->`,
// which no marker body may carry) is never sent, and the strip naming the
// reason stays after leaving Suggest strips its marks — it no longer
// vanishes unexplained.
// ---------------------------------------------------------------------------

describe("issue #1466: a refused prose suggestion keeps its reason on screen after leaving Suggest", () => {
  const content = "# Doc\n\nFlow a --> b here.\n";
  const docPath = "doc.md";

  it("refuses the type-over without a POST, shows why, and still shows why in Read", async () => {
    const ws = makeWs("refused1466");
    const posts: unknown[] = [];
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        posts.push(JSON.parse(init?.body as string));
        return new Response(JSON.stringify({ error: { code: "bad_request" } }), { status: 400 });
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        return docReadResponse({ content, markers: [], versionId: "V0" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;
    await openSuggestDoc(ws, docPath, fetchFn);

    const editor = getPmEditor(document);
    const from = findPmPos(editor.state.doc, "-->");
    act(() => {
      const tr = buildTypeOverTr(editor.state, from, from + 3, "to");
      if (tr === null) throw new Error("buildTypeOverTr returned null");
      editor.view.dispatch(tr);
    });

    await waitFor(
      () => {
        expect(document.querySelector('[data-dm-typeover-status="refused"]')).not.toBeNull();
      },
      { timeout: 5000 }
    );
    expect(document.querySelector("[data-dm-typeover-refused-reason]")?.textContent).toBe(PROSE_MARKER_SUGGEST_REASON);

    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe("view");
    });
    // The marks are stripped on leaving Suggest; the reason stays.
    expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).toBeNull();
    expect(document.querySelector("[data-dm-typeover-refused-reason]")?.textContent).toBe(PROSE_MARKER_SUGGEST_REASON);
    expect(posts).toHaveLength(0);
  }, 15000);

  it("R1-2: a refusal survives the save of another type-over flushed with it, and still shows in Read", async () => {
    const content2 = "# Doc\n\nFlow a --> b here.\n\nPlain text.\n";
    const ws = makeWs("refused1466b");
    const plainAt = content2.indexOf("Plain");
    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-1466-plain",
      author: "you",
      status: "open",
      replies: [],
      anchor: "Plain",
      spliceByteOffset: plainAt,
      payload: { op: "replace", replacement: "Clear" },
    };
    const ser = serializeMarker(createdMarker);
    if (!ser.ok) throw new Error(`test fixture: failed to serialize marker: ${ser.error}`);
    const adopted = content2.slice(0, plainAt) + ser.marker + content2.slice(plainAt);
    const posts: MarkersPostCall[] = [];
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        posts.push(JSON.parse(init?.body as string) as MarkersPostCall);
        return markerAddResponse(createdMarker, `V${posts.length}`);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content: content2, markers: [], versionId: "V0" })
          : docReadResponse({ content: adopted, markers: [createdMarker], versionId: "V1" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;
    await openSuggestDoc(ws, docPath, fetchFn);

    const editor = getPmEditor(document);
    act(() => {
      const from = findPmPos(editor.state.doc, "-->");
      const tr = buildTypeOverTr(editor.state, from, from + 3, "to");
      if (tr === null) throw new Error("buildTypeOverTr returned null");
      editor.view.dispatch(tr);
    });
    act(() => {
      const from = findPmPos(editor.state.doc, "Plain");
      const tr = buildTypeOverTr(editor.state, from, from + 5, "Clear");
      if (tr === null) throw new Error("buildTypeOverTr returned null");
      editor.view.dispatch(tr);
    });

    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(
      () => {
        expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe("view");
        expect(posts).toHaveLength(1);
        expect(document.querySelector('[data-dm-typeover-status="saved"]')).not.toBeNull();
      },
      { timeout: 5000 }
    );
    expect(posts[0]).toMatchObject({ type: "suggestion", payload: { op: "replace", replacement: "Clear" } });
    // The other suggestion saved; the refused one's reason is still on screen.
    expect(document.querySelector("[data-dm-typeover-refused-reason]")?.textContent).toBe(PROSE_MARKER_SUGGEST_REASON);
    // Dismiss clears it, and outside Suggest the strip then goes away.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-typeover-refused-reason]")).toBeNull();
    });
  }, 15000);
});

// ---------------------------------------------------------------------------
// Issue #1512: a refusal raised from a Suggest row action ("Suggest a row
// below" on a row that repeats) is carried like a flush refusal. The row
// action flushes pending type-overs first, so the strip can already say
// "Suggestion saved" when the row is refused; the refusal rides beside that
// save (announced, dismissible, still there in Read) instead of replacing it.
// ---------------------------------------------------------------------------

describe("issue #1512: a refused row action is carried beside the save its own flush made", () => {
  const docPath = "doc.md";
  const content = "# Doc\n\nPlain text.\n\n| Owner | Status |\n| :---- | -----: |\n| Raj   | Yes    |\n| Raj   | Yes    |\n";
  /** Mod-Alt-<key>, Mod being Ctrl off a Mac (prosemirror-keymap's rule). */
  const MOD = /Mac|iP(hone|[oa]d)/.test(navigator.platform) ? { metaKey: true, altKey: true } : { ctrlKey: true, altKey: true };

  it("keeps 'Suggestion saved' and its note button, shows the row's reason as an alert, and keeps it in Read until dismissed", async () => {
    const ws = makeWs("rowrefused1512");
    const plainAt = content.indexOf("Plain");
    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-1512-plain",
      author: "you",
      status: "open",
      replies: [],
      anchor: "Plain",
      spliceByteOffset: plainAt,
      payload: { op: "replace", replacement: "Clear" },
    };
    const ser = serializeMarker(createdMarker);
    if (!ser.ok) throw new Error(`test fixture: failed to serialize marker: ${ser.error}`);
    const adopted = content.slice(0, plainAt) + ser.marker + content.slice(plainAt);
    const posts: MarkersPostCall[] = [];
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        posts.push(JSON.parse(init?.body as string) as MarkersPostCall);
        return markerAddResponse(createdMarker, `V${posts.length}`);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return posts.length === 0
          ? docReadResponse({ content, markers: [], versionId: "V0" })
          : docReadResponse({ content: adopted, markers: [createdMarker], versionId: "V1" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;
    const { telemetry, events } = recordingTelemetry();
    await openSuggestDoc(ws, docPath, fetchFn, telemetry);

    const editor = getPmEditor(document);
    act(() => {
      const from = findPmPos(editor.state.doc, "Plain");
      const tr = buildTypeOverTr(editor.state, from, from + 5, "Clear");
      if (tr === null) throw new Error("buildTypeOverTr returned null");
      editor.view.dispatch(tr);
    });

    // "Suggest a row below" (Mod-Alt-Enter) on the first Raj row: the row
    // action flushes the type-over (saved), then refuses the repeated row.
    await act(async () => {
      const live = getPmEditor(document);
      const at = findPmPos(live.state.doc, "Raj") + 1;
      live.view.dispatch(live.state.tr.setSelection(TextSelection.create(live.state.doc, at)));
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...MOD });
      live.view.someProp("handleKeyDown", (f) => f(live.view, event));
    });

    await waitFor(
      () => {
        expect(events.some((e) => e.event === "web.suggest.table_row" && e.tags?.["outcome"] === "refused")).toBe(true);
        expect(document.querySelector("[data-dm-typeover-refused-reason]")?.textContent).toBe(TABLE_AMBIGUOUS_ROW_REASON);
      },
      { timeout: 5000 }
    );
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ type: "suggestion", payload: { op: "replace", replacement: "Clear" } });
    // The save from the row action's own flush is not overwritten by the refusal.
    expect(document.querySelector('[data-dm-typeover-status="saved"]')).not.toBeNull();
    expect(screen.getByText("Suggestion saved")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add note" })).toBeTruthy();
    // Announced the way a carried flush refusal is.
    const alert = document.querySelector('[role="alert"][data-dm-typeover-refusal]');
    expect(alert?.querySelector("[data-dm-typeover-refused-reason]")?.textContent).toBe(TABLE_AMBIGUOUS_ROW_REASON);

    // Leaving Suggest keeps it on screen.
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe("view");
    });
    expect(document.querySelector("[data-dm-typeover-refused-reason]")?.textContent).toBe(TABLE_AMBIGUOUS_ROW_REASON);

    // Dismiss clears it.
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-typeover-refused-reason]")).toBeNull();
    });
    expect(docGetCount).toBeGreaterThan(0);
  }, 15000);
});

// ---------------------------------------------------------------------------
// #1460 U4 (spec D5): Suggest after an Edit stretch, on the SAME editor
// ---------------------------------------------------------------------------

describe("#1460 U4: Suggest after an Edit stretch anchors against the edited text", () => {
  it("one PM editor across Edit → Suggest: the flush POST anchors in the post-Edit bytes and the CM6 buffer holds the Edit text", async () => {
    const content = "# Doc\n\nHello world.\n";
    const edited = "# Doc\n\nHello big world.\n";
    const ws = makeWs("editsuggest1");
    const docPath = "doc.md";
    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-edit-suggest-1",
      author: "you",
      status: "open",
      replies: [],
      payload: { op: "insert", replacement: "TYPED " },
      spliceByteOffset: 0,
    };

    const postCalls: MarkersPostCall[] = [];
    const puts: string[] = [];
    let docGetCount = 0;
    const fetchFn = vitest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        postCalls.push(JSON.parse(init?.body as string) as MarkersPostCall);
        return markerAddResponse(createdMarker, `V${postCalls.length + 1}`);
      }
      if (method === "PUT" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        puts.push(String(init?.body ?? ""));
        return docSaveResponse(`V-saved-${puts.length}`);
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content, versionId: "V0" })
          : docReadResponse({ content: edited, markers: [], versionId: `V-read-${docGetCount}` });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    await flushOpen();
    lastSocket().simulateOpen();

    const editor = getPmEditor(document);
    act(() => {
      editor.commands.insertContentAt(findPmPos(editor.state.doc, "world"), "big ");
    });
    await waitFor(() => {
      expect(getDocString()).toBe(edited);
    });

    fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
    await waitFor(() => {
      expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe(
        "suggest"
      );
    });
    // The same editor, not a remount over a fresh projection.
    expect(getPmEditor(document)).toBe(editor);
    expect(editor.state.doc.textContent).toContain("Hello big world.");

    act(() => {
      editor.commands.insertContentAt(findPmPos(editor.state.doc, "world"), "TYPED ");
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });
    // Suggest never writes the buffer: it still holds the Edit text.
    expect(getDocString()).toBe(edited);
    act(() => {
      editor.commands.setTextSelection(1);
    });

    await waitFor(() => {
      expect(postCalls.length).toBeGreaterThanOrEqual(1);
    });
    expect(postCalls[0]).toMatchObject({
      type: "suggestion",
      anchor: { quote: "Hello big ", spliceByteOffset: edited.indexOf("world") },
      payload: { op: "insert", replacement: "TYPED " },
    });
    expect(getDocString()).toBe(edited);
  });
});
