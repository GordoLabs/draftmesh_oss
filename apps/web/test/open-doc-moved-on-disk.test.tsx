// @vitest-environment jsdom
//
// Issue #602 — renaming (or moving, or deleting) the OPEN `.md` on disk left
// the document area on a bare "Not found" with no button: the daemon's
// `workspace.file.changed` for the old path triggers a silent refresh, the
// read 404s, and DocumentErrorView rendered the envelope verbatim. The address
// bar kept the dead `?doc=`, so a reload landed on the same dead end.
//
// Driven through the real App + a FakeWebSocket (the files-tree-relist.test
// harness). Each test uses its OWN workspace id: docs-cache.ts persists the
// drained list under the workspace id. Doc routes are exact paths (mswFetch),
// and read counts filter the spy by the exact doc pathname — never a total.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DocListItem, WorkspaceSummary } from "@draftmesh/contracts";
import { DocumentView as EagerDocumentView } from "../src/ui/document-view";
import { App } from "../src/App";
import type { WorkspacesStore } from "../src/workspaces/workspaces-store";
import { createConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  notFoundResponse,
  serverErrorResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

// #666 lazy-loads DocumentView. React 19/jsdom can leave an update-time lazy
// boundary on its fallback even after Vite has resolved the chunk. Keep this
// shell/lifecycle suite on the real component while making only that chunk
// eager; every other React.lazy boundary retains production behavior.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    lazy: (loader: () => Promise<unknown>) => {
      return String(loader).includes("loadDocumentView") ? EagerDocumentView : actual.lazy(loader as never);
    },
  };
});

// Review round 3 (R3-2): capture the shell's workspaces store so a test can
// drive a NON-quiet load() (the cloud-download / sign-in path) directly. A
// pass-through: every other case gets the real store, unchanged.
const capturedWorkspacesStores = vi.hoisted(() => [] as WorkspacesStore[]);
vi.mock("../src/workspaces/workspaces-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/workspaces/workspaces-store")>();
  return {
    ...actual,
    createWorkspacesStore: (...args: Parameters<typeof actual.createWorkspacesStore>) => {
      const store = actual.createWorkspacesStore(...args);
      capturedWorkspacesStores.push(store);
      return store;
    },
  };
});

// Round 5: a seam over the shell's remote-update store so a test can make a
// reconnect DEFER the open document's re-read behind "unsaved edits"
// (`forceDirty` makes every registered dirty provider read dirty) and control
// when the deferred refresh runs (`hidePending` hides the pending state from
// DocumentView, whose effect runs the deferred silentRefresh the moment it
// sees pending over a clean buffer; `revealPending()` shows it). Off by
// default: every other case gets the real store, unchanged.
const remoteUpdateSeam = vi.hoisted(() => ({
  forceDirty: false,
  hidePending: false,
  listeners: new Set<() => void>(),
  revealPending(): void {
    this.hidePending = false;
    for (const l of [...this.listeners]) l();
  },
}));
vi.mock("../src/workspaces/remote-update-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/workspaces/remote-update-store")>();
  return {
    ...actual,
    createRemoteUpdateStore: () => {
      const store = actual.createRemoteUpdateStore();
      // One cached object: useSyncExternalStore needs a stable snapshot.
      const none = { status: "none" as const };
      return {
        ...store,
        getState: () => (remoteUpdateSeam.hidePending ? none : store.getState()),
        subscribe(listener: () => void) {
          remoteUpdateSeam.listeners.add(listener);
          const off = store.subscribe(listener);
          return () => {
            remoteUpdateSeam.listeners.delete(listener);
            off();
          };
        },
        registerDirtyProvider: (ws: string, path: string, isDirty: () => boolean) =>
          store.registerDirtyProvider(ws, path, () => remoteUpdateSeam.forceDirty || isDirty()),
      };
    },
  };
});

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
  simulateClose(): void {
    this.readyState = 3;
    this.onclose?.({} as CloseEvent);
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

let originalWebSocket: typeof WebSocket | undefined;

beforeEach(() => {
  FakeWebSocket.instances = [];
  capturedWorkspacesStores.length = 0;
  remoteUpdateSeam.forceDirty = false;
  remoteUpdateSeam.hidePending = false;
  remoteUpdateSeam.listeners.clear();
  originalWebSocket = (globalThis as Record<string, unknown>)["WebSocket"] as
    | typeof WebSocket
    | undefined;
  (globalThis as Record<string, unknown>)["WebSocket"] = FakeWebSocket as unknown as typeof WebSocket;
});

afterEach(() => {
  cleanup();
  window.history.pushState(null, "", "/");
  FakeWebSocket.instances = [];
  if (originalWebSocket === undefined) {
    delete (globalThis as Record<string, unknown>)["WebSocket"];
  } else {
    (globalThis as Record<string, unknown>)["WebSocket"] = originalWebSocket;
  }
});

function makeWs(tag: string): WorkspaceSummary {
  return wsSummary({
    ws: `01WSGONE602${tag.padEnd(14, "0").slice(0, 14).toUpperCase()}`,
    path: `/Users/maya/${tag}`,
  });
}

function item(path: string): DocListItem {
  return { path, byteSize: 8, modifiedAt: "2026-09-26T10:00:00.000Z" };
}

type DocAnswer = "ok" | "gone" | "server-error";

interface Harness {
  ws: WorkspaceSummary;
  /** The daemon's listing — mutate it to simulate a rename on disk. */
  onDisk: DocListItem[];
  /** What each document's GET answers right now. */
  answers: Map<string, DocAnswer>;
  docReads: (path: string) => number;
  /** The workspace row's availability the list GET answers right now. */
  row: { availability: WorkspaceSummary["availability"] };
  /**
   * `fails: true` makes the list GET answer a 5xx (a daemon still coming up);
   * a non-null `gate` holds every list GET until it resolves.
   */
  list: { fails: boolean; gate: Promise<void> | null };
  listGets: () => number;
}

function docAnswer(answers: Map<string, DocAnswer>, path: string): Response {
  const a = answers.get(path) ?? "gone";
  if (a === "gone") return notFoundResponse();
  if (a === "server-error") return serverErrorResponse();
  return docReadResponse({ content: `# ${path}\n\nBody of ${path}.` });
}

async function renderShell(
  tag: string,
  opts: {
    bootDoc?: string;
    onDisk?: string[];
    answers?: Record<string, DocAnswer>;
    availability?: WorkspaceSummary["availability"];
  } = {}
): Promise<Harness> {
  const ws = makeWs(tag);
  const row = { availability: opts.availability ?? ("available" as WorkspaceSummary["availability"]) };
  const list: Harness["list"] = { fails: false, gate: null };
  const onDisk: DocListItem[] = (opts.onDisk ?? ["notes.md", "plan.md"]).map(item);
  const answers = new Map<string, DocAnswer>(
    Object.entries(opts.answers ?? { "notes.md": "ok", "plan.md": "ok", "plan-v2.md": "ok" })
  );
  const docRoute = (path: string) =>
    http.get(`*/v1/workspaces/${ws.ws}/docs/${path}`, () => docAnswer(answers, path));
  const fetchFn = mswFetch(
    docRoute("plan-v2.md"),
    docRoute("plan.md"),
    docRoute("notes.md"),
    docRoute("gone.md"),
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () => docsPageResponse([...onDisk], null)),
    http.get("*/v1/workspaces", async () => {
      if (list.gate !== null) await list.gate;
      return list.fails ? serverErrorResponse() : workspacesResponse([{ ...ws, availability: row.availability }]);
    }),
    http.get("*/v1/info", () => infoResponse())
  );
  const docReads = (path: string): number =>
    fetchFn.mock.calls.filter(([input]) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.pathname === `/v1/workspaces/${ws.ws}/docs/${path}`;
    }).length;
  const listGets = (): number =>
    fetchFn.mock.calls.filter(([input]) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return url.pathname === "/v1/workspaces";
    }).length;

  window.history.pushState(
    null,
    "",
    opts.bootDoc === undefined ? `/?openWs=${ws.ws}` : `/?openWs=${ws.ws}&doc=${opts.bootDoc}`
  );
  const discovery = stubProvider({ port: 4545, token: TOKEN });
  const store = createConnectionStore({
    discovery,
    fetchFn,
  });
  render(<App store={store} discovery={discovery} />);
  await act(async () => {
    await store.connect();
  });
  // An attaching row is not waited on: the test drives what it renders.
  if (row.availability === "available") {
    const tree = await screen.findByRole("tree", { name: "Files" });
    await within(tree).findByText("plan.md");
  }
  return { ws, onDisk, answers, docReads, row, list, listGets };
}

async function openFromTree(name: string): Promise<void> {
  const tree = screen.getByRole("tree", { name: "Files" });
  let leaf: HTMLElement | undefined;
  await waitFor(() => {
    leaf = within(tree)
      .getAllByRole("treeitem")
      .find((el) => el.hasAttribute("aria-selected") && (el.textContent ?? "").includes(name));
    if (leaf === undefined) throw new Error(`no leaf for ${name}`);
  });
  await act(async () => {
    fireEvent.click(leaf!);
  });
  await expectVisibleBody(name);
}

async function expectVisibleBody(name: string): Promise<void> {
  await waitFor(() =>
    expect(screen.getByRole("group", { name: "Document editor" }).textContent).toContain(`Body of ${name}.`)
  );
}

async function pushFrames(...frames: object[]): Promise<void> {
  const socket = await waitFor(() => lastSocket());
  await act(async () => {
    if (socket.readyState !== 1) socket.simulateOpen();
    for (const frame of frames) socket.pushFrame(JSON.stringify(frame));
  });
}

/**
 * Drop the events socket and let it reconnect (the shell-sync-conflict-wiring
 * recipe): the close schedules a jittered backoff, fake timers run it, and
 * opening the NEW socket fires the shell's onReconnect.
 */
async function reconnectSocket(): Promise<void> {
  const first = await waitFor(() => lastSocket());
  if (first.readyState !== 1) {
    await act(async () => {
      first.simulateOpen();
    });
  }
  vi.useFakeTimers();
  try {
    await act(async () => {
      first.simulateClose();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
  } finally {
    vi.useRealTimers();
  }
  const second = await waitFor(() => {
    const s = lastSocket();
    if (s === first) throw new Error("no reconnect socket yet");
    return s;
  });
  await act(async () => {
    second.simulateOpen();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function params(): URLSearchParams {
  return new URL(window.location.href).searchParams;
}

function goneView(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-dm-doc-gone]");
}

describe("the open document is moved or deleted on disk (issue #602)", () => {
  it("(a) file.changed for the open path → read 404 → the moved-or-deleted state, not a bare 'Not found'", async () => {
    const h = await renderShell("deleted");
    await openFromTree("plan.md");
    await waitFor(() => expect(params().get("doc")).toBe("plan.md"));
    const readsBefore = h.docReads("plan.md");

    h.answers.set("plan.md", "gone");
    h.onDisk.splice(h.onDisk.findIndex((d) => d.path === "plan.md"), 1);
    await pushFrames({ type: "workspace.file.changed", ws: h.ws.ws, path: "plan.md" });

    await waitFor(() => expect(goneView()).not.toBeNull());
    const view = goneView()!;
    expect(view.getAttribute("role")).toBe("alert");
    expect(view.textContent).toContain("This document was moved or deleted");
    expect(view.textContent).toContain("plan.md");
    expect(view.textContent).not.toContain("Not found");
    expect(screen.queryByText("Not found")).toBeNull();
    // The silent refresh is what found it gone.
    expect(h.docReads("plan.md")).toBe(readsBefore + 1);
  });

  it("(b) the dead ?doc= is cleared from the address, and Back to workspace lands on the workspace with the tree", async () => {
    const h = await renderShell("address");
    await openFromTree("plan.md");
    await waitFor(() => expect(params().get("doc")).toBe("plan.md"));

    h.answers.set("plan.md", "gone");
    await pushFrames({ type: "workspace.file.changed", ws: h.ws.ws, path: "plan.md" });
    await waitFor(() => expect(goneView()).not.toBeNull());

    await waitFor(() => expect(params().get("doc")).toBeNull());
    expect(params().get("openWs")).toBe(h.ws.ws);

    fireEvent.click(within(goneView()!).getByRole("button", { name: "Back to workspace" }));
    await waitFor(() => expect(goneView()).toBeNull());
    expect(screen.getByRole("tree", { name: "Files" })).toBeTruthy();
    expect(params().get("doc")).toBeNull();
    expect(params().get("openWs")).toBe(h.ws.ws);
  });

  it("(c) a rename — the re-list shows exactly one new path — offers to open it, and opening it names it in the address", async () => {
    const h = await renderShell("renamed");
    await openFromTree("plan.md");
    await waitFor(() => expect(params().get("doc")).toBe("plan.md"));

    // plan.md → plan-v2.md on disk.
    h.answers.set("plan.md", "gone");
    h.onDisk.splice(h.onDisk.findIndex((d) => d.path === "plan.md"), 1, item("plan-v2.md"));
    await pushFrames(
      { type: "workspace.file.changed", ws: h.ws.ws, path: "plan.md" },
      { type: "workspace.paths.changed", ws: h.ws.ws }
    );

    await waitFor(() => expect(goneView()).not.toBeNull());
    const open = await within(goneView()!).findByRole("button", { name: "Open plan-v2.md" });
    // The re-list reached the tree as well.
    expect(within(screen.getByRole("tree", { name: "Files" })).getByText("plan-v2.md")).toBeTruthy();

    const readsBefore = h.docReads("plan-v2.md");
    fireEvent.click(open);
    await expectVisibleBody("plan-v2.md");
    await waitFor(() => expect(h.docReads("plan-v2.md")).toBe(readsBefore + 1));
    expect(goneView()).toBeNull();
    await waitFor(() => expect(params().get("doc")).toBe("plan-v2.md"));
    expect(params().get("openWs")).toBe(h.ws.ws);
  });

  it("(d) a retryable error after file.changed keeps the existing error view with its retry, and ?doc=", async () => {
    const h = await renderShell("transient");
    await openFromTree("plan.md");
    await waitFor(() => expect(params().get("doc")).toBe("plan.md"));

    h.answers.set("plan.md", "server-error");
    await pushFrames({ type: "workspace.file.changed", ws: h.ws.ws, path: "plan.md" });

    const retry = await screen.findByRole("button", { name: "Try again" });
    expect(goneView()).toBeNull();
    expect(screen.queryByText("This document was moved or deleted")).toBeNull();
    expect(params().get("doc")).toBe("plan.md");

    // And the retry still works.
    const readsBefore = h.docReads("plan.md");
    h.answers.set("plan.md", "ok");
    fireEvent.click(retry);
    await expectVisibleBody("plan.md");
    await waitFor(() => expect(h.docReads("plan.md")).toBe(readsBefore + 1));
    expect(goneView()).toBeNull();
    expect(params().get("doc")).toBe("plan.md");
  });

  it("(e) a boot ?doc= naming a file that no longer exists shows the same state, with no Open offer, and loses ?doc=", async () => {
    const h = await renderShell("boot", { bootDoc: "gone.md" });

    await waitFor(() => expect(goneView()).not.toBeNull());
    const view = goneView()!;
    expect(view.textContent).toContain("This document was moved or deleted");
    expect(view.textContent).toContain("gone.md");
    expect(within(view).getByRole("button", { name: "Back to workspace" })).toBeTruthy();
    expect(within(view).queryByRole("button", { name: /^Open / })).toBeNull();
    expect(h.docReads("gone.md")).toBe(1);

    await waitFor(() => expect(params().get("doc")).toBeNull());
    expect(params().get("openWs")).toBe(h.ws.ws);
  });

  it("(f) a delete, then an unrelated new file: the guess is locked to the first listing without the path — no Open offer", async () => {
    const h = await renderShell("lockguess");
    await openFromTree("plan.md");

    // A plain delete — the re-list adds nothing.
    h.answers.set("plan.md", "gone");
    h.onDisk.splice(h.onDisk.findIndex((d) => d.path === "plan.md"), 1);
    await pushFrames(
      { type: "workspace.file.changed", ws: h.ws.ws, path: "plan.md" },
      { type: "workspace.paths.changed", ws: h.ws.ws }
    );
    await waitFor(() => expect(goneView()).not.toBeNull());
    const tree = screen.getByRole("tree", { name: "Files" });
    await waitFor(() => expect(within(tree).queryByText("plan.md")).toBeNull());
    expect(within(goneView()!).queryByRole("button", { name: /^Open / })).toBeNull();

    // Later, an unrelated file appears. It is not where plan.md went.
    h.onDisk.push(item("unrelated.md"));
    await pushFrames({ type: "workspace.paths.changed", ws: h.ws.ws });
    // The tree's re-list is throttled (TREE_RELIST_THROTTLE_MS, 2.5 s, #518):
    // this second paths.changed lands as the window's trailing re-list.
    await within(tree).findByText("unrelated.md", undefined, { timeout: 5000 });
    expect(goneView()).not.toBeNull();
    expect(within(goneView()!).queryByRole("button", { name: /^Open / })).toBeNull();
  });
});

describe("a not_found while the workspace is still attaching is not 'moved or deleted' (review round 2, F1)", () => {
  function droppedDoc(calls: ReadonlyArray<ReadonlyArray<unknown>>): string[] {
    return calls
      .map((call) => String(call[2] ?? ""))
      .filter((url: string) => url !== "" && !new URL(url, "http://x").searchParams.has("doc"));
  }

  it("(g) row attaching + read 404 → the plain error view and ?doc= kept; the row turning available re-reads and renders the doc", async () => {
    const replace = vi.spyOn(window.history, "replaceState");
    try {
      // The local daemon 404s every read in a registered-but-unattached workspace.
      const h = await renderShell("attaching", {
        bootDoc: "plan.md",
        availability: "attaching",
        answers: { "plan.md": "gone", "notes.md": "ok" },
      });

      await waitFor(() => expect(h.docReads("plan.md")).toBe(1));
      await screen.findByRole("alert");
      expect(goneView()).toBeNull();
      expect(screen.queryByText("This document was moved or deleted")).toBeNull();
      expect(params().get("doc")).toBe("plan.md");

      // The attach settles: the file was there all along.
      h.answers.set("plan.md", "ok");
      h.row.availability = "available";

      await expectVisibleBody("plan.md");
      expect(h.docReads("plan.md")).toBe(2);
      expect(goneView()).toBeNull();
      expect(params().get("doc")).toBe("plan.md");
      // Never, at any point, did the address lose ?doc= (no flash on the flip).
      expect(droppedDoc(replace.mock.calls)).toEqual([]);
    } finally {
      replace.mockRestore();
    }
  });

  it("(h) row attaching + 404, then available and the re-read 404s too → the gone state (the file really is gone)", async () => {
    const h = await renderShell("attachgone", {
      bootDoc: "gone.md",
      availability: "attaching",
      answers: { "notes.md": "ok", "plan.md": "ok" },
    });
    await waitFor(() => expect(h.docReads("gone.md")).toBe(1));
    await screen.findByRole("alert");
    expect(goneView()).toBeNull();
    expect(params().get("doc")).toBe("gone.md");

    h.row.availability = "available";
    await waitFor(() => expect(goneView()).not.toBeNull(), { timeout: 3000 });
    expect(h.docReads("gone.md")).toBe(2);
    await waitFor(() => expect(params().get("doc")).toBeNull());
    expect(params().get("openWs")).toBe(h.ws.ws);
  });

  it("(i) row unavailable + read 404 → the plain error view, ?doc= kept, never the gone state", async () => {
    const h = await renderShell("unavail", {
      bootDoc: "plan.md",
      availability: "unavailable",
      answers: { "plan.md": "gone", "notes.md": "ok" },
    });
    await waitFor(() => expect(h.docReads("plan.md")).toBe(1));
    await screen.findByRole("alert");
    expect(goneView()).toBeNull();
    expect(params().get("doc")).toBe("plan.md");
  });
});

function droppedDocUrls(calls: ReadonlyArray<ReadonlyArray<unknown>>): string[] {
  return calls
    .map((call) => String(call[2] ?? ""))
    .filter((url: string) => url !== "" && !new URL(url, "http://x").searchParams.has("doc"));
}

describe("a reconnect is not evidence the open document is gone (review round 3, R3-1)", () => {
  it("(j) reconnect → the list says attaching and the re-read 404s → no gone state, ?doc= kept; the row turning available re-reads and renders the doc", async () => {
    const h = await renderShell("restart");
    await openFromTree("plan.md");
    await waitFor(() => expect(params().get("doc")).toBe("plan.md"));
    const readsBefore = h.docReads("plan.md");
    const listsBefore = h.listGets();

    // The daemon restarted: it is reattaching the workspace, and 404s its reads.
    h.row.availability = "attaching";
    h.answers.set("plan.md", "gone");
    // The re-read's 404 lands BEFORE the list refresh answers — the window in
    // which the client's list is still the old one, row `available`.
    let openListGate: () => void = () => {};
    h.list.gate = new Promise<void>((resolve) => {
      openListGate = resolve;
    });
    const replace = vi.spyOn(window.history, "replaceState");
    try {
      await reconnectSocket();

      await waitFor(() => expect(h.docReads("plan.md")).toBe(readsBefore + 1));
      await waitFor(() => expect(h.listGets()).toBeGreaterThan(listsBefore));
      await screen.findByRole("alert");
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(goneView()).toBeNull();
      expect(params().get("doc")).toBe("plan.md");

      // Now the list answers: the row is attaching.
      await act(async () => {
        h.list.gate = null;
        openListGate();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(goneView()).toBeNull();
      expect(screen.queryByText("This document was moved or deleted")).toBeNull();
      expect(params().get("doc")).toBe("plan.md");

      // The attach settles; the file was there all along.
      h.answers.set("plan.md", "ok");
      h.row.availability = "available";
      await expectVisibleBody("plan.md");
      expect(h.docReads("plan.md")).toBe(readsBefore + 2);
      expect(goneView()).toBeNull();
      expect(params().get("doc")).toBe("plan.md");
      expect(droppedDocUrls(replace.mock.calls)).toEqual([]);
    } finally {
      replace.mockRestore();
    }
  });

  it("(k) reconnect whose quiet list refresh FAILS + a 404 → no gone state and ?doc= kept; a later successful refresh (row available) + 404 → the gone state", async () => {
    const h = await renderShell("refreshfail");
    await openFromTree("plan.md");
    await waitFor(() => expect(params().get("doc")).toBe("plan.md"));
    const readsBefore = h.docReads("plan.md");
    const listsBefore = h.listGets();

    // The daemon is still coming up: the list GET fails, the read 404s.
    h.list.fails = true;
    h.answers.set("plan.md", "gone");
    const replace = vi.spyOn(window.history, "replaceState");
    try {
      await reconnectSocket();
      await waitFor(() => expect(h.docReads("plan.md")).toBe(readsBefore + 1));
      await waitFor(() => expect(h.listGets()).toBeGreaterThan(listsBefore));
      await screen.findByRole("alert");
      // Let any late render settle before asserting the absence.
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(goneView()).toBeNull();
      expect(params().get("doc")).toBe("plan.md");
      expect(droppedDocUrls(replace.mock.calls)).toEqual([]);
      expect(h.docReads("plan.md")).toBe(readsBefore + 1);

      // The next reconnect's refresh succeeds: the row is available, and the
      // re-read that follows still 404s — now the file really is gone.
      h.list.fails = false;
      await reconnectSocket();
      await waitFor(() => expect(goneView()).not.toBeNull(), { timeout: 3000 });
      expect(h.docReads("plan.md")).toBe(readsBefore + 2);
      await waitFor(() => expect(params().get("doc")).toBeNull());
      expect(params().get("openWs")).toBe(h.ws.ws);
    } finally {
      replace.mockRestore();
    }
  });
});

describe("the gone verdict is sticky across a list reload (review round 3, R3-2)", () => {
  it("(l) gone view up + a non-quiet load() that lands loading then failed → the gone view stays, ?doc= never comes back, no extra read", async () => {
    const h = await renderShell("sticky");
    await openFromTree("plan.md");
    h.answers.set("plan.md", "gone");
    await pushFrames({ type: "workspace.file.changed", ws: h.ws.ws, path: "plan.md" });
    await waitFor(() => expect(goneView()).not.toBeNull());
    await waitFor(() => expect(params().get("doc")).toBeNull());
    const readsBefore = h.docReads("plan.md");
    expect(capturedWorkspacesStores.length).toBeGreaterThan(0);

    const replace = vi.spyOn(window.history, "replaceState");
    try {
      h.list.fails = true;
      await act(async () => {
        await Promise.all(capturedWorkspacesStores.map((store) => store.load()));
      });
      expect(capturedWorkspacesStores.some((store) => store.getState().status === "failed")).toBe(true);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(goneView()).not.toBeNull();
      expect(params().get("doc")).toBeNull();
      expect(replace.mock.calls.filter((call) => new URL(String(call[2] ?? ""), "http://x").searchParams.has("doc"))).toEqual([]);
      expect(h.docReads("plan.md")).toBe(readsBefore);

      // And a load that recovers does not re-litigate the verdict either.
      h.list.fails = false;
      await act(async () => {
        await Promise.all(capturedWorkspacesStores.map((store) => store.load()));
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(goneView()).not.toBeNull();
      expect(params().get("doc")).toBeNull();
      expect(h.docReads("plan.md")).toBe(readsBefore);
    } finally {
      replace.mockRestore();
    }
  });
});

describe("the reconnect hold resolves without a second reconnect (review round 4)", () => {
  it("(m) reconnect with a FAILING list refresh but a 200 re-read releases the hold: a later file.changed + 404 → the gone view, ?doc= dropped", async () => {
    const h = await renderShell("r4okread");
    await openFromTree("plan.md");
    await waitFor(() => expect(params().get("doc")).toBe("plan.md"));
    const readsBefore = h.docReads("plan.md");
    const listsBefore = h.listGets();

    // The list GET fails; the re-read succeeds — there is no 404 to distrust.
    h.list.fails = true;
    await reconnectSocket();
    await waitFor(() => expect(h.docReads("plan.md")).toBe(readsBefore + 1));
    await waitFor(() => expect(h.listGets()).toBeGreaterThan(listsBefore));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    await expectVisibleBody("plan.md");

    // Later, a genuine delete of the open document.
    h.answers.set("plan.md", "gone");
    await pushFrames({ type: "workspace.file.changed", ws: h.ws.ws, path: "plan.md" });
    await waitFor(() => expect(goneView()).not.toBeNull());
    await waitFor(() => expect(params().get("doc")).toBeNull());
    expect(params().get("openWs")).toBe(h.ws.ws);
  });

  for (const outcome of ["renders the doc", "shows the gone view"] as const) {
    it(`(n) reconnect with a failing list refresh + a 404 re-read → hold; ONE follow-up list GET after the delay lands the row available → retry ${outcome}`, async () => {
      const h = await renderShell(outcome === "renders the doc" ? "r4followok" : "r4followgone");
      await openFromTree("plan.md");
      await waitFor(() => expect(params().get("doc")).toBe("plan.md"));
      const readsBefore = h.docReads("plan.md");
      const listsBefore = h.listGets();

      h.list.fails = true;
      h.answers.set("plan.md", "gone");
      const replace = vi.spyOn(window.history, "replaceState");
      try {
        await reconnectSocket();
        await waitFor(() => expect(h.docReads("plan.md")).toBe(readsBefore + 1));
        await waitFor(() => expect(h.listGets()).toBe(listsBefore + 1));
        await screen.findByRole("alert");
        await act(async () => {
          await new Promise((r) => setTimeout(r, 50));
        });
        // Held: the 404 is not trusted against the stale list.
        expect(goneView()).toBeNull();
        expect(params().get("doc")).toBe("plan.md");

        // The daemon comes up before the follow-up fires.
        h.list.fails = false;
        if (outcome === "renders the doc") h.answers.set("plan.md", "ok");
        await waitFor(() => expect(h.listGets()).toBe(listsBefore + 2), { timeout: 4000 });

        if (outcome === "renders the doc") {
          await expectVisibleBody("plan.md");
          expect(h.docReads("plan.md")).toBe(readsBefore + 2);
          expect(goneView()).toBeNull();
          expect(params().get("doc")).toBe("plan.md");
          expect(droppedDocUrls(replace.mock.calls)).toEqual([]);
        } else {
          await waitFor(() => expect(goneView()).not.toBeNull(), { timeout: 3000 });
          await waitFor(() => expect(params().get("doc")).toBeNull());
        }
        expect(h.docReads("plan.md")).toBe(readsBefore + 2);
        // Exactly one follow-up.
        await act(async () => {
          await new Promise((r) => setTimeout(r, 50));
        });
        expect(h.listGets()).toBe(listsBefore + 2);
      } finally {
        replace.mockRestore();
      }
    }, 10_000);
  }

  it("(o) during the hold an in-place list patch does NOT release it; a successful list fetch does", async () => {
    const h = await renderShell("r4patch");
    await openFromTree("plan.md");
    await waitFor(() => expect(params().get("doc")).toBe("plan.md"));
    const readsBefore = h.docReads("plan.md");
    const listsBefore = h.listGets();

    // Daemon restarting: the list refresh is held, the re-read 404s.
    h.answers.set("plan.md", "gone");
    let openListGate: () => void = () => {};
    h.list.gate = new Promise<void>((resolve) => {
      openListGate = resolve;
    });
    const replace = vi.spyOn(window.history, "replaceState");
    try {
      await reconnectSocket();
      await waitFor(() => expect(h.docReads("plan.md")).toBe(readsBefore + 1));
      await waitFor(() => expect(h.listGets()).toBeGreaterThan(listsBefore));
      await screen.findByRole("alert");

      // An in-place patch of the loaded list (the sync-toggle / sign-in
      // session apply path): a new list object, but not a fetch.
      const generations = capturedWorkspacesStores.map((store) => store.getFetchGeneration());
      await act(async () => {
        for (const store of capturedWorkspacesStores) {
          const state = store.getState();
          if (state.status !== "loaded") continue;
          const row = state.workspaces.find((w) => w.ws === h.ws.ws);
          if (row !== undefined) store.applySessionState(h.ws.ws, row.state);
        }
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(capturedWorkspacesStores.map((store) => store.getFetchGeneration())).toEqual(generations);
      expect(goneView()).toBeNull();
      expect(params().get("doc")).toBe("plan.md");
      // Not released: no retry was issued against the still-reattaching daemon.
      expect(h.docReads("plan.md")).toBe(readsBefore + 1);

      // The fetch lands: the row is available and the file was there all along.
      h.answers.set("plan.md", "ok");
      await act(async () => {
        h.list.gate = null;
        openListGate();
      });
      await expectVisibleBody("plan.md");
      expect(h.docReads("plan.md")).toBe(readsBefore + 2);
      expect(goneView()).toBeNull();
      expect(params().get("doc")).toBe("plan.md");
      expect(droppedDocUrls(replace.mock.calls)).toEqual([]);
    } finally {
      replace.mockRestore();
    }
  });
});

describe("only a LOADED counted re-read releases the reconnect hold early (review round 5)", () => {
  it("(p) a re-read DEFERRED behind unsaved edits keeps the hold: its later 404 before the list lands is not gone; the list's attaching hands off; available + 404 → the gone view", async () => {
    const h = await renderShell("r5deferred");
    await openFromTree("plan.md");
    await waitFor(() => expect(params().get("doc")).toBe("plan.md"));
    const readsBefore = h.docReads("plan.md");
    const listsBefore = h.listGets();

    // Unsaved edits: the reconnect defers the re-read (nothing is counted).
    remoteUpdateSeam.forceDirty = true;
    remoteUpdateSeam.hidePending = true;
    // Daemon restarting: the list refresh is held, the workspace is reattaching.
    h.row.availability = "attaching";
    h.answers.set("plan.md", "gone");
    let openListGate: () => void = () => {};
    h.list.gate = new Promise<void>((resolve) => {
      openListGate = resolve;
    });
    const replace = vi.spyOn(window.history, "replaceState");
    try {
      await reconnectSocket();
      await waitFor(() => expect(h.listGets()).toBeGreaterThan(listsBefore));
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      // Deferred: no re-read yet, the document still up.
      expect(h.docReads("plan.md")).toBe(readsBefore);
      await expectVisibleBody("plan.md");
      expect(goneView()).toBeNull();
      expect(params().get("doc")).toBe("plan.md");

      // The buffer goes clean: the deferred refresh runs, and 404s while the
      // list is still the pre-restart one (row `available`).
      remoteUpdateSeam.forceDirty = false;
      await act(async () => {
        remoteUpdateSeam.revealPending();
      });
      await waitFor(() => expect(h.docReads("plan.md")).toBe(readsBefore + 1));
      await screen.findByRole("alert");
      await act(async () => {
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(goneView()).toBeNull();
      expect(screen.queryByText("This document was moved or deleted")).toBeNull();
      expect(params().get("doc")).toBe("plan.md");

      // The list lands: attaching — the attach hold takes over.
      await act(async () => {
        h.list.gate = null;
        openListGate();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(goneView()).toBeNull();
      expect(params().get("doc")).toBe("plan.md");
      expect(droppedDocUrls(replace.mock.calls)).toEqual([]);

      // The attach settles and the file really is gone.
      h.row.availability = "available";
      await waitFor(() => expect(goneView()).not.toBeNull(), { timeout: 3000 });
      expect(h.docReads("plan.md")).toBe(readsBefore + 2);
      await waitFor(() => expect(params().get("doc")).toBeNull());
      expect(params().get("openWs")).toBe(h.ws.ws);
    } finally {
      replace.mockRestore();
    }
  });

  for (const landed of ["available", "attaching"] as const) {
    it(`(q) a FAILED (5xx) re-read with a failing list refresh keeps the hold; ONE follow-up list GET lands ${landed} → Try again's 404 ${landed === "available" ? "shows" : "does NOT show"} the gone view`, async () => {
      const h = await renderShell(landed === "available" ? "r5failavail" : "r5failattach");
      await openFromTree("plan.md");
      await waitFor(() => expect(params().get("doc")).toBe("plan.md"));
      const readsBefore = h.docReads("plan.md");
      const listsBefore = h.listGets();

      h.list.fails = true;
      h.answers.set("plan.md", "server-error");
      const replace = vi.spyOn(window.history, "replaceState");
      try {
        await reconnectSocket();
        await waitFor(() => expect(h.docReads("plan.md")).toBe(readsBefore + 1));
        await waitFor(() => expect(h.listGets()).toBe(listsBefore + 1));
        const retry = await screen.findByRole("button", { name: "Try again" });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 50));
        });
        expect(goneView()).toBeNull();
        expect(params().get("doc")).toBe("plan.md");

        // The daemon comes up before the follow-up fires.
        h.list.fails = false;
        h.row.availability = landed;
        await waitFor(() => expect(h.listGets()).toBe(listsBefore + 2), { timeout: 4000 });
        await act(async () => {
          await new Promise((r) => setTimeout(r, 50));
        });
        // The follow-up released the hold without re-reading a non-404 failure.
        expect(h.docReads("plan.md")).toBe(readsBefore + 1);
        expect(goneView()).toBeNull();
        expect(params().get("doc")).toBe("plan.md");
        expect(droppedDocUrls(replace.mock.calls)).toEqual([]);
        // Exactly one follow-up (an attaching row starts the store's own poll).
        if (landed === "available") expect(h.listGets()).toBe(listsBefore + 2);

        // The user retries, and the read 404s.
        h.answers.set("plan.md", "gone");
        fireEvent.click(retry);
        await waitFor(() => expect(h.docReads("plan.md")).toBe(readsBefore + 2));
        if (landed === "available") {
          await waitFor(() => expect(goneView()).not.toBeNull());
          await waitFor(() => expect(params().get("doc")).toBeNull());
          expect(params().get("openWs")).toBe(h.ws.ws);
        } else {
          await screen.findByRole("alert");
          await act(async () => {
            await new Promise((r) => setTimeout(r, 50));
          });
          expect(goneView()).toBeNull();
          expect(screen.queryByText("This document was moved or deleted")).toBeNull();
          expect(params().get("doc")).toBe("plan.md");
          expect(droppedDocUrls(replace.mock.calls)).toEqual([]);
        }
      } finally {
        replace.mockRestore();
      }
    }, 10_000);
  }
});
