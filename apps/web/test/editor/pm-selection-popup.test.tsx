// @vitest-environment jsdom
//
// STORY-016: popup parity on the ProseMirror suggest surface. Phase 2b
// flipped Suggesting to mount PmEditor (capture="suggest") in place of the
// CM6 rendered surface — the ReadSelectionMenu popup (read-selection-menu.tsx)
// must therefore also work when the underlying selection is a PM selection,
// not just a CM6/DOM one. `document-view.tsx`'s `currentPmAnchorResult()`
// reads `readyPmEditor.state.selection` (never the DOM Range) whenever
// `pmSuggestActive` is true, so every scenario here drives BOTH: a native DOM
// Range over `.ProseMirror` text (so the parent's `readSelPos` tracking
// effect — gated on `window.getSelection()` — treats a selection as present
// at all) AND the PM editor's own selection via
// `editor.commands.setTextSelection(...)` (the actual anchor source).
//
// Mirrors document-view-mode.test.tsx's App-level render/navigation
// conventions (own workspace id per test — doc-mode-memory.ts's module-level
// map persists for this file's process) and document-view-edit-mode-adopt
// .test.tsx's FakeWebSocket harness for the one scenario that needs a real
// external-content change (the stale-anchor case).

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/core";
import { serializeMarker, type Annotation, type DaemonEvent } from "@draftmesh/contracts";
import { App } from "../../src/App";
import { createConnectionStore, type ConnectionStore } from "../../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  markerAddResponse,
  wsSummary,
} from "../helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "../msw-fetch";
import { getPmEditor } from "../pm-test-utils";
import { fireSelectionGesture } from "../cm-test-utils";
import { openWorkspacePicker } from "../shell-test-utils";

// jsdom has no layout engine, so ProseMirror's view construction reaches for
// DOM APIs jsdom doesn't implement. Same minimal polyfills as
// document-view-mode.test.tsx / marker-chip-pm-node.test.tsx.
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
// / shell-sync-conflict-wiring.test.tsx (this file doesn't share a module
// with either) — only the one stale-anchor scenario below needs it, to push
// a real `workspace.file.changed` frame and drive a genuine external adopt
// (as opposed to a locally-dirtied buffer, which would take the WRONG early
// exit in handleSubmitComment — see that test's own comment).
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

  closeCalled = false;

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = Array.isArray(protocols) ? protocols : protocols !== undefined ? [protocols] : [];
    FakeWebSocket.instances.push(this);
    if (/document-event-subscription-store/.test(new Error().stack ?? "")) documentSockets.add(this);
  }

  send(_data: string): void {}

  close(): void {
    this.closeCalled = true;
  }

  simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({} as Event);
  }

  pushFrame(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

/** Two microtask ticks — enough to drain discovery.load() inside openSocket. */
async function flushOpen(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/** Most-recently constructed FakeWebSocket. */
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

/** Push a `workspace.file.changed` frame for `ws`/`path` and let the resulting
 *  `docReadStore.silentRefresh()` fetch settle. */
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
  vi.restoreAllMocks();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
  FakeWebSocket.instances = [];
  if (originalWebSocket === undefined) {
    delete (globalThis as Record<string, unknown>)["WebSocket"];
  } else {
    (globalThis as Record<string, unknown>)["WebSocket"] = originalWebSocket;
  }
});

// ---------------------------------------------------------------------------
// Render / navigation helpers (mirrors document-view-mode.test.tsx)
// ---------------------------------------------------------------------------

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSPOP${tag.padEnd(19, "0").slice(0, 19).toUpperCase()}`,
    path: `/Users/popup/${tag}`,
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

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} />);
  await act(async () => {
    await store.connect();
  });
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

/** Open a single-doc workspace in Suggesting mode, waiting for the live PM
 *  editor to mount. Returns the ws + the FakeWebSocket the App opened, so a
 *  test can push a `workspace.file.changed` frame for it.
 *
 *  #406: the header's mode control is now one 26px segmented group whose
 *  buttons read Read / Suggest / Edit / Source — the verb, not the gerund. The
 *  mode itself is unchanged, so only the button's name moved. */
async function openSuggestDoc(
  tag: string,
  content: string,
  markers: Annotation[] = []
): Promise<{ ws: ReturnType<typeof wsSummary>; socket: FakeWebSocket }> {
  const ws = makeWs(tag);
  const docPath = "doc.md";
  const routes: RequestHandler[] = [
    http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () =>
      docReadResponse({ content, markers, versionId: "V0" })
    ),
    ...baseRoutes(ws, [docPath]),
  ];
  await renderAndSettle(storeWith(mswFetch(...routes)));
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

  return { ws, socket };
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

/** Absolute PM position of the first `markerChip` node found in `doc`. */
function findChipPos(doc: PMNode): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (node.type.name === "markerChip") {
      found = pos;
      return false;
    }
    return true;
  });
  if (found === -1) throw new Error("findChipPos: no markerChip node found");
  return found;
}

/**
 * Sets BOTH the PM editor's own selection (`currentPmAnchorResult` in
 * document-view.tsx reads `readyPmEditor.state.selection`, never the DOM) AND
 * a native DOM Range over SOME text node inside `.ProseMirror` (so the
 * parent's `readSelPos` tracking effect, gated on `window.getSelection()`,
 * treats a selection as present at all — its exact endpoints don't matter
 * for the anchor computation, only for popup visibility/positioning).
 */
async function selectPm(editor: Editor, from: number, to: number): Promise<void> {
  act(() => {
    editor.commands.setTextSelection({ from, to });
  });
  const root = document.querySelector(".ProseMirror");
  if (!root) throw new Error("selectPm: no .ProseMirror mounted");
  // #1460 U4: the DOM range covers the SAME span as the PM selection — on a
  // non-editable surface (Read, or Suggest while a flush POST holds it
  // read-only) the anchor is read from the DOM selection, so its endpoints
  // matter now.
  const start = editor.view.domAtPos(from);
  const end = editor.view.domAtPos(to);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    toString: () => range.toString(),
    getRangeAt: () => range,
  } as unknown as Selection);
  await act(async () => {
    fireSelectionGesture();
  });
}

function readSelectionMenu(): HTMLElement {
  const menu = document.querySelector("[data-dm-read-selection-menu]");
  if (!menu) throw new Error("readSelectionMenu: popup not present");
  return menu as HTMLElement;
}

/**
 * #406 Phase 2: a selection-blocked verb is dimmed with `aria-disabled` (it
 * stays focusable) and the menu grows ONE visible caption line under the verb
 * row carrying the reason — the board's sentence where document-view's terse
 * status fragment has one. The reason is never `title`-only any more.
 */
function selectionCaption(): string {
  const el = readSelectionMenu().querySelector("[data-dm-selection-caption]");
  if (el === null) throw new Error("no [data-dm-selection-caption] rendered");
  return el.textContent ?? "";
}

// ---------------------------------------------------------------------------
// 1. Popup appears on PM selections with Comment + Suggest
// ---------------------------------------------------------------------------

describe("PM selection popup: appears with Comment + Suggest enabled", () => {
  it("selecting prose in suggest mode shows the popup with both actions enabled", async () => {
    const content = "# Doc\n\nHello world.\n";
    await openSuggestDoc("appears1", content);

    const editor = getPmEditor(document);
    const from = findPmPos(editor.state.doc, "Hello");
    await selectPm(editor, from, from + "Hello".length);

    const menu = readSelectionMenu();
    const commentBtn = within(menu).getByRole("button", { name: "Comment on this selection" });
    const suggestBtn = within(menu).getByRole("button", { name: "Suggest edit" });
    expect(commentBtn.getAttribute("aria-disabled")).toBeNull();
    expect(suggestBtn.getAttribute("aria-disabled")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. Suggest composer round-trip
// ---------------------------------------------------------------------------

describe("PM selection popup: Suggest composer round-trip", () => {
  it("select a word -> Suggest -> edit -> submit posts the verbatim source anchor + edited replacement, then adopts and renders the decor", async () => {
    const content = "# Doc\n\nHello world.\n";
    const ws = makeWs("suggest-rt");
    const docPath = "doc.md";
    const wordStart = content.indexOf("world");

    const createdMarker: Annotation = {
      type: "suggestion",
      id: "s-pop-1",
      author: "you",
      status: "open",
      replies: [],
      anchor: "world",
      spliceByteOffset: wordStart,
      payload: { op: "replace", replacement: "planet" },
    };
    const ser = serializeMarker(createdMarker);
    if (!ser.ok) throw new Error(`test fixture: failed to serialize marker: ${ser.error}`);
    const ADOPTED_CONTENT = content.slice(0, wordStart + "world".length) + ser.marker + content.slice(wordStart + "world".length);

    let capturedPostBody: unknown = null;
    let docGetCount = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        capturedPostBody = JSON.parse(init?.body as string);
        return markerAddResponse(createdMarker, "V1");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content, markers: [], versionId: "V0" })
          : docReadResponse({ content: ADOPTED_CONTENT, markers: [createdMarker], versionId: "V1" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const editor = getPmEditor(document);
    await selectPm(editor, findPmPos(editor.state.doc, "world"), findPmPos(editor.state.doc, "world") + "world".length);

    await act(async () => {
      fireEvent.click(within(readSelectionMenu()).getByRole("button", { name: "Suggest edit" }));
    });

    const composer = await screen.findByRole("form", { name: "Add suggestion" });
    const suggestedTextArea = within(composer).getByRole("textbox", { name: "Suggested text" });
    expect((suggestedTextArea as HTMLTextAreaElement).value).toBe("world");

    await act(async () => {
      fireEvent.change(suggestedTextArea, { target: { value: "planet" } });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Suggest replacement" }));
    });

    await waitFor(() => {
      expect(capturedPostBody).not.toBeNull();
    });
    expect(capturedPostBody).toMatchObject({
      type: "suggestion",
      anchor: { quote: "world", spliceByteOffset: wordStart },
      payload: { op: "replace", replacement: "planet" },
    });

    await waitFor(() => {
      expect(screen.queryByRole("form", { name: "Add suggestion" })).toBeNull();
    });

    // Adoption: the daemon's canonical bytes (with the marker envelope
    // embedded right after "world") land, and the suggestion decor renders —
    // strike-through around the anchor + an inserted `<ins>` widget carrying
    // the replacement.
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-suggest-del")).not.toBeNull();
    });
    expect(document.querySelector(".ProseMirror .dm-suggest-del")?.textContent).toBe("world");
    expect(document.querySelector(".ProseMirror .dm-suggest-ins")?.textContent).toBe("planet");
  });

  it("clearing the suggested text infers a delete op at the POST level", async () => {
    const content = "# Doc\n\nHello world.\n";
    await openSuggestDoc("suggest-del", content);

    const editor = getPmEditor(document);
    const from = findPmPos(editor.state.doc, "world");
    await selectPm(editor, from, from + "world".length);

    await act(async () => {
      fireEvent.click(within(readSelectionMenu()).getByRole("button", { name: "Suggest edit" }));
    });
    const composer = await screen.findByRole("form", { name: "Add suggestion" });
    const suggestedTextArea = within(composer).getByRole("textbox", { name: "Suggested text" });

    // Unchanged quote: submit disabled.
    expect(within(composer).getByRole("button", { name: "Suggest replacement" }).hasAttribute("disabled")).toBe(true);

    await act(async () => {
      fireEvent.change(suggestedTextArea, { target: { value: "" } });
    });
    const deleteBtn = within(composer).getByRole("button", { name: "Suggest deletion" });
    expect(deleteBtn.hasAttribute("disabled")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Comment composer parity (+ stale-anchor)
// ---------------------------------------------------------------------------

describe("PM selection popup: Comment composer parity", () => {
  it("select -> Comment -> type -> submit posts the verbatim source anchor", async () => {
    const content = "# Doc\n\nHello world.\n";
    const helloStart = content.indexOf("Hello");
    const ws = makeWs("comment-rt");
    const docPath = "doc.md";
    const createdMarker: Annotation = {
      type: "comment",
      id: "c-pop-1",
      author: "you",
      status: "open",
      replies: [],
      anchor: "Hello",
      spliceByteOffset: helloStart,
      payload: { text: "greetings" },
    };

    let capturedPostBody: unknown = null;
    let docGetCount = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        capturedPostBody = JSON.parse(init?.body as string);
        return markerAddResponse(createdMarker, "V1");
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        docGetCount++;
        return docGetCount === 1
          ? docReadResponse({ content, markers: [], versionId: "V0" })
          : docReadResponse({ content, markers: [createdMarker], versionId: "V1" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const editor = getPmEditor(document);
    await selectPm(editor, findPmPos(editor.state.doc, "Hello"), findPmPos(editor.state.doc, "Hello") + "Hello".length);

    await act(async () => {
      fireEvent.click(within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" }));
    });
    const composer = await screen.findByRole("form", { name: "Add comment" });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "greetings" },
      });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    await waitFor(() => {
      expect(capturedPostBody).not.toBeNull();
    });
    expect(capturedPostBody).toMatchObject({
      anchor: { quote: "Hello", spliceByteOffset: helloStart },
      payload: { text: "greetings" },
    });
  });

  it("a buffer change while the composer is open (external adopt) invalidates the captured anchor: no POST, stale notice renders", async () => {
    const ORIGINAL = "# Doc\n\nHello world.\n";
    const EXTERNAL = "# Doc\n\nGoodbye world.\n";
    let getCount = 0;
    const ws = makeWs("stale-anchor");
    const docPath = "doc.md";

    let postCallCount = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        postCallCount++;
        return markerAddResponse(
          {
            type: "comment",
            id: "c-should-not-fire",
            author: "you",
            status: "open",
            replies: [],
            payload: { text: "unreachable" },
            spliceByteOffset: 0,
          },
          "V2"
        );
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        getCount += 1;
        return getCount === 1
          ? docReadResponse({ content: ORIGINAL, versionId: "V0" })
          : docReadResponse({ content: EXTERNAL, versionId: "V1" });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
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

    const editor = getPmEditor(document);
    await selectPm(editor, findPmPos(editor.state.doc, "Hello"), findPmPos(editor.state.doc, "Hello") + "Hello".length);
    await act(async () => {
      fireEvent.click(within(readSelectionMenu()).getByRole("button", { name: "Comment on this selection" }));
    });
    const composer = await screen.findByRole("form", { name: "Add comment" });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "greetings" },
      });
    });

    // A genuinely EXTERNAL change lands while the composer is open (never a
    // locally-dirtied buffer — that would take the dirty-gate's early exit
    // in handleSubmitComment, which returns BEFORE the anchorStillValid check
    // and would never render the stale notice at all).
    await pushFileChanged(socket, ws.ws, docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent ?? "").toContain("Goodbye");
    });

    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    expect(postCallCount).toBe(0);
    expect(document.querySelector("[data-dm-anchor-stale]")).not.toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/changed since you started/);
  });
});

// ---------------------------------------------------------------------------
// 4. Popup composes with pending regions: flush-then-submit ordering
// ---------------------------------------------------------------------------

describe("PM selection popup: composes with a pending suggest-capture region", () => {
  it("submitting via the popup first flushes any pending region, THEN posts its own op", async () => {
    const content = "# Doc\n\nFirst paragraph text.\n\nSecond paragraph text.\n";
    const ws = makeWs("compose-pending");
    const docPath = "doc.md";

    const postCalls: Array<{ anchor?: { quote: string }; payload?: { op: string; replacement?: string } }> = [];
    let docGetCount = 0;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        const body = JSON.parse(init?.body as string) as { anchor?: { quote: string }; payload?: { op: string; replacement?: string } };
        postCalls.push(body);
        return markerAddResponse(
          {
            type: "suggestion",
            id: `s-${postCalls.length}`,
            author: "you",
            status: "open",
            replies: [],
            anchor: body.anchor?.quote,
            spliceByteOffset: 0,
            payload: body.payload as { op: "replace" | "delete" | "insert"; replacement?: string },
          },
          `V${postCalls.length}`
        );
      }
      if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${docPath}`) {
        // Advance versionId on every GET after the first, mirroring the
        // established docGetCount convention elsewhere in this file —
        // use-marker-op-adopt's "pending" gate never resolves (editingLocked
        // stays stuck true) unless a subsequent GET's versionId actually
        // moves past what the read-store held when each adopt started.
        docGetCount++;
        return docReadResponse({ content, versionId: docGetCount === 1 ? "V0" : `V${docGetCount - 1}` });
      }
      return mswFetch(...baseRoutes(ws, [docPath]))(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const editor = getPmEditor(document);
    // Pending edit in the FIRST paragraph — a doc-changing PM transaction in
    // suggest mode is itself enough to trigger the flush-trigger plugin's
    // cursor-leave check against whatever the editor's OWN post-insertion
    // selection resolves to in this harness (`insertContentAt` doesn't
    // reliably keep the caret "inside" the newly-marked region the way real
    // typing would) — so this one insertion is expected to self-flush before
    // the popup interaction below even starts. That's fine: the ordering
    // assertion below only cares that IT lands before the popup's own POST.
    const insertAt = findPmPos(editor.state.doc, "paragraph text.");
    act(() => {
      editor.commands.insertContentAt(insertAt, "PENDING ");
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });

    // Clean selection in the SECOND (unrelated) paragraph — no overlap with
    // the pending region above.
    const quote = "Second";
    await selectPm(editor, findPmPos(editor.state.doc, quote), findPmPos(editor.state.doc, quote) + quote.length);
    await waitFor(() => {
      expect(
        within(readSelectionMenu()).getByRole("button", { name: "Suggest edit" }).getAttribute("aria-disabled")
      ).toBeNull();
    });
    await act(async () => {
      fireEvent.click(within(readSelectionMenu()).getByRole("button", { name: "Suggest edit" }));
    });
    const composer = await screen.findByRole("form", { name: "Add suggestion" });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Suggested text" }), {
        target: { value: "Third" },
      });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Suggest replacement" }));
    });

    await waitFor(() => {
      expect(postCalls.length).toBeGreaterThanOrEqual(2);
    });
    await waitFor(() => {
      expect(screen.queryByRole("form", { name: "Add suggestion" })).toBeNull();
    });
    // The pending region's own flush POST(s) — a full re-projection can
    // re-snapshot and re-drain the SAME still-live region more than once
    // (its marks are never wiped until an actual re-projection lands, per
    // pm-suggest-flush.ts's own module doc comment) — all land BEFORE the
    // popup's own suggestion (anchored to "Second"), which is always LAST:
    // `handleSubmitSuggestion` awaits `flushPendingSuggestionsAndWait()`
    // before ever calling `submitSuggestion` for its own op.
    const last = postCalls[postCalls.length - 1]!;
    expect(last.anchor?.quote).toBe(quote);
    expect(last.payload).toMatchObject({ op: "replace", replacement: "Third" });
    for (const call of postCalls.slice(0, -1)) {
      expect(call.anchor?.quote).not.toBe(quote);
    }
  });
});

// ---------------------------------------------------------------------------
// 5. Degraded selections
// ---------------------------------------------------------------------------

describe("PM selection popup: degraded selections", () => {
  it("a selection crossing two blocks disables Suggest AND Comment with 'Select within a single block'", async () => {
    const content = "# Doc\n\nFirst paragraph.\n\nSecond paragraph.\n";
    await openSuggestDoc("multiblock1", content);

    const editor = getPmEditor(document);
    const from = findPmPos(editor.state.doc, "First");
    const to = findPmPos(editor.state.doc, "Second") + "Second".length;
    await selectPm(editor, from, to);

    const menu = readSelectionMenu();
    const suggestBtn = within(menu).getByRole("button", { name: "Suggest edit" });
    const commentBtn = within(menu).getByRole("button", { name: "Comment on this selection" });
    expect(suggestBtn.getAttribute("aria-disabled")).toBe("true");
    expect(suggestBtn.getAttribute("title")).toBe("Select within a single block");
    expect(commentBtn.getAttribute("aria-disabled")).toBe("true");
    expect(commentBtn.getAttribute("title")).toBe("Select within a single block");
    expect(selectionCaption()).toBe("Suggest needs a selection inside a single paragraph or list item.");
  });

  it("a selection overlapping the user's own pending edit disables Suggest AND Comment with 'Finish or move past your pending edit first'", async () => {
    const content = "# Doc\n\nHello world.\n";
    await openSuggestDoc("pendingsel1", content);

    const editor = getPmEditor(document);
    const insertAt = findPmPos(editor.state.doc, "world");
    act(() => {
      editor.commands.insertContentAt(insertAt, "TYPED ");
      editor.commands.setTextSelection(insertAt + "TYPED ".length);
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });

    // Select a range that overlaps the just-inserted pending text.
    const from = findPmPos(editor.state.doc, "Hello");
    const to = findPmPos(editor.state.doc, "world") + "world".length;
    await selectPm(editor, from, to);

    const menu = readSelectionMenu();
    const suggestBtn = within(menu).getByRole("button", { name: "Suggest edit" });
    const commentBtn = within(menu).getByRole("button", { name: "Comment on this selection" });
    expect(suggestBtn.getAttribute("aria-disabled")).toBe("true");
    expect(suggestBtn.getAttribute("title")).toBe("Finish or move past your pending edit first");
    expect(commentBtn.getAttribute("aria-disabled")).toBe("true");
    expect(commentBtn.getAttribute("title")).toBe("Finish or move past your pending edit first");
    // Already a sentence about what to do next — printed verbatim.
    expect(selectionCaption()).toBe("Finish or move past your pending edit first");
  });

  it("a selection touching a comment marker chip disables Suggest ('Selection touches a comment marker') but Comment falls back to the containing block", async () => {
    const CHIP_MARKER = '<!--@draftmesh{"type":"comment","id":"c-chip-1","payload":{"text":"hi"}}-->';
    const content = `# Doc\n\nHello ${CHIP_MARKER} world.\n`;
    const chipMarker: Annotation = {
      type: "comment",
      id: "c-chip-1",
      author: "alice",
      status: "open",
      replies: [],
      payload: { text: "hi" },
      spliceByteOffset: content.indexOf("<!--"),
    };
    await openSuggestDoc("chipsel1", content, [chipMarker]);

    const editor = getPmEditor(document);
    const from = findPmPos(editor.state.doc, "Hello");
    const chipPos = findChipPos(editor.state.doc);
    await selectPm(editor, from, chipPos + 1);

    const menu = readSelectionMenu();
    const suggestBtn = within(menu).getByRole("button", { name: "Suggest edit" });
    const commentBtn = within(menu).getByRole("button", { name: "Comment on this selection" });
    expect(suggestBtn.getAttribute("aria-disabled")).toBe("true");
    expect(suggestBtn.getAttribute("title")).toBe("Selection touches a comment marker");
    expect(commentBtn.getAttribute("aria-disabled")).toBeNull();
    // One caption for the row: the first blocked verb in render order.
    expect(selectionCaption()).toBe("Suggest can't start inside another comment's text.");

    await act(async () => {
      fireEvent.click(commentBtn);
    });
    const composer = await screen.findByRole("form", { name: "Add comment" });
    // Block-anchor fallback: the quote is the containing block's own text
    // (mirrors annotation-controller.ts's anchorFromBlockRange semantics),
    // not the fine-grained selection.
    expect(within(composer).getByText(/On: /).textContent).toContain("Hello");
  });
});
