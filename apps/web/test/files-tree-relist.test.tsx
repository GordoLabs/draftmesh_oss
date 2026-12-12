// @vitest-environment jsdom
//
// Issue #450 — a file written to disk never appeared in the Files tree until a
// reload, although GET /v1/workspaces/{ws}/docs already listed it. The web
// acts on `workspace.file.changed` only for the open document, so the daemon
// now sends a workspace-scoped `workspace.paths.changed` when a path is added
// or removed, and the shell re-lists the tree on it (debounced). The window
// regaining focus re-lists too, as the fallback for a socket that missed it.
//
// Driven through the real App + a FakeWebSocket, asserting both the second
// listing GET and the visible row, since either alone can pass while the other
// is broken. Each test uses its OWN workspace id: docs-cache.ts persists the
// drained list under the workspace id.

import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DocListItem, WorkspaceSummary } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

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

function lastSocket(): FakeWebSocket {
  const inst = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (!inst) throw new Error("No FakeWebSocket instance found");
  return inst;
}

let originalWebSocket: typeof WebSocket | undefined;

beforeEach(() => {
  FakeWebSocket.instances = [];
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
    ws: `01WSRELIST450${tag.padEnd(12, "0").slice(0, 12).toUpperCase()}`,
    path: `/Users/maya/${tag}`,
  });
}

function item(path: string): DocListItem {
  return { path, byteSize: 8, modifiedAt: "2026-09-24T10:00:00.000Z" };
}

interface Harness {
  ws: WorkspaceSummary;
  /** The daemon's listing — mutate it to simulate a write straight to disk. */
  onDisk: DocListItem[];
  listCalls: () => number;
}

async function renderWorkspace(tag: string): Promise<Harness> {
  const ws = makeWs(tag);
  const onDisk: DocListItem[] = [item("0001-auth.md")];
  let listCalls = 0;
  const routes = mswFetch(
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () => {
      listCalls += 1;
      return docsPageResponse([...onDisk], null);
    }),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse())
  );

  window.history.pushState(null, "", `/?openWs=${ws.ws}`);
  const store = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: routes,
  });
  // The discovery prop is what opens /v1/events — without it no socket exists.
  render(<App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} />);
  await act(async () => {
    await store.connect();
  });
  const tree = await screen.findByRole("tree", { name: "Files" });
  await within(tree).findByText("0001-auth.md");
  return { ws, onDisk, listCalls: () => listCalls };
}

/** The landing map's wire shape, with a settable document count. */
function rootMap(docCount: number): unknown {
  return {
    scope: "",
    kind: "directory",
    depth: 1,
    format: "json",
    docCount,
    directory: {
      path: "",
      docCount,
      directoryCount: 0,
      docs: Array.from({ length: docCount }, (_, i) => ({
        path: `doc-${i + 1}.md`,
        title: `Doc ${i + 1}`,
        summary: "",
        summarySource: "lead",
        headingCount: 1,
      })),
      directories: [],
      expanded: true,
    },
  };
}

describe("the workspace map re-fetches when the workspace's paths change (issue #633)", () => {
  it("a paths.changed frame re-fetches the landing map, so a restored document's count is not stale until a navigation", async () => {
    // QA's #633 note: after "Use their version" restored a deleted document,
    // the landing page kept "0 documents" until a reload — the map was only
    // fetched on mount. Now every tree re-list also refreshes a loaded map.
    const ws = makeWs("map");
    let docCount = 1;
    let mapCalls = 0;
    const routes = mswFetch(
      http.get(`*/v1/workspaces/${ws.ws}/map`, () => {
        mapCalls += 1;
        return new Response(JSON.stringify(rootMap(docCount)), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
      http.get(`*/v1/workspaces/${ws.ws}/docs`, () => docsPageResponse([item("doc-1.md")], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([ws])),
      http.get("*/v1/info", () => infoResponse())
    );
    window.history.pushState(null, "", `/?openWs=${ws.ws}`);
    const store = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn: routes });
    render(<App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} />);
    await act(async () => {
      await store.connect();
    });
    // The landing map is showing, with today's count.
    expect(await screen.findByText(/1 document\b/)).toBeTruthy();
    const before = mapCalls;
    expect(before).toBeGreaterThan(0);

    // A document is restored on disk (a resolve, a pull, an agent write).
    docCount = 2;
    const socket = await waitFor(() => lastSocket());
    await act(async () => {
      if (socket.readyState !== 1) socket.simulateOpen();
      socket.pushFrame(JSON.stringify({ type: "workspace.paths.changed", ws: ws.ws }));
    });

    await waitFor(() => expect(mapCalls).toBe(before + 1));
    expect(await screen.findByText(/2 documents\b/)).toBeTruthy();
  });

  it("a paths.changed for ANOTHER workspace leaves this map alone", async () => {
    const ws = makeWs("map-other");
    let mapCalls = 0;
    const routes = mswFetch(
      http.get(`*/v1/workspaces/${ws.ws}/map`, () => {
        mapCalls += 1;
        return new Response(JSON.stringify(rootMap(1)), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
      http.get(`*/v1/workspaces/${ws.ws}/docs`, () => docsPageResponse([item("doc-1.md")], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([ws])),
      http.get("*/v1/info", () => infoResponse())
    );
    window.history.pushState(null, "", `/?openWs=${ws.ws}`);
    const store = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn: routes });
    render(<App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} />);
    await act(async () => {
      await store.connect();
    });
    expect(await screen.findByText(/1 document\b/)).toBeTruthy();
    const before = mapCalls;
    const socket = await waitFor(() => lastSocket());
    await act(async () => {
      if (socket.readyState !== 1) socket.simulateOpen();
      socket.pushFrame(JSON.stringify({ type: "workspace.paths.changed", ws: makeWs("someone-else").ws }));
      await new Promise<void>((r) => setTimeout(r, 400));
    });
    expect(mapCalls).toBe(before);
  });
});

describe("Files tree re-lists when the workspace's paths change (issue #450)", () => {
  it("a workspace.paths.changed frame brings a file written to disk into the tree", async () => {
    const h = await renderWorkspace("event");
    const before = h.listCalls();

    // The file lands on disk; the daemon's listing sees it at once.
    h.onDisk.push(item("0002-scoped-tokens.md"));

    const socket = await waitFor(() => lastSocket());
    await act(async () => {
      if (socket.readyState !== 1) socket.simulateOpen();
      socket.pushFrame(JSON.stringify({ type: "workspace.file.changed", ws: h.ws.ws, path: "0002-scoped-tokens.md" }));
      socket.pushFrame(JSON.stringify({ type: "workspace.paths.changed", ws: h.ws.ws }));
    });

    const tree = screen.getByRole("tree", { name: "Files" });
    expect(await within(tree).findByText("0002-scoped-tokens.md")).toBeTruthy();
    // The existing row never went away while the re-list ran.
    expect(within(tree).getByText("0001-auth.md")).toBeTruthy();
    expect(h.listCalls()).toBe(before + 1);
  });

  it("a burst of paths.changed frames coalesces into one re-list", async () => {
    const h = await renderWorkspace("burst");
    const before = h.listCalls();
    h.onDisk.push(item("a.md"), item("b.md"), item("c.md"));

    const socket = await waitFor(() => lastSocket());
    await act(async () => {
      if (socket.readyState !== 1) socket.simulateOpen();
      for (let i = 0; i < 3; i += 1) {
        socket.pushFrame(JSON.stringify({ type: "workspace.paths.changed", ws: h.ws.ws }));
      }
    });

    const tree = screen.getByRole("tree", { name: "Files" });
    expect(await within(tree).findByText("c.md")).toBeTruthy();
    expect(h.listCalls()).toBe(before + 1);
  });

  it("a paths.changed for ANOTHER workspace does not re-list this one", async () => {
    const h = await renderWorkspace("other");
    const before = h.listCalls();

    const socket = await waitFor(() => lastSocket());
    await act(async () => {
      if (socket.readyState !== 1) socket.simulateOpen();
      socket.pushFrame(JSON.stringify({ type: "workspace.paths.changed", ws: "01WSSOMEBODYELSE0000000000" }));
      await new Promise((r) => setTimeout(r, 400)); // > the re-list debounce
    });

    expect(h.listCalls()).toBe(before);
  });

  it("the window regaining focus re-lists too (the socket is a hint, not the truth)", async () => {
    const h = await renderWorkspace("focus");
    const before = h.listCalls();
    h.onDisk.push(item("while-away.md"));

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    const tree = screen.getByRole("tree", { name: "Files" });
    expect(await within(tree).findByText("while-away.md")).toBeTruthy();
    await waitFor(() => expect(h.listCalls()).toBe(before + 1));
  });
});
