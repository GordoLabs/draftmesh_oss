// @vitest-environment jsdom
//
// STORY-008: continuous PM<->CM6 sync in "edit" mode.
//
//   1. PM -> CM6 (continuous): every PM doc-changing transaction serializes
//      and adopts into the hidden CM6 buffer, running through CM6's own
//      updateListener -> the EXISTING autosave/dirty pipeline (covered by the
//      edit-mode variant added to document-view-autosave.test.tsx).
//   2. No echo: PM's own edit must NOT re-parse the live PM editor (cursor
//      stability). #1461 U5.2: there is no CM6 -> PM mirror left to echo.
//   3. External adopts: a GENUINELY external change (this file simulates the
//      real `workspace.file.changed` -> WebSocket ->
//      `docReadStore.silentRefresh` path connection-screens.tsx drives,
//      exactly like shell-sync-conflict-wiring.test.tsx's WS harness)
//      re-projects the live PM editor directly (#1461 U5.2:
//      `PmEditorHandle.adopt`, no longer a CM6 -> `pmSource` mirror). So does
//      a marker op's adopt, in Read, Suggest and Edit alike.
//   4. Adopt-vs-unsaved-edits (Fixed design #4, DECIDED): the pre-existing
//      `if (dirty || markerAdopt.editingLocked) return;` gate in
//      document-view.tsx's external-file-change effect already defers an
//      external adopt while the buffer is dirty — edit mode reuses this gate
//      unchanged rather than duplicating it. The story AC's LITERAL scenario
//      ("accept/reject a suggestion while an unsaved edit exists") is
//      therefore unreachable by construction: `annotatingDisabled` (which
//      gates the Accept/Reject affordances in the aside list, independent of
//      `mode`) is ALSO gated on `dirty`, so there is no UI path to submit a
//      marker op against a dirty buffer in the first place. Cases 3 and 4
//      below are the enforced equivalent: 3 proves a real external adopt is
//      deferred (not dropped, not clobbering) while dirty; 4 proves the
//      Accept/Reject affordances themselves are unavailable while dirty, in
//      edit mode, exactly as they already are in every other mode.
//
// Harness mirrors document-view-edit-mode.test.tsx (App-level render/PM
// polyfills/openDocInEditMode) plus shell-sync-conflict-wiring.test.tsx's
// FakeWebSocket (patched onto globalThis.WebSocket so
// ProtectedShell's eventSubscriptionStore picks it up) for pushing a real
// `workspace.file.changed` frame.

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
import type { Annotation, DaemonEvent } from "@draftmesh/contracts";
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
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { getDocString, getPmEditor, pmTypeText, tryGetPmHandle } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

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
// FakeWebSocket — minimal controllable WebSocket substitute (copied verbatim
// from shell-sync-conflict-wiring.test.tsx, which this file otherwise
// doesn't share a module with).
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
    this.protocols = Array.isArray(protocols)
      ? protocols
      : protocols !== undefined
      ? [protocols]
      : [];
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

  simulateClose(): void {
    this.readyState = 3; // CLOSED
    this.onclose?.({} as CloseEvent);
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

let originalWebSocket: typeof WebSocket | undefined;

beforeEach(() => {
  FakeWebSocket.instances = [];
  originalWebSocket = (globalThis as Record<string, unknown>)["WebSocket"] as
    | typeof WebSocket
    | undefined;
  (globalThis as Record<string, unknown>)["WebSocket"] =
    FakeWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
  cleanup();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
  FakeWebSocket.instances = [];
  if (originalWebSocket === undefined) {
    delete (globalThis as Record<string, unknown>)["WebSocket"];
  } else {
    (globalThis as Record<string, unknown>)["WebSocket"] = originalWebSocket;
  }
});

// ---------------------------------------------------------------------------
// Render / navigation helpers (mirrors document-view-edit-mode.test.tsx)
// ---------------------------------------------------------------------------

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSADPT${tag.padEnd(18, "0").slice(0, 18).toUpperCase()}`,
    path: `/Users/adopt/${tag}`,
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
    await act(async () => {
      fireEvent.click(toggle);
    });
  }
}

/** Open `docPath` in a fresh single-doc workspace, using `docHandlers` for the
 *  doc's own GET/PUT/etc (keyed against the freshly-minted ws — the caller
 *  can't know the ws id up front), then switch to Editing and wait for PM to
 *  mount. Returns the ws + WS socket so the caller can push
 *  `workspace.file.changed` frames for this exact ws/path. */
async function openDocInEditMode(
  tag: string,
  docPath: string,
  docHandlers: Partial<Record<"GET" | "PUT", () => Response | Promise<Response>>>
): Promise<{ ws: ReturnType<typeof wsSummary>; socket: FakeWebSocket }> {
  const ws = makeWs(tag);
  const docUrl = `*/v1/workspaces/${ws.ws}/docs/${docPath}`;
  const routes: RouteMap = [
    ...(docHandlers.GET !== undefined ? [http.get(docUrl, docHandlers.GET)] : []),
    ...(docHandlers.PUT !== undefined ? [http.put(docUrl, docHandlers.PUT)] : []),
    ...baseRoutes(ws, [docPath]),
  ];
  await renderAndSettle(storeWith(mswFetch(...routes)));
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

  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });

  await flushOpen();
  const socket = lastSocket();
  socket.simulateOpen();

  return { ws, socket };
}

/** Push a `workspace.file.changed` frame for `ws`/`path` and let the resulting
 *  `docReadStore.silentRefresh()` fetch settle. */
async function pushFileChanged(
  socket: FakeWebSocket,
  ws: string,
  path: string
): Promise<void> {
  const event: DaemonEvent = { type: "workspace.file.changed", ws, path };
  await act(async () => {
    socket.pushFrame(JSON.stringify(event));
    // Drain the async silentRefresh() fetch + its follow-on state updates.
    await new Promise<void>((r) => setTimeout(r, 20));
  });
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

// ---------------------------------------------------------------------------
// 1. Clean-buffer external adopt: a real external change lands in PM.
// ---------------------------------------------------------------------------

describe("STORY-008: a clean-buffer external adopt re-projects into PM", () => {
  it("a workspace.file.changed refresh replaces the CM6 buffer AND re-parses the live PM editor", async () => {
    const docPath = "doc.md";
    const ORIGINAL = "# Doc\n\nOriginal paragraph one.\n\nOriginal paragraph two.\n";
    const EXTERNAL = "# Doc\n\nUpdated paragraph one.\n\nOriginal paragraph two.\n";
    let getCount = 0;

    const { ws, socket } = await openDocInEditMode("clean1", docPath, {
      GET: () => {
        getCount += 1;
        return getCount === 1
          ? docReadResponse({ content: ORIGINAL, versionId: "V0" })
          : docReadResponse({ content: EXTERNAL, versionId: "V1" });
      },
    });

    await pushFileChanged(socket, ws.ws, docPath);

    const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
    await waitFor(() => {
      expect(pmRoot.textContent ?? "").toContain("Updated paragraph one.");
    });
    expect(pmRoot.textContent ?? "").not.toContain("Original paragraph one.");

    // The document the editor stands for is exactly the canonical bytes.
    expect(getDocString()).toBe(EXTERNAL);
  });
});

// ---------------------------------------------------------------------------
// 2. No echo: PM's own edit must NOT re-parse the live editor.
//
// Chosen observable: a dispatch counter on the live PM view, not selection —
// a same-content full-doc `replaceWith` happens to leave `selection.from`
// unchanged too, so selection position alone does NOT distinguish "no
// re-parse happened" from "a harmless-looking re-parse happened". The single
// `insertContentAt` below must be the ONLY transaction the live view sees.
// (Before #1461 U5.2 an echo gate held a CM6 -> PM mirror back here; the
// mirror is deleted, and this pins that nothing replaced it.)
// ---------------------------------------------------------------------------

describe("STORY-008: PM's own edits never re-parse themselves", () => {
  it("a single PM insertion produces exactly one dispatch to the live view — no secondary re-parse", async () => {
    const docPath = "doc.md";
    const FIXTURE = "# Doc\n\nFirst plain paragraph alpha.\n\nSecond plain paragraph beta.\n";

    await openDocInEditMode("echo1", docPath, {
      GET: () => docReadResponse({ content: FIXTURE, versionId: "V0" }),
    });

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "alpha.");

    let dispatchCount = 0;
    const originalDispatch = editor.view.dispatch.bind(editor.view);
    editor.view.dispatch = ((tr: Parameters<typeof originalDispatch>[0]) => {
      dispatchCount += 1;
      return originalDispatch(tr);
    }) as typeof editor.view.dispatch;

    act(() => {
      editor.commands.insertContentAt(pos, "TYPED ");
    });

    // Let any cascade run to completion (it would complete synchronously
    // within the `act` above — this extra flush is cheap insurance against
    // that timing detail changing).
    await act(async () => {
      await Promise.resolve();
    });

    expect(dispatchCount).toBe(1);

    // The edit DID land — this isn't "nothing happened".
    expect(getDocString()).toContain("TYPED alpha.");
  });
});

// ---------------------------------------------------------------------------
// 3. Deferred adopt with unsaved edits: the invariant test. An external
//    change that arrives while the PM buffer is dirty must be deferred, not
//    dropped and not clobbering.
// ---------------------------------------------------------------------------

describe("STORY-008: an external adopt while the PM buffer is dirty is deferred, not applied", () => {
  it("the user's unsaved PM edit survives a workspace.file.changed refresh that arrives mid-edit", async () => {
    const docPath = "doc.md";
    const ORIGINAL = "# Doc\n\nOriginal paragraph one.\n\nOriginal paragraph two.\n";
    const EXTERNAL = "# Doc\n\nUpdated paragraph one.\n\nOriginal paragraph two.\n";
    let getCount = 0;

    const { ws, socket } = await openDocInEditMode("dirty1", docPath, {
      GET: () => {
        getCount += 1;
        return getCount === 1
          ? docReadResponse({ content: ORIGINAL, versionId: "V0" })
          : docReadResponse({ content: EXTERNAL, versionId: "V1" });
      },
    });

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "Original paragraph one.");
    act(() => {
      editor.commands.insertContentAt(pos, "MY UNSAVED EDIT ");
    });

    // Sanity: the buffer is genuinely dirty before the external change arrives.
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Edited"))).toBe(true);
    });

    await pushFileChanged(socket, ws.ws, docPath);

    // The external change must NOT have landed — the user's edit is preserved
    // (the file-header invariant: unsaved edits are NEVER discarded) and the
    // external bytes are nowhere to be seen (deferred, not silently merged).
    const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
    expect(pmRoot.textContent ?? "").toContain("MY UNSAVED EDIT");
    expect(pmRoot.textContent ?? "").not.toContain("Updated paragraph one.");
    expect(getDocString()).not.toBe(EXTERNAL);
    expect(getDocString()).toContain("MY UNSAVED EDIT");
  });
});

// ---------------------------------------------------------------------------
// 4. Marker ops disabled while dirty in edit mode — the belt for the story
//    AC's literal scenario, which the dirty gate (case 3, and
//    annotatingDisabled below) makes unreachable in practice.
// ---------------------------------------------------------------------------

describe("STORY-008: Accept/Reject affordances are unavailable while the PM buffer is dirty", () => {
  it("Accept suggestion / Reject suggestion are absent from the aside list while an unsaved PM edit exists", async () => {
    const docPath = "doc.md";
    const CONTENT = "# Doc\n\nship by Q3\n\nOther content.\n";
    const suggestion: Annotation = {
      type: "suggestion",
      id: "s-1",
      author: "alice",
      status: "open",
      replies: [],
      anchor: "ship by Q3",
      payload: { op: "replace", replacement: "ship by Q4" },
      spliceByteOffset: CONTENT.indexOf("ship by Q3"),
    };

    await openDocInEditMode("dirtyops1", docPath, {
      GET: () => docReadResponse({ content: CONTENT, markers: [suggestion], versionId: "V0" }),
    });

    await expandCommentsPanel();

    // Clean buffer: Accept/Reject ARE available. #762 put both on the card
    // (Accept primary, Reject secondary) and took Reject out of the "⋯" —
    // the affordance moved, the gate under test did not.
    const chip = () => document.querySelector("[data-dm-marker-id='s-1']") as HTMLElement;
    const openChipMenu = (): HTMLElement => {
      fireEvent.click(within(chip()).getByRole("button", { name: "Thread actions" }));
      return within(chip()).getByRole("menu", { name: "Thread actions" });
    };
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).not.toBeNull();
    expect(within(chip()).queryByRole("button", { name: "Reject suggestion" })).not.toBeNull();
    // …and the "⋯" never duplicates it.
    expect(
      within(openChipMenu()).queryByRole("menuitem", { name: "Reject suggestion" })
    ).toBeNull();
    // Shut it again so the dirty-state assertions below re-open a fresh menu.
    fireEvent.keyDown(within(chip()).getByRole("menu", { name: "Thread actions" }), {
      key: "Escape",
    });

    // Dirty the PM buffer.
    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "Other content.");
    act(() => {
      editor.commands.insertContentAt(pos, "EDIT ");
    });
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((s) => s.textContent?.includes("Edited"))).toBe(true);
    });

    // Now neither affordance is rendered at all (document-view.tsx wires
    // both onAccept/onReject to `!annotatingDisabled ? ... : undefined`,
    // and AnnotationChip only renders the button when the handler is
    // defined) — the literal story AC scenario ("accept while an unsaved
    // edit exists") has no UI path to even attempt it.
    expect(screen.queryByRole("button", { name: "Accept suggestion" })).toBeNull();
    // Neither the card nor its "⋯" carries a Reject. The card-button check is
    // the one that matters since #762 (the menu row no longer exists in any
    // state, so the menu check alone would pass vacuously); the clean-buffer
    // half above proves the button was there to lose.
    expect(within(chip()).queryByRole("button", { name: "Reject suggestion" })).toBeNull();
    expect(
      within(openChipMenu()).queryByRole("menuitem", { name: "Reject suggestion" })
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #1171: Reject's reason step in Editing mode. The card's Reject arms an
// inline step; its confirm PATCHes the (optional) reason. A step left armed
// when the buffer goes dirty vanishes with the handler — never a confirm
// that would fire against unsaved edits.
// ---------------------------------------------------------------------------

describe("#1171: Reject's reason step in Editing mode", () => {
  const docPath = "doc.md";
  const CONTENT = "# Doc\n\nship by Q3\n\nOther content.\n";
  const suggestion: Annotation = {
    type: "suggestion",
    id: "s-1",
    author: "alice",
    status: "open",
    replies: [],
    anchor: "ship by Q3",
    payload: { op: "replace", replacement: "ship by Q4" },
    spliceByteOffset: CONTENT.indexOf("ship by Q3"),
  };

  async function openWithPatchCapture(tag: string): Promise<unknown[]> {
    const patches: unknown[] = [];
    let getCount = 0;
    const ws = makeWs(tag);
    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${ws.ws}/docs/${docPath}/markers/${encodeURIComponent("s-1")}`, () => decisionResponse("V1", CONTENT)),
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
        getCount += 1;
        return getCount === 1
          ? docReadResponse({ content: CONTENT, markers: [suggestion], versionId: "V0" })
          : docReadResponse({ content: CONTENT, markers: [], versionId: "V1" });
      }),
      ...baseRoutes(ws, [docPath]),
    ];
    const baseFetch = mswFetch(...routes);
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "PATCH") {
        try { patches.push(JSON.parse(init?.body as string)); } catch { /* */ }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(
      () => {
        expect(document.querySelector(".ProseMirror")).not.toBeNull();
      },
      { timeout: 10_000 }
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    await expandCommentsPanel();
    return patches;
  }

  const chip = () => document.querySelector("[data-dm-marker-id='s-1']") as HTMLElement;

  it("arm → type a reason → confirm PATCHes {baseVersionId, action:'reject', reason}", async () => {
    const patches = await openWithPatchCapture("rejreason1");
    await act(async () => {
      fireEvent.click(within(chip()).getByRole("button", { name: "Reject suggestion" }));
    });
    expect(patches).toHaveLength(0);
    fireEvent.change(within(chip()).getByRole("textbox", { name: "Reason for rejecting (optional)" }), {
      target: { value: "Q3 is locked" },
    });
    await act(async () => {
      fireEvent.click(chip().querySelector("[data-dm-reject-confirm]") as HTMLElement);
    });
    await waitFor(() => {
      expect(patches.length).toBeGreaterThanOrEqual(1);
    });
    expect(patches[0]).toEqual({ baseVersionId: "V0", action: "reject", reason: "Q3 is locked" });
  });

  it("an armed step disappears when the PM buffer goes dirty, and nothing is sent", async () => {
    const patches = await openWithPatchCapture("rejreason2");
    await act(async () => {
      fireEvent.click(within(chip()).getByRole("button", { name: "Reject suggestion" }));
    });
    expect(chip().querySelector("[data-dm-reject-reason-form]")).not.toBeNull();

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "Other content.");
    act(() => {
      editor.commands.insertContentAt(pos, "EDIT ");
    });
    await waitFor(() => {
      const statuses = screen.getAllByRole("status");
      expect(statuses.some((st) => st.textContent?.includes("Edited"))).toBe(true);
    });
    expect(chip().querySelector("[data-dm-reject-reason-form]")).toBeNull();
    expect(chip().querySelector("[data-dm-reject-confirm]")).toBeNull();
    expect(patches).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Lock during marker op: while a suggestion decision is posting/adopting
// (`markerAdopt.editingLocked`), the live PM editor goes non-editable and the
// locked-status announcement renders — same window EditorSurface's `readOnly`
// already covers for the CM6 surface. Holds the decision PATCH pending
// indefinitely (same deterministic held-promise pattern as
// document-view-annotate-edges.test.tsx's "global busy lock" test) rather
// than falling back to a simulated seam — the harness CAN hold this state
// deterministically.
// ---------------------------------------------------------------------------

describe("STORY-008: PM locks (non-editable) while a marker op is posting/adopting, with a status announcement", () => {
  it("PM is contenteditable=false and announces the pause while an Accept decision is in flight; both clear once it resolves", async () => {
    const docPath = "doc.md";
    const CONTENT = "# Doc\n\nship by Q3\n\nOther content.\n";
    const suggestion: Annotation = {
      type: "suggestion",
      id: "s-1",
      author: "alice",
      status: "open",
      replies: [],
      anchor: "ship by Q3",
      payload: { op: "replace", replacement: "ship by Q4" },
      spliceByteOffset: CONTENT.indexOf("ship by Q3"),
    };

    let resolveDecision!: (r: Response) => void;
    const decisionPromise = new Promise<Response>((res) => {
      resolveDecision = res;
    });
    const ACCEPTED_CONTENT = "# Doc\n\nship by Q4\n\nOther content.\n";
    let getCount = 0;

    const ws = makeWs("lock1");
    const routes: RouteMap = [
      http.patch(`*/v1/workspaces/${ws.ws}/docs/${docPath}/markers/${encodeURIComponent("s-1")}`, () => decisionPromise),
      // The adopt state machine (use-marker-op-adopt.ts) only leaves
      // "pending" once the read-store's re-fetched versionId has actually
      // moved past the pre-op base — so the follow-up GET after the
      // decision resolves MUST return a new versionId/content, or
      // `editingLocked` stays true forever (the pre-op GET keeps repeating V0).
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
        getCount += 1;
        return getCount === 1
          ? docReadResponse({ content: CONTENT, markers: [suggestion], versionId: "V0" })
          : docReadResponse({ content: ACCEPTED_CONTENT, markers: [], versionId: "V1" });
      }),
      ...baseRoutes(ws, [docPath]),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    await expandCommentsPanel();

    // Two-step confirm (P1-4/P1-5): Accept, then Confirm accept — the PATCH
    // fires on the second click and is held pending by `decisionPromise`.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Accept suggestion" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Confirm accept" }));
    });

    // While posting: PM is non-editable and the locked-status announcement renders.
    await waitFor(() => {
      const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
      expect(pmRoot.getAttribute("contenteditable")).toBe("false");
    });
    expect(
      screen.getByText(/Editing is paused while your last change is applied/)
    ).toBeTruthy();

    // Resolve the decision — the daemon's canonical bytes adopt into CM6 and
    // (via the CM6 -> PM external-adopt effect) re-project into PM.
    await act(async () => {
      resolveDecision(decisionResponse("V1", ACCEPTED_CONTENT));
      await new Promise<void>((r) => setTimeout(r, 20));
    });

    await waitFor(() => {
      const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
      expect(pmRoot.getAttribute("contenteditable")).toBe("true");
    });
    expect(
      screen.queryByText(/Editing is paused while your last change is applied/)
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// #1461 U5.2 (spec §7.3/7.4): every adopt re-projects ProseMirror directly —
// `PmEditorHandle.adopt`, no CM6 -> PM mirror — in Read, Suggest and Edit
// alike, and even when the bytes equal the last projected source.
// ---------------------------------------------------------------------------

type PmModeButton = "Read" | "Suggest" | "Edit";

/** Open `docPath` over `routes` (the caller declares the doc's own routes),
 *  switch to `modeButton` (Read is where a document opens) and open the
 *  events socket. */
async function openDocInMode(
  ws: ReturnType<typeof wsSummary>,
  docPath: string,
  routes: RouteMap,
  modeButton: PmModeButton
): Promise<FakeWebSocket> {
  await renderAndSettle(storeWith(mswFetch(...routes)));
  await pickWorkspace(ws);
  await openDocument(docPath);
  await waitFor(
    () => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    },
    { timeout: 10_000 }
  );
  if (modeButton !== "Read") fireEvent.click(screen.getByRole("button", { name: modeButton }));
  await waitFor(() => {
    expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe(
      modeButton === "Read" ? "view" : modeButton === "Suggest" ? "suggest" : "edit"
    );
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
  await flushOpen();
  const socket = lastSocket();
  socket.simulateOpen();
  return socket;
}

/** Accept suggestion `s-1` through the card's two-step confirm. */
async function acceptSuggestion(): Promise<void> {
  await expandCommentsPanel();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Accept suggestion" }));
  });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Confirm accept" }));
  });
}

describe("#1461 U5.2: adopts re-project ProseMirror directly, in every PM mode", () => {
  const docPath = "doc.md";
  const CONTENT = "# Doc\n\nship by Q3\n\nOther content.\n";
  const ACCEPTED = "# Doc\n\nship by Q4\n\nOther content.\n";
  const suggestion: Annotation = {
    type: "suggestion",
    id: "s-1",
    author: "alice",
    status: "open",
    replies: [],
    anchor: "ship by Q3",
    payload: { op: "replace", replacement: "ship by Q4" },
    spliceByteOffset: CONTENT.indexOf("ship by Q3"),
  };

  for (const modeButton of ["Read", "Suggest", "Edit"] as const) {
    it(`${modeButton}: an external (AT-35) adopt re-projects the mounted editor`, async () => {
      const ORIGINAL = "# Doc\n\nOriginal paragraph one.\n\nOriginal paragraph two.\n";
      const EXTERNAL = "# Doc\n\nUpdated paragraph one.\n\nOriginal paragraph two.\n";
      let getCount = 0;
      const ws = makeWs(`ext${modeButton}`);
      const socket = await openDocInMode(
        ws,
        docPath,
        [
          http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
            getCount += 1;
            return getCount === 1
              ? docReadResponse({ content: ORIGINAL, versionId: "V0" })
              : docReadResponse({ content: EXTERNAL, versionId: "V1" });
          }),
          ...baseRoutes(ws, [docPath]),
        ],
        modeButton
      );
      const editorBefore = getPmEditor(document);

      await pushFileChanged(socket, ws.ws, docPath);

      await waitFor(() => {
        expect(document.querySelector(".ProseMirror")?.textContent ?? "").toContain("Updated paragraph one.");
      });
      // The same mounted editor took it (no remount), and its projection is
      // now the adopted bytes.
      expect(getPmEditor(document)).toBe(editorBefore);
      expect(tryGetPmHandle()?.getParse().source).toBe(EXTERNAL);
      expect(getDocString()).toBe(EXTERNAL);
    });

    it(`${modeButton}: a marker-op adopt (Accept) re-projects the mounted editor`, async () => {
      let getCount = 0;
      const ws = makeWs(`mop${modeButton}`);
      await openDocInMode(
        ws,
        docPath,
        [
          http.patch(`*/v1/workspaces/${ws.ws}/docs/${docPath}/markers/${encodeURIComponent("s-1")}`, () => decisionResponse("V1", ACCEPTED)),
          http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
            getCount += 1;
            return getCount === 1
              ? docReadResponse({ content: CONTENT, markers: [suggestion], versionId: "V0" })
              : docReadResponse({ content: ACCEPTED, markers: [], versionId: "V1" });
          }),
          ...baseRoutes(ws, [docPath]),
        ],
        modeButton
      );
      const editorBefore = getPmEditor(document);

      await acceptSuggestion();

      await waitFor(() => {
        expect(document.querySelector(".ProseMirror")?.textContent ?? "").toContain("ship by Q4");
      });
      expect(getPmEditor(document)).toBe(editorBefore);
      expect(tryGetPmHandle()?.getParse().source).toBe(ACCEPTED);
      expect(getDocString()).toBe(ACCEPTED);
      // The adopt failure banner never showed: the bytes landed.
      expect(screen.queryByText(/Couldn.t (load|apply)/)).toBeNull();
    });
  }

  it("Edit: an adopt whose bytes equal the last projected source still re-projects after an edited-and-saved stretch", async () => {
    // The `source` prop path skips bytes equal to what it last projected, so
    // with the old CM6 -> PM mirror this adopt never reached PM: the seed was
    // CONTENT, the user's saved edit moved the document on, and the host's
    // canonical answer is CONTENT again — PM kept showing the edit while the
    // buffer and the disk said otherwise.
    let getCount = 0;
    const puts: string[] = [];
    const ws = makeWs("sameBytes");
    await openDocInMode(
      ws,
      docPath,
      [
        http.patch(`*/v1/workspaces/${ws.ws}/docs/${docPath}/markers/${encodeURIComponent("s-1")}`, () => decisionResponse("V2", CONTENT)),
        http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
          getCount += 1;
          return getCount === 1
            ? docReadResponse({ content: CONTENT, markers: [suggestion], versionId: "V0" })
            : docReadResponse({ content: CONTENT, markers: [], versionId: "V2" });
        }),
        http.put(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
          puts.push("put");
          return new Response(JSON.stringify({ versionId: "V1" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }),
        ...baseRoutes(ws, [docPath]),
      ],
      "Edit"
    );

    pmTypeText(" EDITED", { at: { after: "Other content." } });
    expect(getDocString()).toContain("Other content. EDITED");
    await act(async () => {
      fireEvent.keyDown(document, { key: "s", metaKey: true });
    });
    await waitFor(() => {
      expect(puts.length).toBe(1);
      expect(screen.getAllByRole("status").some((s) => (s.textContent ?? "").includes("Saved"))).toBe(true);
    });

    await acceptSuggestion();

    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent ?? "").not.toContain("EDITED");
    });
    expect(tryGetPmHandle()?.getParse().source).toBe(CONTENT);
    expect(getDocString()).toBe(CONTENT);
  });
});
