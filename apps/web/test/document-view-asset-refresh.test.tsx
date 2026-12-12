// @vitest-environment jsdom
//
// Round-1 verify F3 (#512 follow-up): an image overwritten at the SAME path
// outside the editor (an agent's save_doc with contentBase64, a script on
// disk) must not keep painting its old bytes for as long as the document stays
// open. The per-document asset cache (workspaces/asset-cache.ts) hands every
// surface the bytes it read first; nothing but closing the doc used to drop
// them, so even a mode switch — which used to refetch through the no-store
// asset door — kept the old chart after a refresh brought new text.
//
// The #512 win must hold alongside: with NO refresh, a mode switch (and an
// edit above the image) reuses the cached bytes rather than refetching.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { DaemonEvent } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { getDocString } from "./pm-test-utils";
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
 * The latest WORKSPACE events socket (`/v1/events`), which carries
 * `workspace.file.changed`. The hosted shell also opens a per-document
 * `/v1/document-events` socket for the open document, so "the last socket
 * constructed" is no longer the events socket once a document is open.
 */
function lastSocket(): FakeWebSocket {
  const events = FakeWebSocket.instances.filter((s) => s.url.includes("/v1/events"));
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
      (item) =>
        item.hasAttribute("aria-selected") &&
        (item.textContent ?? "").includes(leafName)
    );
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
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


// jsdom has no object URLs; restore whatever was there afterwards.
let minted = 0;
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
beforeEach(() => {
  minted = 0;
  URL.createObjectURL = () => `blob:mock/${++minted}`;
  URL.revokeObjectURL = () => {};
});
afterEach(() => {
  // Unmount first: disposing the document's asset cache revokes its URLs.
  cleanup();
  URL.createObjectURL = originalCreate;
  URL.revokeObjectURL = originalRevoke;
});

const IMG = "charts/q3.png";
const ORIGINAL = "# Doc\n\nIntro.\n\n![Chart](charts/q3.png)\n";
const EXTERNAL = "# Doc\n\nIntro, revised by the agent.\n\n![Chart](charts/q3.png)\n";

/** Open doc.md in Viewing with one image, counting reads of that image. */
async function openWithImage(
  tag: string,
  docGet: () => Response
): Promise<{ ws: ReturnType<typeof wsSummary>; socket: FakeWebSocket; assetReads: () => number }> {
  const ws = makeWs(tag);
  let reads = 0;
  const routes: RequestHandler[] = [
    http.get(`*/v1/workspaces/${ws.ws}/assets/${IMG}`, () => {
      reads += 1;
      return new Response(new Blob([new Uint8Array([reads])], { type: "image/png" }), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }),
    http.get(`*/v1/workspaces/${ws.ws}/docs/doc.md`, docGet),
    ...baseRoutes(ws, ["doc.md"]),
  ];
  await renderAndSettle(storeWith(mswFetch(...routes)));
  await pickWorkspace(ws);
  await openDocument("doc.md");
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
  await flushOpen();
  const socket = lastSocket();
  socket.simulateOpen();
  await waitFor(() => expect(reads).toBe(1));
  return { ws, socket, assetReads: () => reads };
}

async function switchToEditingAndWaitForImage(): Promise<HTMLImageElement> {
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  let img: HTMLImageElement | null = null;
  await waitFor(() => {
    img = document.querySelector<HTMLImageElement>(".ProseMirror img[src^='blob:']");
    expect(img).not.toBeNull();
  });
  return img!;
}

describe("F3: an image replaced at the same path is re-read after the open doc refreshes", () => {
  it("a mode switch after a silent refresh reads the image again", async () => {
    let getCount = 0;
    const { ws, socket, assetReads } = await openWithImage("imgfresh", () => {
      getCount += 1;
      return getCount === 1
        ? docReadResponse({ content: ORIGINAL, versionId: "V0" })
        : docReadResponse({ content: EXTERNAL, versionId: "V1" });
    });

    // The agent rewrote charts/q3.png and then the text above it.
    await pushFileChanged(socket, ws.ws, "doc.md");
    // #1461 U5.3: the doc is open in Read, whose PM surface takes the refresh.
    await waitFor(() => expect(getDocString()).toBe(EXTERNAL));

    await switchToEditingAndWaitForImage();
    await waitFor(() => expect(assetReads()).toBe(2));
  });

  it("keeps the #512 win: with no refresh, a mode switch reuses the cached bytes", async () => {
    const { assetReads } = await openWithImage("imgkeep", () =>
      docReadResponse({ content: ORIGINAL, versionId: "V0" })
    );
    await switchToEditingAndWaitForImage();
    // Give any (wrong) refetch a chance to land before asserting its absence.
    await act(async () => {
      await new Promise<void>((r) => setTimeout(r, 20));
    });
    expect(assetReads()).toBe(1);
  });
});
