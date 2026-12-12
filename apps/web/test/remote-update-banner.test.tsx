// @vitest-environment jsdom
//
// PULL-002: dirty-editor "Updated in the cloud" banner — component
// integration over the real <App/> (ProtectedShell wiring included), driven
// by real workspace.file.changed WebSocket frames via a FakeWebSocket
// (mirrors shell-sync-conflict-wiring.test.tsx) and a scripted daemon fetch
// whose PUT semantics mirror apps/daemon/src/docs/write.ts (412 on a moved
// base).
//
// Pull-originated events are indistinguishable from local capture events by
// design: PULL-001's manager re-emits each pulled path as an ordinary
// workspace.file.changed. Issue #517's optional versionId is only a refresh
// hint and does not identify origin,
// so these tests ARE the pull-originated coverage: each pushed frame stands
// for the daemon's post-pull re-emission.
//
// Fake-timer caveat: same as document-view-autosave.test.tsx — connect/pick/
// open run under REAL timers (waitFor polls real intervals); fake timers are
// scoped tightly around debounce-dependent steps.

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
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView } from "./cm-test-utils";
import { getDocString, findDocSurface } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// jsdom polyfills (same set as document-view-autosave.test.tsx).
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
// FakeWebSocket (mirrors shell-sync-conflict-wiring.test.tsx)
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  readyState = 0;
  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
    if (/document-event-subscription-store/.test(new Error().stack ?? "")) documentSockets.add(this);
  }
  send(_data: string): void {}
  close(): void {}
  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }
  pushFrame(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }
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

// ---------------------------------------------------------------------------
// Fixed data + scripted daemon
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSPULL0020000000000AAA", path: "/Users/maya/pull-docs" });
const DOC_PATH = "plan.md";
const BASE_CONTENT = "# Plan\n\nline one\n\nline three\n";
const V0 = "V0";
const DIRTY_CONTENT = "# Plan\n\nline one EDITED LOCALLY\n\nline three\n";
const REMOTE_MERGED = "# Plan\n\nline one\n\nline three CHANGED IN CLOUD\n";

interface ScriptedDaemon {
  fetchFn: typeof fetch;
  /** Mutable "disk": what GET returns right now. */
  disk: { content: string; versionId: string };
  docGets: () => number;
  puts: Array<{ content?: string; baseVersionId?: string }>;
  /**
   * Next PUT outcome — only the outcomes the REAL daemon (docs/write.ts) can
   * produce: "accept" advances disk to the PUT bytes (base still valid);
   * "stale" 412s (the doc's bytes at HEAD moved since the base — which is BY
   * DEFINITION the case whenever the remote-update banner is showing, since
   * the banner only appears because a pull changed this doc on disk). There
   * is deliberately NO "merge" mode: write.ts has no write path that merges
   * a stale-based save, and a scripted daemon must never model semantics
   * the shipped one lacks.
   */
  putMode: { mode: "accept" | "stale" };
}

function scriptedDaemon(): ScriptedDaemon {
  let docGetCount = 0;
  const puts: Array<{ content?: string; baseVersionId?: string }> = [];
  const disk = { content: BASE_CONTENT, versionId: V0 };
  const putMode: { mode: "accept" | "stale" } = { mode: "accept" };

  const routed = mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
      docGetCount += 1;
      return docReadResponse({ content: disk.content, versionId: disk.versionId });
    }),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => {
      if (putMode.mode === "stale") return staleResponse();
      return docSaveResponse("V-SAVED");
    }),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
      docsPageResponse(
        [{ path: DOC_PATH, byteSize: 1024, modifiedAt: "2026-07-24T10:00:00.000Z" }],
        null
      )
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );

  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const req = input instanceof Request ? input : null;
    const method = ((req?.method ?? (init as RequestInit | undefined)?.method) ?? "GET").toUpperCase();
    if (method === "PUT") {
      const bodyText = req
        ? await req.clone().text()
        : String((init as RequestInit | undefined)?.body ?? "");
      let parsed: { content?: string; baseVersionId?: string } = {};
      try {
        parsed = JSON.parse(bodyText) as { content?: string; baseVersionId?: string };
      } catch {
        // keep {}
      }
      puts.push(parsed);
      // Accepted PUT advances the "disk" like the daemon's capture does.
      if (putMode.mode === "accept" && typeof parsed.content === "string") {
        disk.content = parsed.content;
        disk.versionId = "V-SAVED";
      }
    }
    return routed(input, init);
  });

  return { fetchFn, disk, docGets: () => docGetCount, puts, putMode };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
}

// ---------------------------------------------------------------------------
// Drive helpers (mirrors document-view-autosave.test.tsx)
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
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
      (item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName)
    );
    if (leaf === undefined) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

async function waitForEditor(): Promise<void> {
  await findDocSurface();
}

/** #1461 U5.2: the CM6 buffer is the live surface only in Code — Read,
 *  Suggest and Edit are the ProseMirror view, and nothing mirrors the hidden
 *  buffer into it any more — so this types in Code, switching there first
 *  through the overflow menu's "View markdown source" (synchronous: fireEvent
 *  runs in act, so it holds under fake timers too). */
async function typeIntoEditor(value: string): Promise<void> {
  if (document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator") !== "code") {
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));
    expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe("code");
  }
  const view = getCmView();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Open the events socket and push one workspace.file.changed for (ws, path). */
async function pushFileChanged(path: string, versionId?: string): Promise<void> {
  const socket = lastSocket();
  await act(async () => {
    if (socket.readyState !== 1) socket.simulateOpen();
    socket.pushFrame(
      JSON.stringify({
        type: "workspace.file.changed",
        ws: WS.ws,
        path,
        ...(versionId !== undefined ? { versionId } : {}),
      })
    );
  });
}

function queryBanner(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-dm-remote-update-banner]");
}

function queryIndicator(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-dm-remote-update-indicator]");
}

/** Full setup: render, pick, open, editor mounted. Returns the daemon script. */
async function setup(): Promise<ScriptedDaemon> {
  const daemon = scriptedDaemon();
  const store = storeWith(daemon.fetchFn);
  await renderAndSettle(store);
  await pickWorkspace();
  await openDocument(DOC_PATH);
  await waitForEditor();
  return daemon;
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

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
  vi.restoreAllMocks();
  vi.useRealTimers();
  FakeWebSocket.instances = [];
  if (originalWebSocket === undefined) {
    delete (globalThis as Record<string, unknown>)["WebSocket"];
  } else {
    (globalThis as Record<string, unknown>)["WebSocket"] = originalWebSocket;
  }
});

// ---------------------------------------------------------------------------
// AC 1: silent refresh preserved for clean views (pull-originated event)
// ---------------------------------------------------------------------------

describe("PULL-002 AC1: clean view silently refreshes on a pull-originated workspace.file.changed", () => {
  it("no unsaved changes → the event re-reads the doc and the view shows the pulled content; no banner", async () => {
    const daemon = await setup();
    expect(daemon.docGets()).toBe(1);

    // The daemon pulled: disk now holds the remote change, and the manager
    // re-emitted workspace.file.changed for the pulled path (PULL-001).
    daemon.disk.content = REMOTE_MERGED;
    daemon.disk.versionId = "V-REMOTE";
    await pushFileChanged(DOC_PATH);

    await waitFor(() => {
      expect(daemon.docGets()).toBe(2); // silentRefresh re-read
      // #1461 U5.3: the doc is open in Read, whose surface (the PM editor)
      // takes the pulled bytes; the hidden CM6 buffer is no longer fed.
      expect(getDocString()).toBe(REMOTE_MERGED);
    });
    expect(queryBanner()).toBeNull();
    expect(queryIndicator()).toBeNull();
  });

  it("#517: skips an event for the exact version already loaded", async () => {
    const daemon = await setup();
    const getsBefore = daemon.docGets();

    await pushFileChanged(DOC_PATH, V0);
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    });

    expect(daemon.docGets()).toBe(getsBefore);
  });

  it("#517: coalesces a clean burst into one open-document GET", async () => {
    const daemon = await setup();
    const getsBefore = daemon.docGets();
    daemon.disk.content = REMOTE_MERGED;
    daemon.disk.versionId = "V-REMOTE";

    await pushFileChanged(DOC_PATH, "V-REMOTE-1");
    await pushFileChanged(DOC_PATH, "V-REMOTE-2");
    await pushFileChanged(DOC_PATH);

    await waitFor(() => expect(daemon.docGets()).toBe(getsBefore + 1));
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
    });
    expect(daemon.docGets()).toBe(getsBefore + 1);
  });
});

// ---------------------------------------------------------------------------
// AC 2: dirty editor gets the banner, not a content swap
// ---------------------------------------------------------------------------

describe("PULL-002 AC2: dirty editor defers the refresh behind the banner", () => {
  it("unsaved changes (auto-save not settled) + event → banner appears, buffer identical, NO silent refresh", async () => {
    const daemon = await setup();

    vi.useFakeTimers(); // hold the auto-save debounce open
    await typeIntoEditor(DIRTY_CONTENT);
    expect(daemon.puts.length).toBe(0); // still inside the debounce window — dirty & unsaved

    const getsBefore = daemon.docGets();
    daemon.disk.content = REMOTE_MERGED;
    daemon.disk.versionId = "V-REMOTE";
    await pushFileChanged(DOC_PATH);

    // Banner rendered; the buffer is untouched; no re-read was issued.
    expect(queryBanner()).not.toBeNull();
    expect(queryBanner()?.textContent).toContain("updated in the cloud");
    expect(getCmView().state.doc.toString()).toBe(DIRTY_CONTENT);
    expect(daemon.docGets()).toBe(getsBefore);
  });
});

// ---------------------------------------------------------------------------
// AC 3 (renegotiated 2026-07-24): Update forces the save; because the pull
// moved this doc's base on disk (the very condition that raised the banner),
// the real daemon's write path ALWAYS answers 412 precondition_failed — so
// Update's blessed journey is the handoff to the existing WEB-004 reconcile
// flow, with the remote change reachable via "View latest" and the local
// edit via "Save my version"/history. The original Then-clause ("view shows
// both the local edit and the remote change") modeled a daemon-side merge
// write mode that does not exist in docs/write.ts — see the story's
// renegotiation note.
// ---------------------------------------------------------------------------

describe("PULL-002 AC3: Update forces the save and hands off to the reconcile flow", () => {
  it("Update → forced immediate save of the in-flight buffer → 412 → reconcile flow; the remote change is reachable via View latest", async () => {
    const daemon = await setup();

    vi.useFakeTimers();
    await typeIntoEditor(DIRTY_CONTENT);

    daemon.disk.content = REMOTE_MERGED;
    daemon.disk.versionId = "V-REMOTE";
    await pushFileChanged(DOC_PATH);
    expect(queryBanner()).not.toBeNull();

    // Real write.ts semantics: the pull changed this doc's bytes at HEAD, so
    // a save pinned to the pre-pull base is precondition_failed — always.
    daemon.putMode.mode = "stale";
    const updateBtn = within(queryBanner() as HTMLElement).getByRole("button", { name: "Update" });
    await act(async () => {
      fireEvent.click(updateBtn);
    });

    // Forced save fired immediately (no debounce wait) with the buffer bytes
    // against the buffer's own pinned base.
    expect(daemon.puts.length).toBe(1);
    expect(daemon.puts[0]).toMatchObject({ content: DIRTY_CONTENT, baseVersionId: V0 });

    await advance(0); // let the stale follow-up "latest" fetch settle

    // The EXISTING reconcile flow owns the surface now; the remote-update
    // banner is superseded and the buffer is untouched.
    expect(queryBanner()).toBeNull();
    expect(getCmView().state.doc.toString()).toBe(DIRTY_CONTENT);

    // The remote change is reachable: View latest shows the pulled disk
    // content in the read-only overlay while the edit buffer stays intact.
    const viewLatestBtn = screen.getByRole("button", { name: "View latest" });
    await act(async () => {
      fireEvent.click(viewLatestBtn);
    });
    expect(document.body.textContent ?? "").toContain("line three CHANGED IN CLOUD");
    expect(getCmView().state.doc.toString()).toBe(DIRTY_CONTENT);
  });
});

// ---------------------------------------------------------------------------
// AC 4: dismissed banner → indicator; deferred refresh runs when clean
// ---------------------------------------------------------------------------

describe("PULL-002 AC4: dismissed banner resolves itself when the editor goes clean", () => {
  it("Dismiss collapses to the indicator; when auto-save settles the deferred refresh runs and the indicator clears", async () => {
    const daemon = await setup();

    vi.useFakeTimers();
    await typeIntoEditor(DIRTY_CONTENT);

    daemon.disk.content = REMOTE_MERGED;
    daemon.disk.versionId = "V-REMOTE";
    await pushFileChanged(DOC_PATH);
    expect(queryBanner()).not.toBeNull();

    // Dismiss → banner collapses to the persistent indicator.
    const dismissBtn = within(queryBanner() as HTMLElement).getByRole("button", { name: "Dismiss" });
    await act(async () => {
      fireEvent.click(dismissBtn);
    });
    expect(queryBanner()).toBeNull();
    expect(queryIndicator()).not.toBeNull();
    expect(queryIndicator()?.textContent).toContain("Updated in the cloud");

    // Keep working… then the idle debounce fires, the save settles, the
    // editor goes clean → deferred refresh auto-runs, indicator clears, and
    // the view shows the refreshed disk content (post-save disk per the
    // scripted daemon's accept semantics).
    const getsBefore = daemon.docGets();
    await advance(1500);
    expect(daemon.puts.length).toBe(1);
    await advance(0);
    expect(queryIndicator()).toBeNull();
    expect(queryBanner()).toBeNull();
    expect(daemon.docGets()).toBe(getsBefore + 1);
  });
});

// ---------------------------------------------------------------------------
// AC 5: overlap falls through to existing machinery (412-stale flow)
// ---------------------------------------------------------------------------

describe("PULL-002 AC5: a save landing on a moved base routes to the existing 412-stale flow", () => {
  it("Update → 412 → WEB-004 conflict banner takes over (View latest / Save my version), buffer kept, no new dialog", async () => {
    const daemon = await setup();

    vi.useFakeTimers();
    await typeIntoEditor(DIRTY_CONTENT);

    daemon.disk.content = REMOTE_MERGED;
    daemon.disk.versionId = "V-REMOTE";
    await pushFileChanged(DOC_PATH);
    expect(queryBanner()).not.toBeNull();

    // Real write.ts semantics for a doc the pull changed: base bytes no
    // longer match HEAD bytes → 412 precondition_failed.
    daemon.putMode.mode = "stale";
    const updateBtn = within(queryBanner() as HTMLElement).getByRole("button", { name: "Update" });
    await act(async () => {
      fireEvent.click(updateBtn);
    });
    await advance(0); // let the stale follow-up "latest" fetch settle

    // The EXISTING stale flow owns the surface now: conflict banner with the
    // reconcile affordances; the remote-update banner is superseded.
    expect(queryBanner()).toBeNull();
    expect(screen.getByRole("button", { name: "View latest" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Save my version" })).toBeTruthy();

    // Zero silent data loss: the user's buffer is untouched, and the losing
    // remote version is reachable (the latest fetch holds the merged disk).
    expect(getCmView().state.doc.toString()).toBe(DIRTY_CONTENT);
  });
});

// ---------------------------------------------------------------------------
// AC 6: banner never fires for other docs
// ---------------------------------------------------------------------------

describe("PULL-002 AC6: banner never fires for other docs", () => {
  it("doc A dirty, doc B changed remotely → no banner on A, A's buffer untouched, no refresh issued", async () => {
    const daemon = await setup();

    vi.useFakeTimers();
    await typeIntoEditor(DIRTY_CONTENT);

    const getsBefore = daemon.docGets();
    await pushFileChanged("other.md");

    expect(queryBanner()).toBeNull();
    expect(queryIndicator()).toBeNull();
    expect(getCmView().state.doc.toString()).toBe(DIRTY_CONTENT);
    // B is not the open doc → no re-read of anything was triggered.
    expect(daemon.docGets()).toBe(getsBefore);
  });
});

// ---------------------------------------------------------------------------
// Issue #518: a socket RECONNECT over unsaved edits is deferred QUIETLY
// ---------------------------------------------------------------------------

describe("#518: a reconnect over a dirty editor defers quietly and refreshes once clean", () => {
  it("no banner on the reconnect; a change made during the gap still arrives when the user reverts instead of saving", async () => {
    const daemon = await setup();
    const first = lastSocket();
    await act(async () => {
      first.simulateOpen();
    });

    vi.useFakeTimers(); // hold the auto-save debounce open
    await typeIntoEditor(DIRTY_CONTENT);
    expect(daemon.puts.length).toBe(0);
    const getsBefore = daemon.docGets();

    // A collaborator saves while the socket is down: the file.changed frame
    // for it is lost with the connection.
    daemon.disk.content = REMOTE_MERGED;
    daemon.disk.versionId = "V-REMOTE";
    await act(async () => {
      first.readyState = 3;
      first.onclose?.({} as CloseEvent);
    });
    await advance(1_000); // past the first jittered backoff step
    const second = lastSocket();
    expect(second).not.toBe(first);
    await act(async () => {
      second.simulateOpen(); // isReconnect → the shell's reconnect catch-up
    });

    // A reconnect is no evidence the doc changed: no banner, no indicator,
    // no refresh over the unsaved edits.
    expect(queryBanner()).toBeNull();
    expect(queryIndicator()).toBeNull();
    expect(daemon.docGets()).toBe(getsBefore);
    expect(getCmView().state.doc.toString()).toBe(DIRTY_CONTENT);

    // The user reverts instead of saving — nothing to save, and no event will
    // ever come for the change lost in the gap. The quiet deferral refreshes.
    await typeIntoEditor(BASE_CONTENT);
    vi.useRealTimers();
    await waitFor(() => {
      expect(daemon.docGets()).toBe(getsBefore + 1);
      expect(getCmView().state.doc.toString()).toBe(REMOTE_MERGED);
    });
    expect(queryBanner()).toBeNull();
    expect(daemon.puts.length).toBe(0);
  });
});
