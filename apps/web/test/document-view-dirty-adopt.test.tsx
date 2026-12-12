// @vitest-environment jsdom
//
// #1461 U5: no mode switch and no marker op discards an unsaved byte.
//
// ProseMirror is the document while it is mounted, and a marker op lands on
// the HOST's bytes, whose canonical content is then adopted into the surface.
// So unsaved Edit bytes must never meet an adopt: entering Suggest over them
// saves first (a failed or stale save refuses the switch), every marker-op
// POST — the composers, the panels, the banners' Retry, the suggest flush —
// settles the save first and is refused if it does not land, and, behind
// both, an adopt over a dirty surface is deferred rather than applied: the op
// settles un-adopted and unlocked, the base stays at the pre-op version, and
// the next save meets the host's 412 and "Save my version".
//
// Also here: the adoption and re-projection cases (external changes, a
// pending hydration, Suggest's pre-adopt flush) the same surface must hold.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Annotation, DaemonEvent } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { parseMarkdownToPm } from "../src/editor/pm/md-to-pm";
import { serializeDocument } from "../src/editor/pm/pm-serialize";
import { hasPendingBlocks } from "../src/editor/pm/pm-hydrate";
import { scanPendingRegions } from "../src/editor/pm/pm-suggest-regions";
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
  marker,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView, tryGetCmView, fireSelectionGesture } from "./cm-test-utils";
import { getDocString, getPmEditor, pmTypeText, tryGetPmHandle } from "./pm-test-utils";
import { mockPmViewSelection } from "./pm-view-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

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

let originalWebSocket: typeof WebSocket | undefined;
beforeEach(() => {
  FakeWebSocket.instances = [];
  originalWebSocket = (globalThis as Record<string, unknown>)["WebSocket"] as typeof WebSocket | undefined;
  (globalThis as Record<string, unknown>)["WebSocket"] = FakeWebSocket as unknown as typeof WebSocket;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalWebSocket === undefined) delete (globalThis as Record<string, unknown>)["WebSocket"];
  else (globalThis as Record<string, unknown>)["WebSocket"] = originalWebSocket;
});

type Mode = "view" | "suggest" | "edit" | "code";
type Outcome = "ok" | "412" | "fail";
const SEGMENT: Record<Mode, string> = { view: "Read", suggest: "Suggest", edit: "Edit", code: "Source" };
const DOC_PATH = "doc.md";
const ORIGINAL = "# Verify\n\nFirst paragraph alpha.\n\nSecond paragraph beta.\n";
const UNREACHABLE_TEXT = "Can't reach DraftMesh right now.";
const STALE_TEXT = "This document changed since you loaded it";

/** A table whose cells carry edge whitespace the serializer does not keep. */
const TABLE = "|  a  | b |\n|---|---|\n|  c  |   d |\n";
const TABLE_DOC = `# Tables\n\nFirst paragraph alpha.\n\n${TABLE}\nLast paragraph omega.\n`;
const TABLE_DOC_2 = `# Tables\n\nFirst paragraph alpha.\n\n${TABLE}\nLast paragraph omega.\n\nExternal line.\n`;

let wsCounter = 0;

interface Put {
  content: string;
  baseVersionId?: string;
  status: number | "fail";
}
interface MarkerWrite {
  method: "POST" | "PATCH";
  baseVersionId?: string;
  status: number | "fail";
}

interface Host {
  disk: { content: string; versionId: string; markers: Annotation[] };
  puts: () => Put[];
  /** The `content` of every PUT the host accepted (200). */
  savedBodies: () => string[];
  /** Every marker write that reached the host (POST adds, PATCH ops). */
  markerWrites: () => MarkerWrite[];
  markerPosts: () => number;
  setPut: (o: Outcome) => void;
  setMarker: (o: Outcome) => void;
  holdNextPut: () => { release: () => void };
  holdNextMarkerWrite: () => { release: () => void };
  pushFileChanged: () => Promise<void>;
}

/** A full App on one document. The PUT and the marker writes answer
 *  independently; like the real host, a write against a base that is not the
 *  tip is a 412, and a marker op lands on the host's bytes. */
async function openDoc(
  content: string,
  opts: { put?: Outcome; marker?: Outcome; markers?: Annotation[] } = {}
): Promise<Host> {
  wsCounter += 1;
  const ws = wsSummary({
    ws: `01WSDIRTYADOPT${String(wsCounter).padStart(12, "0")}`,
    path: `/Users/dirty/d${wsCounter}`,
  });
  const disk = { content, versionId: "V0", markers: opts.markers ?? [] };
  let putOutcome: Outcome = opts.put ?? "ok";
  let markerOutcome: Outcome = opts.marker ?? "ok";
  let seq = 0;
  const puts: Put[] = [];
  const markerWrites: MarkerWrite[] = [];
  let putHold: Promise<void> | null = null;
  let markerHold: Promise<void> | null = null;
  const markerResult = (c: string): string => `${c}\nAdopted.\n`;
  const base = mswFetch(
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 1024, modifiedAt: "2026-07-05T10:00:00.000Z" }], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse())
  );
  const docUrl = `/v1/workspaces/${ws.ws}/docs/${DOC_PATH}`;
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : null;
    const method = (req?.method ?? init?.method ?? "GET").toUpperCase();
    const url = new URL(req ? req.url : String(input));
    const body = async <T,>(): Promise<T> => JSON.parse(req ? await req.clone().text() : (init?.body as string)) as T;
    if (url.pathname === docUrl && method === "GET") {
      return docReadResponse({ content: disk.content, markers: disk.markers, versionId: disk.versionId });
    }
    if (url.pathname === docUrl && method === "PUT") {
      const b = await body<{ content: string; baseVersionId?: string }>();
      if (putHold !== null) {
        const gate = putHold;
        putHold = null;
        await gate;
      }
      if (putOutcome === "fail") {
        puts.push({ ...b, status: "fail" });
        throw new TypeError("Failed to fetch");
      }
      if (putOutcome === "412" || b.baseVersionId !== disk.versionId) {
        puts.push({ ...b, status: 412 });
        return staleResponse();
      }
      seq += 1;
      disk.content = b.content;
      disk.versionId = `V${seq}`;
      puts.push({ ...b, status: 200 });
      return docSaveResponse(disk.versionId);
    }
    const isMarkerPost = url.pathname === `${docUrl}/markers` && method === "POST";
    const isMarkerPatch = url.pathname.startsWith(`${docUrl}/markers/`) && method === "PATCH";
    if (isMarkerPost || isMarkerPatch) {
      const b = await body<{ baseVersionId?: string }>();
      const kind = isMarkerPost ? "POST" : "PATCH";
      const log = (status: number | "fail"): void => {
        markerWrites.push({ method: kind, ...(b.baseVersionId !== undefined ? { baseVersionId: b.baseVersionId } : {}), status });
      };
      if (markerHold !== null) {
        const gate = markerHold;
        markerHold = null;
        await gate;
      }
      if (markerOutcome === "fail") {
        log("fail");
        throw new TypeError("Failed to fetch");
      }
      if (markerOutcome === "412" || (b.baseVersionId !== undefined && b.baseVersionId !== disk.versionId)) {
        log(412);
        return staleResponse();
      }
      log(200);
      seq += 1;
      disk.versionId = `V-M${seq}`;
      if (isMarkerPatch) {
        const id = decodeURIComponent(url.pathname.slice(`${docUrl}/markers/`.length));
        disk.markers = disk.markers.map((m): Annotation => (m.id === id ? { ...m, status: "resolved" } : m));
        const patched = disk.markers.find((m) => m.id === id) ?? marker({ id });
        return markerPatchResponse(patched, disk.versionId);
      }
      disk.content = markerResult(disk.content);
      return markerAddResponse(
        {
          type: "suggestion",
          id: `s-${seq}`,
          author: "you",
          status: "open",
          replies: [],
          anchor: "alpha.",
          spliceByteOffset: 0,
          payload: { op: "insert", replacement: "ZZ" },
        },
        disk.versionId
      );
    }
    return base(input, init);
  }) as typeof fetch;

  const store: ConnectionStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
  render(<App store={store} discovery={stubProvider({ port: 4545, token: TOKEN })} />);
  await act(async () => {
    await store.connect();
  });
  const lastSegment = ws.path.split("/").filter((s) => s.length > 0).pop() ?? ws.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
    const btn = option?.querySelector("button");
    if (!btn) throw new Error("no workspace option");
    fireEvent.click(btn);
  });
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(DOC_PATH));
    if (!leaf) throw new Error("no doc leaf");
    fireEvent.click(leaf);
  });
  await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull(), { timeout: 10_000 });
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const sockets = FakeWebSocket.instances.filter((s) => s.url.includes("/v1/events"));
  const socket = sockets[sockets.length - 1];
  if (!socket) throw new Error("no /v1/events socket");
  socket.simulateOpen();
  const hold = (assign: (p: Promise<void>) => void): { release: () => void } => {
    let release: () => void = () => {};
    assign(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    return { release };
  };
  return {
    disk,
    puts: () => puts,
    savedBodies: () => puts.filter((p) => p.status === 200).map((p) => p.content),
    markerWrites: () => markerWrites,
    markerPosts: () => markerWrites.filter((w) => w.method === "POST").length,
    setPut: (o) => {
      putOutcome = o;
    },
    setMarker: (o) => {
      markerOutcome = o;
    },
    holdNextPut: () =>
      hold((p) => {
        putHold = p;
      }),
    holdNextMarkerWrite: () =>
      hold((p) => {
        markerHold = p;
      }),
    pushFileChanged: async () => {
      const event: DaemonEvent = { type: "workspace.file.changed", ws: ws.ws, path: DOC_PATH };
      await act(async () => {
        socket.pushFrame(JSON.stringify(event));
        await new Promise<void>((r) => setTimeout(r, 30));
      });
    },
  };
}

function modeIndicator(): string | null {
  return document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator") ?? null;
}

function requestMode(mode: Mode): void {
  const group = screen.getByRole("group", { name: "Document mode" });
  const segment = within(group).queryByRole("button", { name: SEGMENT[mode] });
  if (segment !== null) {
    fireEvent.click(segment);
    return;
  }
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));
}

async function enterMode(mode: Mode): Promise<void> {
  requestMode(mode);
  await waitFor(() => expect(modeIndicator()).toBe(mode));
  if (mode === "code") await waitFor(() => expect(tryGetCmView()).not.toBeNull());
  if (mode === "edit" || mode === "suggest") await waitFor(() => expect(getPmEditor().isEditable).toBe(true));
}

async function settle(ms = 40): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function beforeUnloadPrompts(): boolean {
  const ev = new Event("beforeunload", { cancelable: true });
  act(() => {
    window.dispatchEvent(ev);
  });
  return ev.defaultPrevented;
}

function bannerShown(text: string): boolean {
  return (document.body.textContent ?? "").includes(text);
}

/** The marker-op failure banner (role=alert, unlike the save banner's status). */
function markerFailureBanner(): HTMLElement | null {
  return (
    screen.queryAllByRole("alert").find((el) => (el.textContent ?? "").includes(UNREACHABLE_TEXT)) ?? null
  );
}

/** Edit, type " EDITED" after "alpha.", leave for Read: the PM → PM switch
 *  starts a save of it, answered per the host's PUT outcome. */
async function editThenRead(host: Host): Promise<string> {
  await enterMode("edit");
  pmTypeText(" EDITED", { at: { after: "alpha." } });
  const unsaved = getDocString();
  requestMode("view");
  await waitFor(() => expect(host.puts().length).toBeGreaterThan(0));
  await settle();
  expect(modeIndicator()).toBe("view");
  return unsaved;
}

describe("unsaved Edit bytes survive a failed save across PM modes (controls)", () => {
  it("Edit dirty, PUT fails, → Read: bytes kept, still dirty, beforeunload prompts", async () => {
    const host = await openDoc(ORIGINAL, { put: "fail" });
    const unsaved = await editThenRead(host);
    expect(getDocString()).toBe(unsaved);
    expect(beforeUnloadPrompts()).toBe(true);
  });

  it("Edit dirty, PUT fails, → Read → Source with the network back: the save carries the bytes", async () => {
    const host = await openDoc(ORIGINAL, { put: "fail" });
    const unsaved = await editThenRead(host);
    host.setPut("ok");
    requestMode("code");
    await waitFor(() => expect(modeIndicator()).toBe("code"));
    await waitFor(() => expect(tryGetCmView()).not.toBeNull());
    expect(getCmView().state.doc.toString()).toBe(unsaved);
    expect(host.savedBodies().at(-1)).toBe(unsaved);
  });

  it("Code dirty, PUT fails, → Edit is refused and keeps the buffer; beforeunload prompts", async () => {
    const host = await openDoc(ORIGINAL, { put: "fail" });
    await enterMode("code");
    const view = getCmView();
    act(() => {
      view.dispatch({ changes: { from: view.state.doc.length, insert: "\nCoded.\n" } });
    });
    const unsaved = view.state.doc.toString();
    requestMode("edit");
    await waitFor(() => expect(host.puts().length).toBeGreaterThan(0));
    await settle();
    await settle();
    expect(modeIndicator()).toBe("code");
    expect(getCmView().state.doc.toString()).toBe(unsaved);
    expect(beforeUnloadPrompts()).toBe(true);
  });
});

describe("entering Suggest over unsaved bytes saves first", () => {
  it("Edit dirty, PUT fails → Suggest is refused: Edit, the bytes, the banner, no suggestion posted; with the network back it saves, then a suggestion lands over the saved edit", async () => {
    const host = await openDoc(ORIGINAL, { put: "fail" });
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "alpha." } });
    const unsaved = getDocString();

    requestMode("suggest");
    await waitFor(() => expect(host.puts().length).toBe(1));
    await waitFor(() => expect(bannerShown(UNREACHABLE_TEXT)).toBe(true));
    await settle();
    expect(modeIndicator()).toBe("edit");
    expect(getDocString()).toBe(unsaved);
    expect(beforeUnloadPrompts()).toBe(true);
    expect(host.markerWrites()).toHaveLength(0);

    // The save-failure banner's Try again, with the network back, sends the
    // bytes that hold the edit; then the document is clean and Suggest is
    // entered straight away.
    // (The beforeunload probe's own save attempt fails first.)
    const saveBanner = await waitFor(() => {
      const el = screen
        .queryAllByRole("status")
        .find((candidate) => (candidate.textContent ?? "").includes(UNREACHABLE_TEXT));
      if (el === undefined) throw new Error("no save-failure banner");
      return el;
    });
    host.setPut("ok");
    await act(async () => {
      fireEvent.click(within(saveBanner).getByRole("button", { name: "Try again" }));
    });
    await waitFor(() => expect(host.savedBodies().length).toBeGreaterThan(0));
    await enterMode("suggest");
    await settle();
    // (The beforeunload probe above may have started a save of the same
    // bytes too.) Nothing but the edit was saved.
    expect(host.savedBodies().every((b) => b === unsaved)).toBe(true);
    const savedVersion = host.disk.versionId;
    pmTypeText("ZZ", { at: { after: "beta." } });
    requestMode("view");
    await waitFor(() => expect(host.markerPosts()).toBe(1));
    expect(host.markerWrites()[0]).toEqual({ method: "POST", baseVersionId: savedVersion, status: 200 });
    // The suggestion's canonical bytes (which hold the saved edit) are adopted.
    await waitFor(() => expect(getDocString()).toBe(host.disk.content));
    expect(getDocString()).toContain("EDITED");
    await settle(100);
    expect(beforeUnloadPrompts()).toBe(false);
  });

  it("Edit dirty → Read with the PUT failing → Suggest is refused too: Read, the bytes, no suggestion", async () => {
    const host = await openDoc(ORIGINAL, { put: "fail" });
    const unsaved = await editThenRead(host);
    const attempts = host.puts().length;
    requestMode("suggest");
    await waitFor(() => expect(host.puts().length).toBeGreaterThan(attempts));
    await settle();
    await settle();
    expect(modeIndicator()).toBe("view");
    expect(getDocString()).toBe(unsaved);
    expect(beforeUnloadPrompts()).toBe(true);
    expect(host.markerWrites()).toHaveLength(0);
  });

  it("Edit dirty → Suggest with the PUT held: the switch waits in Edit, locked; the save lands, then Suggest, and the suggestion posts against the saved version", async () => {
    const host = await openDoc(ORIGINAL);
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "beta." } });
    const unsaved = getDocString();
    const held = host.holdNextPut();
    requestMode("suggest");
    await settle();
    expect(modeIndicator()).toBe("edit");
    expect(screen.getByRole("button", { name: "Read" }).hasAttribute("disabled")).toBe(true);
    expect(getPmEditor().isEditable).toBe(false);

    await act(async () => {
      held.release();
    });
    await waitFor(() => expect(modeIndicator()).toBe("suggest"));
    expect(host.savedBodies()).toEqual([unsaved]);
    const savedVersion = host.disk.versionId;
    await waitFor(() => expect(getPmEditor().isEditable).toBe(true));
    pmTypeText("ZZ", { at: { after: "alpha." } });
    act(() => {
      tryGetPmHandle()!.flushPendingSuggestions();
    });
    await waitFor(() => expect(host.markerPosts()).toBe(1));
    expect(host.markerWrites()[0]).toEqual({ method: "POST", baseVersionId: savedVersion, status: 200 });
    await waitFor(() => expect(getDocString()).toBe(host.disk.content));
    expect(getDocString()).toContain("EDITED");
  });

  it("Edit dirty → Suggest with the PUT held, another writer moves the doc → 412: Edit, the bytes, the stale banner, no suggestion; 'Save my version' saves the edit", async () => {
    const host = await openDoc(ORIGINAL);
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "beta." } });
    const unsaved = getDocString();
    const held = host.holdNextPut();
    requestMode("suggest");
    await settle();
    expect(modeIndicator()).toBe("edit");
    // Another writer lands while the switch's save is in flight.
    host.disk.content = `${ORIGINAL}\nTheirs.\n`;
    host.disk.versionId = "V-THEIRS";
    await act(async () => {
      held.release();
    });
    await waitFor(() => expect(bannerShown(STALE_TEXT)).toBe(true));
    await settle();
    expect(host.puts().map((p) => p.status)).toEqual([412]);
    expect(modeIndicator()).toBe("edit");
    expect(getDocString()).toBe(unsaved);
    expect(host.markerWrites()).toHaveLength(0);

    const saveMine = await screen.findByRole("button", { name: /Save my version/ });
    await act(async () => {
      fireEvent.click(saveMine);
    });
    await waitFor(() => expect(host.savedBodies()).toHaveLength(1));
    expect(host.savedBodies()[0]).toContain("EDITED");
  });
});

describe("a marker op never posts over unsaved bytes", () => {
  it("Edit, type, the save fails, → Read, a comment from Read: nothing posts, the bytes stay, unsaved work is still flagged", async () => {
    const host = await openDoc(ORIGINAL, { put: "fail" });
    const unsaved = await editThenRead(host);
    mockPmViewSelection("Second paragraph");
    await act(async () => {
      fireSelectionGesture();
    });
    const menu = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-dm-read-selection-menu]");
      if (el === null) throw new Error("no read selection menu");
      return el;
    });
    const attempts = host.puts().length;
    await act(async () => {
      fireEvent.click(within(menu).getByRole("button", { name: "Comment on this selection" }));
    });
    // The comment settles the save first; it fails again, so the composer
    // never opens and nothing is posted.
    await waitFor(() => expect(host.puts().length).toBeGreaterThan(attempts));
    await settle();
    await settle();
    expect(screen.queryByRole("form", { name: "Add comment" })).toBeNull();
    expect(host.markerWrites()).toHaveLength(0);
    expect(getDocString()).toBe(unsaved);
    expect(beforeUnloadPrompts()).toBe(true);
  });

  it("the failure banner's Retry settles the save first: refused while it fails, then the save carries the edit and the op posts against the saved version", async () => {
    const c1 = marker({
      id: "c-1",
      type: "comment",
      status: "open",
      anchor: "First paragraph",
      spliceByteOffset: ORIGINAL.indexOf("First paragraph") + "First paragraph alpha.".length,
    });
    const host = await openDoc(ORIGINAL, { marker: "fail", markers: [c1] });
    // A resolve that cannot reach the host leaves the failure banner and its Retry.
    const toggle = await screen.findByRole("button", { name: /Comments, 1 open/ });
    await act(async () => {
      fireEvent.click(toggle);
    });
    const chip = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-dm-marker-id='c-1']");
      if (el === null) throw new Error("no chip");
      return el;
    });
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Thread actions" }));
    });
    await act(async () => {
      fireEvent.click(within(chip).getByRole("menuitem", { name: "Resolve" }));
    });
    await waitFor(() => expect(markerFailureBanner()).not.toBeNull());
    expect(host.markerWrites().map((w) => w.status)).toEqual(["fail"]);

    // Then an Edit stretch the host does not have yet.
    host.setPut("fail");
    await enterMode("edit");
    pmTypeText(" EDITED", { at: { after: "beta." } });
    const unsaved = getDocString();
    host.setMarker("ok");

    // Retry with the save failing: refused before any marker write.
    await act(async () => {
      fireEvent.click(within(markerFailureBanner()!).getByRole("button", { name: "Try again" }));
    });
    await waitFor(() => expect(host.puts().length).toBe(1));
    await settle();
    await settle();
    expect(host.markerWrites()).toHaveLength(1);
    expect(getDocString()).toBe(unsaved);
    expect(beforeUnloadPrompts()).toBe(true);
    expect(markerFailureBanner()).not.toBeNull();

    // Retry with the network back: the edit is saved first, then the op.
    host.setPut("ok");
    await act(async () => {
      fireEvent.click(within(markerFailureBanner()!).getByRole("button", { name: "Try again" }));
    });
    await waitFor(() => expect(host.markerWrites()).toHaveLength(2));
    // (The beforeunload probe above starts a save of the same bytes too.)
    expect(host.savedBodies().length).toBeGreaterThan(0);
    expect(host.savedBodies().every((b) => b === unsaved)).toBe(true);
    // Accepted: it posted against the saved version (the host 412s any other).
    const write = host.markerWrites()[1]!;
    expect(write).toEqual({ method: "PATCH", baseVersionId: write.baseVersionId, status: 200 });
    expect(write.baseVersionId).not.toBe("V0");
    await settle(100);
    expect(getDocString()).toContain("EDITED");
    expect(beforeUnloadPrompts()).toBe(false);
  });

  /** Edit, open c-1's thread, Resolve with the PATCH held, slip a keystroke
   *  past the posting lock (a programmatic command does), then let the PATCH
   *  land: the op succeeds on the host (V0 → V-M1) over a dirty surface. */
  async function resolveWithSlippedEdit(): Promise<{ host: Host; unsaved: string }> {
    const c1 = marker({
      id: "c-1",
      type: "comment",
      status: "open",
      anchor: "First paragraph",
      spliceByteOffset: ORIGINAL.indexOf("First paragraph") + "First paragraph alpha.".length,
    });
    const host = await openDoc(ORIGINAL, { markers: [c1] });
    await enterMode("edit");
    const toggle = await screen.findByRole("button", { name: /Comments, 1 open/ });
    await act(async () => {
      fireEvent.click(toggle);
    });
    const chip = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-dm-marker-id='c-1']");
      if (el === null) throw new Error("no chip");
      return el;
    });
    const held = host.holdNextMarkerWrite();
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Thread actions" }));
    });
    await act(async () => {
      fireEvent.click(within(chip).getByRole("menuitem", { name: "Resolve" }));
    });
    await settle();
    pmTypeText(" SLIPPED", { at: { after: "beta." } });
    const unsaved = getDocString();
    expect(unsaved).toContain("SLIPPED");
    await act(async () => {
      held.release();
    });
    await waitFor(() => expect(host.markerWrites()).toEqual([{ method: "PATCH", baseVersionId: "V0", status: 200 }]));
    expect(host.disk.versionId).not.toBe("V0");
    return { host, unsaved };
  }

  it("defence in depth: an adopt over bytes that slipped in during the op is deferred — no failed banner, the lock releases, the bytes stay dirty, and the next save meets a 412 against the pre-op base", async () => {
    const { host, unsaved } = await resolveWithSlippedEdit();
    // The op settles without its content and without the locked failed state.
    await waitFor(() => expect(getPmEditor().isEditable).toBe(true));
    await settle(100);
    expect(document.querySelector("[data-dm-adopt-failed]")).toBeNull();
    expect(getPmEditor().isEditable).toBe(true);
    expect(getDocString()).toBe(unsaved);
    expect(host.puts()).toHaveLength(0);

    // Still dirty: the departure probe starts a save, and it reaches the host
    // against the pre-op base (V0), so the host refuses it rather than
    // overwriting the op.
    beforeUnloadPrompts();
    await waitFor(() => expect(host.puts().length).toBeGreaterThan(0));
    await settle(100);
    expect(host.puts()).toHaveLength(1);
    expect(host.puts()[0]).toMatchObject({ content: unsaved, baseVersionId: "V0", status: 412 });
    await waitFor(() => expect(bannerShown(STALE_TEXT)).toBe(true));
    expect(getDocString()).toBe(unsaved);
  });

  it("…then \"Save my version\" saves the bytes holding the slipped edit, and the op's marker stays as the host returned it", async () => {
    const { host, unsaved } = await resolveWithSlippedEdit();
    const opVersion = host.disk.versionId;
    await waitFor(() => expect(getPmEditor().isEditable).toBe(true));
    await settle();
    fireEvent.keyDown(document, { key: "s", metaKey: true });
    await waitFor(() => expect(bannerShown(STALE_TEXT)).toBe(true));
    expect(host.puts().map((p) => ({ base: p.baseVersionId, status: p.status }))).toEqual([{ base: "V0", status: 412 }]);

    const saveMine = await screen.findByRole("button", { name: /Save my version/ });
    await act(async () => {
      fireEvent.click(saveMine);
    });
    await waitFor(() => expect(host.savedBodies()).toHaveLength(1));
    const accepted = host.puts().find((p) => p.status === 200)!;
    expect(accepted.baseVersionId).toBe(opVersion);
    expect(accepted.content).toBe(unsaved);
    expect(accepted.content).toContain("SLIPPED");
    // The resolve stays exactly as the host recorded it.
    expect(host.disk.markers.find((m) => m.id === "c-1")?.status).toBe("resolved");
    await settle(100);
    expect(getDocString()).toBe(unsaved);
    expect(bannerShown(STALE_TEXT)).toBe(false);
    expect(beforeUnloadPrompts()).toBe(false);
  });
});

describe("external adopt re-projects without touching the table", () => {
  it("a fresh serialization of TABLE_DOC differs from its bytes (the hazard the fast path avoids)", async () => {
    await openDoc(TABLE_DOC);
    const schema = getPmEditor().schema;
    const parse = parseMarkdownToPm(TABLE_DOC, schema);
    // Against an unrelated baseline every block is serialized fresh.
    const fresh = serializeDocument(parseMarkdownToPm("", schema), parse.doc);
    expect(fresh).not.toBe(TABLE_DOC);
  });

  it("Edit, external change lands: untouched, no PUT; a later paragraph edit keeps the table verbatim against the adopted base", async () => {
    const host = await openDoc(TABLE_DOC);
    await enterMode("edit");
    host.disk.content = TABLE_DOC_2;
    host.disk.versionId = "V-EXT";
    await host.pushFileChanged();
    await waitFor(() => expect(getDocString()).toBe(TABLE_DOC_2));
    expect(tryGetPmHandle()!.isEdited()).toBe(false);
    await settle();
    expect(host.puts()).toHaveLength(0);

    pmTypeText(" X", { at: { after: "omega." } });
    requestMode("view");
    await waitFor(() => expect(host.puts().length).toBe(1));
    const put = host.puts()[0]!;
    expect(put.status).toBe(200);
    expect(put.baseVersionId).toBe("V-EXT");
    expect(put.content).toBe(TABLE_DOC_2.replace("omega.", "omega. X"));
  });

  it("Read → Edit → Suggest → Read → Code on the table doc saves nothing; Code shows the host bytes", async () => {
    const host = await openDoc(TABLE_DOC);
    // A selection-only transaction in Read (TrailingNode and other appenders).
    act(() => {
      getPmEditor().commands.setTextSelection(3);
    });
    await enterMode("edit");
    act(() => {
      const editor = getPmEditor();
      let cellPos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (cellPos === -1 && node.isText && node.text === "c") cellPos = pos;
        return cellPos === -1;
      });
      if (cellPos !== -1) editor.commands.setTextSelection(cellPos + 1);
    });
    await enterMode("suggest");
    requestMode("view");
    await waitFor(() => expect(modeIndicator()).toBe("view"));
    await enterMode("code");
    await settle();
    expect(host.puts()).toHaveLength(0);
    expect(getCmView().state.doc.toString()).toBe(TABLE_DOC);
  });

  it("an external adopt before the progressive hydration finishes lands the adopted bytes, untouched; Code entry saves nothing", async () => {
    const para = (i: number): string => `Paragraph ${i} ${"lorem ipsum dolor sit amet ".repeat(8)}\n\n`;
    const big = `# Big\n\n${Array.from({ length: 200 }, (_, i) => para(i)).join("")}${TABLE}`;
    const big2 = big.replace("Paragraph 150", "Paragraph 150 EXTERNAL");
    expect(big.length).toBeGreaterThan(16_384 * 2);
    const host = await openDoc(big);
    // The adopt meets a progressive projection with blocks still pending.
    expect(hasPendingBlocks(tryGetPmHandle()!.getParse())).toBe(true);
    host.disk.content = big2;
    host.disk.versionId = "V-EXT";
    await host.pushFileChanged();
    await waitFor(() => expect(getDocString()).toBe(big2));
    expect(tryGetPmHandle()!.isEdited()).toBe(false);
    await settle(200);
    expect(getDocString()).toBe(big2);
    expect(tryGetPmHandle()!.isEdited()).toBe(false);
    await enterMode("code");
    await settle();
    expect(host.puts()).toHaveLength(0);
    expect(getCmView().state.doc.toString()).toBe(big2);
  });

  it("Suggest with pending marks, then an external adopt: the pre-adopt flush posts the pending region exactly once, with no leak signal", async () => {
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    const host = await openDoc(ORIGINAL);
    await enterMode("suggest");
    pmTypeText("ZZ", { at: { after: "alpha." } });
    expect(scanPendingRegions(getPmEditor().state.doc).length).toBeGreaterThan(0);
    host.disk.content = `${ORIGINAL}\nExternal line.\n`;
    host.disk.versionId = "V-EXT";
    await host.pushFileChanged();
    await settle(100);
    await settle(100);
    // One POST, against the adopted base, accepted; the surface adopted it.
    expect(host.markerWrites()).toEqual([{ method: "POST", baseVersionId: "V-EXT", status: 200 }]);
    expect(getDocString()).toBe(host.disk.content);
    expect(scanPendingRegions(getPmEditor().state.doc).length).toBe(0);
    expect(errors.filter((e) => /leak|pending_dropped|wipe pending/.test(e))).toEqual([]);
    expect(host.puts()).toHaveLength(0);
  });
});
