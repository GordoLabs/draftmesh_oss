// @vitest-environment jsdom
//
// JSON document support, web-app slice: mode gating, the pretty view, and the
// `window.draftmesh` data bridge's HOST half.
//
// `.json` documents are DATA STORES, not prose: they carry no markers at all
// (no comments, no suggestions, no approve / request-changes), so the whole
// marker surface is gated off through contracts' `supportsMarkers` rather than
// a hand-rolled format check. What they DO keep is Viewing (a read-only
// collapsible JsonTreeView), an editable Code view, and History.
//
// The bridge half: a sandboxed HTML doc asks its host for workspace JSON with
// `{dm:"read-json"}` and the host answers over its own authenticated daemon
// session — and a `workspace.file.changed` event for any `.json` path is
// pushed back into the frame as `{dm:"json-changed"}` so an open dashboard
// re-reads.
//
// Each test uses its OWN workspace id: doc-mode-memory.ts is a module-level
// Map that persists for the lifetime of this file's process, so a shared
// ws/path would let one test's remembered mode leak into the next. (Same
// reasoning as document-view-html-format.test.tsx, whose harness this file
// mirrors.)

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { rememberMode } from "../src/ui/doc-mode-memory";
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
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { ARMING_MS } from "../src/ui/json-write-confirm-dialog";
import { getCmView, endSelectionGesture } from "./cm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// jsdom has no layout engine; CM6 reaches for DOM APIs it doesn't implement.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({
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
// FakeWebSocket (mirrors remote-update-banner.test.tsx) — the only way to
// drive a real `workspace.file.changed` frame through connection-screens.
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
// Fixtures
// ---------------------------------------------------------------------------

const JSON_PATH = "data.json";
const JSON_CONTENT = '{"title": "Q3 dashboard", "rows": [{"id": 1, "name": "Ada"}]}';
const HTML_PATH = "dashboard.html";
const HTML_CONTENT = "<h1>Dashboard</h1>\n";
const PYTHON_PATH = "scripts/check.py";
const PYTHON_CONTENT =
  '#!/usr/bin/env python3\n# <script>globalThis.__dmScriptExecuted = true</script>\nprint("<!--dm:comment id=literal --> café")\n';
// A Google reference pointer (`.gdoc`): with no Google connector on the hosted
// service (#1407 Wave D) it opens in the same read-only JSON tree.
const GREF_PATH = "refs/plan.gdoc";
const GREF_CONTENT = '{"url": "https://docs.google.com/document/d/abc123/edit", "doc_id": "abc123"}';
const SHELL_PATH = "scripts/deploy.sh";
const SHELL_CONTENT =
  '#!/bin/sh\n# **literal markdown** and {"json":true}\nprintf \'%s\\n\' \'<h1 data-dm-script-heading>not rendered</h1>\'\n';

type RouteMap = RequestHandler[];

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSJSON${tag.padEnd(18, "0").slice(0, 18).toUpperCase()}`,
    path: `/Users/json/${tag}`,
  });
}

function doc(path: string) {
  return { path, byteSize: 512, modifiedAt: "2026-08-08T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function frameTokenResponse(token: string): Response {
  return new Response(JSON.stringify({ token, url: `/doc-frame/${token}` }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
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
  const segments = path.split("/").filter((s) => s.length > 0);
  const leafName = segments.pop() ?? path;
  const tree = await screen.findByRole("tree");
  let folderPath = "";
  for (const segment of segments) {
    folderPath = folderPath === "" ? segment : `${folderPath}/${segment}`;
    const currentFolderPath = folderPath;
    await waitFor(() => {
      const folder = tree.querySelector<HTMLElement>(
        `[data-dm-folder-path="${currentFolderPath}"]`
      );
      if (!folder) throw new Error(`no folder treeitem for ${currentFolderPath}`);
      if (folder.getAttribute("aria-expanded") !== "true") fireEvent.click(folder);
    });
  }
  await waitFor(() => {
    const items = within(tree).getAllByRole("treeitem");
    const leaf = items.find(
      (item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName)
    );
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/**
 * Open a workspace holding `data.json` + `dashboard.html` and click into one of
 * them. The CM6 host stays mounted in every mode (only hidden behind the
 * pretty view / render frame), so it is a valid readiness gate throughout.
 */
async function openDocIn(
  tag: string,
  which: string,
  opts: { jsonContent?: string; pythonContent?: string; shellContent?: string } = {}
): Promise<ReturnType<typeof wsSummary>> {
  const ws = makeWs(tag);
  let tokenCount = 0;
  const routes: RouteMap = [
    http.post(`*/v1/workspaces/${ws.ws}/doc-frame-token`, () => frameTokenResponse(`tok-${++tokenCount}`)),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${JSON_PATH}`, () =>
        docReadResponse({
          content: opts.jsonContent ?? JSON_CONTENT,
          markers: [],
          versionId: "V0",
        })),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${HTML_PATH}`, () => docReadResponse({ content: HTML_CONTENT, markers: [], versionId: "V0" })),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${GREF_PATH}`, () => docReadResponse({ content: GREF_CONTENT, markers: [], versionId: "V0" })),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${PYTHON_PATH}`, () =>
        docReadResponse({
          content: opts.pythonContent ?? PYTHON_CONTENT,
          markers: [],
          versionId: "V0",
        })),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${SHELL_PATH}`, () =>
        docReadResponse({
          content: opts.shellContent ?? SHELL_CONTENT,
          markers: [],
          versionId: "V0",
        })),
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
        docsPageResponse(
          [doc(JSON_PATH), doc(HTML_PATH), doc(PYTHON_PATH), doc(SHELL_PATH), doc(GREF_PATH)],
          null
        )),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse()),
  ];
  await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
  await pickWorkspace(ws);
  await openDocument(which);
  // The file's first mount pays the cold load of the editor and JSON tree
  // (about 1.3-1.8 s on a 4-core runner), past waitFor's 1 s default.
  await waitFor(() => {
    expect(document.querySelector('[data-testid="cm-host"]')).not.toBeNull();
  }, { timeout: 5000 });
  return ws;
}

function currentModeIndicator(): string | null {
  return (
    document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator") ??
    null
  );
}

function modeGroupButtonNames(): string[] {
  const group = screen.getByRole("group", { name: "Document mode" });
  return within(group)
    .getAllByRole("button")
    .map((b) => (b.textContent ?? "").trim());
}

function jsonTree(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-dm-json-tree]");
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
  vi.restoreAllMocks();
  FakeWebSocket.instances = [];
  if (originalWebSocket === undefined) {
    delete (globalThis as Record<string, unknown>)["WebSocket"];
  } else {
    (globalThis as Record<string, unknown>)["WebSocket"] = originalWebSocket;
  }
});

// ---------------------------------------------------------------------------
// Case 1: Viewing is the pretty tree, and the whole marker surface is gone
// ---------------------------------------------------------------------------

describe("json docs: mode gating and marker-free UI", () => {
  it("opens in Viewing with the JSON tree, offering only Viewing + Code", async () => {
    await openDocIn("open", JSON_PATH);

    expect(currentModeIndicator()).toBe("view");
    expect(modeGroupButtonNames()).toEqual(["Read", "Source"]);
    expect(screen.queryByRole("button", { name: "Suggest" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();

    const tree = jsonTree();
    expect(tree).not.toBeNull();
    expect(within(tree as HTMLElement).getByText("title")).toBeTruthy();
    expect(within(tree as HTMLElement).getByText('"Q3 dashboard"')).toBeTruthy();

    // The CM6 stack stays mounted (marker adoption/save plumbing hangs off it)
    // but hidden behind the tree — same discipline as the HTML render frame.
    const host = document.querySelector('[data-testid="cm-host"]');
    expect(host).not.toBeNull();
    expect(host?.closest("div[hidden]")).not.toBeNull();

    // No HTML frame for a json doc.
    expect(document.querySelector("[data-dm-html-doc-frame]")).toBeNull();
  });

  it("opens a Google reference (.gdoc) in the same JSON tree, offering only Viewing + Code", async () => {
    await openDocIn("gref", GREF_PATH);

    expect(currentModeIndicator()).toBe("view");
    expect(modeGroupButtonNames()).toEqual(["Read", "Source"]);
    const tree = jsonTree();
    expect(tree).not.toBeNull();
    expect(within(tree as HTMLElement).getByText("doc_id")).toBeTruthy();
    expect(within(tree as HTMLElement).getByText('"abc123"')).toBeTruthy();
    // The CM6 stack stays mounted but hidden behind the tree, as for json.
    expect(document.querySelector('[data-testid="cm-host"]')?.closest("div[hidden]")).not.toBeNull();
  });

  it("hides comments and sign-off entirely, but keeps History", async () => {
    await openDocIn("nomarkers", JSON_PATH);

    // Comments toggle (sticky doc bar) — absent, in either label state.
    expect(screen.queryByRole("button", { name: /Comments, \d+ open/ })).toBeNull();
    // Form reply exports comments as an agent handoff — inapplicable to a
    // data doc, so the control is gone, not just zero-count.
    expect(screen.queryByRole("button", { name: /Form reply/ })).toBeNull();
    // The sign-off toolbar — absent. A JSON data store is not something you
    // approve, so neither Approve nor the asked-you line has anything to sit
    // in. (Request changes left the toolbar entirely in #333.)
    expect(document.querySelector("[data-dm-approvals]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(document.querySelector("[data-dm-signoff-asked-you]")).toBeNull();

    // History survives — free from git capture and the honest answer to
    // "who changed the data".
    expect(screen.getByRole("button", { name: "Version history" })).toBeTruthy();

    // #447: the ⋯ menu's "Version history" row is for markdown docs only —
    // this doc already has the bar's clock toggle, and one verb gets one door.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    });
    const menu = await screen.findByRole("menu", { name: "Document actions" });
    expect(within(menu).queryByRole("menuitem", { name: "Version history" })).toBeNull();
  });

  it("clamps a remembered Editing mode to Viewing on open", async () => {
    const ws = makeWs("remedit");
    rememberMode(ws.ws, JSON_PATH, "edit");
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/${JSON_PATH}`, () => docReadResponse({ content: JSON_CONTENT, markers: [], versionId: "V0" })),
      http.get(`*/v1/workspaces/${ws.ws}/docs`, () => docsPageResponse([doc(JSON_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([ws])),
      http.get("*/v1/info", () => infoResponse()),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace(ws);
    await openDocument(JSON_PATH);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="cm-host"]')).not.toBeNull();
    });

    expect(currentModeIndicator()).toBe("view");
    expect(document.querySelector(".ProseMirror")).toBeNull();
    expect(jsonTree()).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Case 2: Code view is EDITABLE (unlike HTML) but still marker-free
// ---------------------------------------------------------------------------

describe("json docs: Code view", () => {
  it("is editable — the buffer is not read-only", async () => {
    await openDocIn("code", JSON_PATH);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
    });
    expect(currentModeIndicator()).toBe("code");
    // The tree yields to the raw buffer.
    expect(jsonTree()).toBeNull();

    // Unlike an HTML doc's source view, a json doc's Code view is where the
    // data is actually edited.
    expect(getCmView().state.readOnly).toBe(false);
  });

  it("offers no selection bubble at all — a data file carries no comments", async () => {
    await openDocIn("nobubble", JSON_PATH);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
    });

    const view = getCmView();
    await act(async () => {
      view.dispatch({ selection: { anchor: 2, head: 9 } });
      endSelectionGesture();
    });

    // For markdown/html this selection summons the bubble (Comment, plus
    // formatting for markdown). For json there is nothing to summon.
    expect(document.querySelector("[data-dm-bubble-toolbar]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Scripts are literal source: Code-first, markerless, and never rendered
// ---------------------------------------------------------------------------

describe("python and shell docs: literal Code surface", () => {
  it.each([
    ["python", PYTHON_PATH, PYTHON_CONTENT],
    ["shell", SHELL_PATH, SHELL_CONTENT],
  ] as const)(
    "%s opens in editable Code with exact source and no prose, marker, export, or render surface",
    async (format, path, source) => {
      delete (globalThis as Record<string, unknown>)["__dmScriptExecuted"];
      await openDocIn(`script-${format}`, path);

      expect(currentModeIndicator()).toBe("code");
      expect(modeGroupButtonNames()).toEqual(["Read", "Source"]);
      expect(screen.queryByRole("button", { name: "Suggest" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Export" })).toBeNull();
      expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Comments, \d+ open/ })).toBeNull();
      expect(screen.queryByRole("button", { name: /Form reply/ })).toBeNull();
      expect(document.querySelector("[data-dm-approvals]")).toBeNull();

      const view = getCmView();
      expect(view.state.doc.toString()).toBe(source);
      expect(view.state.readOnly).toBe(false);

      await act(async () => {
        view.dispatch({ selection: { anchor: 2, head: Math.min(24, source.length) } });
        endSelectionGesture();
      });
      expect(document.querySelector("[data-dm-bubble-toolbar]")).toBeNull();

      expect(document.querySelector(".ProseMirror")).toBeNull();
      expect(document.querySelector("[data-dm-html-doc-frame]")).toBeNull();
      expect(jsonTree()).toBeNull();
      expect(document.querySelector("[data-dm-script-heading]")).toBeNull();
      expect((globalThis as Record<string, unknown>)["__dmScriptExecuted"]).toBeUndefined();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Read" }));
      });
      expect(currentModeIndicator()).toBe("view");
      expect(getCmView().state.doc.toString()).toBe(source);
      expect(getCmView().state.readOnly).toBe(true);
      expect(document.querySelector(".ProseMirror")).toBeNull();
    }
  );

  it.each([
    { format: "python", path: PYTHON_PATH, staleMode: "edit" as const },
    { format: "shell", path: SHELL_PATH, staleMode: "suggest" as const },
  ])("$format clamps a remembered $staleMode prose mode to Code", async ({ path, staleMode }) => {
    const ws = makeWs(`stale-${staleMode}`);
    rememberMode(ws.ws, path, staleMode);
    const source = path === PYTHON_PATH ? PYTHON_CONTENT : SHELL_CONTENT;
    const routes: RouteMap = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/${path}`, () => docReadResponse({ content: source, markers: [], versionId: "V0" })),
      http.get(`*/v1/workspaces/${ws.ws}/docs`, () => docsPageResponse([doc(path)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([ws])),
      http.get("*/v1/info", () => infoResponse()),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes) as unknown as typeof fetch));
    await pickWorkspace(ws);
    await openDocument(path);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="cm-host"]')).not.toBeNull();
    });

    expect(currentModeIndicator()).toBe("code");
    expect(getCmView().state.doc.toString()).toBe(source);
    expect(document.querySelector(".ProseMirror")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Case 3: invalid JSON is tolerated on read — notice + raw content
// ---------------------------------------------------------------------------

describe("json docs: invalid content", () => {
  it("shows the Invalid JSON notice with the raw file rather than an error screen", async () => {
    await openDocIn("broken", JSON_PATH, { jsonContent: "{broken" });

    expect(currentModeIndicator()).toBe("view");
    const tree = jsonTree();
    expect(tree).not.toBeNull();
    const notice = within(tree as HTMLElement)
      .getAllByRole("status")
      .find((el) => /^Invalid JSON/.test(el.textContent ?? ""));
    expect(notice).toBeTruthy();
    expect(within(tree as HTMLElement).getByText("{broken")).toBeTruthy();

    // Code view is still reachable so the user can fix it.
    expect(screen.getByRole("button", { name: "Source" })).toBeTruthy();

    // …and THIS surface says so. JsonTreeView's default hint deliberately
    // names only an external editor, so that it stays true on surfaces with no
    // mode switch (the phone reader has none); desktop opts into the more
    // specific line. Pinned here because dropping the `recoveryHint` prop at
    // the call site would otherwise downgrade this notice to the generic
    // advice with a fully green suite — the /^Invalid JSON/ match above
    // passes either way.
    expect(notice?.textContent ?? "").toContain("Fix it in Code view");
  });
});

// ---------------------------------------------------------------------------
// Case 4: the data bridge — read-json round trip + json-changed push
// ---------------------------------------------------------------------------

function frameEl(): HTMLIFrameElement {
  const el = document.querySelector("[data-dm-html-doc-frame] iframe") as HTMLIFrameElement | null;
  expect(el).not.toBeNull();
  return el as HTMLIFrameElement;
}

async function postFromFrame(data: unknown, source: Window | null): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", { data, source, origin: "null" } as MessageEventInit)
    );
  });
}

describe("json data bridge (host half)", () => {
  it("answers a frame's read-json with the parsed workspace data", async () => {
    await openDocIn("bridge", HTML_PATH);
    await waitFor(() => {
      expect(document.querySelector("[data-dm-html-doc-frame] iframe")).not.toBeNull();
    });

    const fw = frameEl().contentWindow!;
    const posted: unknown[] = [];
    vi.spyOn(fw, "postMessage").mockImplementation((msg: unknown) => {
      posted.push(msg);
    });

    await postFromFrame({ dm: "read-json", id: "r1", path: JSON_PATH }, fw);

    await waitFor(() => {
      expect(posted).toContainEqual({
        dm: "read-json-result",
        id: "r1",
        ok: true,
        data: { title: "Q3 dashboard", rows: [{ id: 1, name: "Ada" }] },
      });
    });
  });

  it("refuses a non-json path — an HTML doc can never read prose through the bridge", async () => {
    await openDocIn("bridgerefuse", HTML_PATH);
    await waitFor(() => {
      expect(document.querySelector("[data-dm-html-doc-frame] iframe")).not.toBeNull();
    });

    const fw = frameEl().contentWindow!;
    const posted: unknown[] = [];
    vi.spyOn(fw, "postMessage").mockImplementation((msg: unknown) => {
      posted.push(msg);
    });

    await postFromFrame({ dm: "read-json", id: "r2", path: HTML_PATH }, fw);

    await waitFor(() => {
      expect(posted).toContainEqual({
        dm: "read-json-result",
        id: "r2",
        ok: false,
        error: "unsupported_path",
      });
    });
  });

  it("ignores a read-json from a window that is not the frame", async () => {
    await openDocIn("bridgespoof", HTML_PATH);
    await waitFor(() => {
      expect(document.querySelector("[data-dm-html-doc-frame] iframe")).not.toBeNull();
    });

    const fw = frameEl().contentWindow!;
    const posted: unknown[] = [];
    vi.spyOn(fw, "postMessage").mockImplementation((msg: unknown) => {
      posted.push(msg);
    });

    await postFromFrame({ dm: "read-json", id: "r3", path: JSON_PATH }, window);
    // Give any (incorrectly) started answer a chance to land.
    await act(async () => {
      await Promise.resolve();
    });
    expect(posted).toEqual([]);
  });

  it("pushes json-changed into the frame when the daemon reports a .json file changed", async () => {
    const ws = await openDocIn("changed", HTML_PATH);
    await waitFor(() => {
      expect(document.querySelector("[data-dm-html-doc-frame] iframe")).not.toBeNull();
    });

    const fw = frameEl().contentWindow!;
    const posted: unknown[] = [];
    vi.spyOn(fw, "postMessage").mockImplementation((msg: unknown) => {
      posted.push(msg);
    });

    const socket = lastSocket();
    await act(async () => {
      if (socket.readyState !== 1) socket.simulateOpen();
      socket.pushFrame(
        JSON.stringify({ type: "workspace.file.changed", ws: ws.ws, path: JSON_PATH })
      );
    });

    await waitFor(() => {
      expect(posted).toContainEqual({ dm: "json-changed", path: JSON_PATH });
    });

    // A markdown/html change is NOT a data change — the dashboard must not be
    // told to re-read for it.
    posted.length = 0;
    await act(async () => {
      socket.pushFrame(
        JSON.stringify({ type: "workspace.file.changed", ws: ws.ws, path: "notes.md" })
      );
    });
    expect(posted).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Case 5: the WRITE half of the bridge (issue #132) — every write goes through
// the host's own confirm dialog, and nothing else can reach the PUT.
//
// These are integration assertions through DocumentView deliberately: the
// gates, the dialog, and the PUT each pass their own unit tests, but the
// property that matters — a framed document cannot cause a write without a
// user act — only exists in the wiring between them. So the fake request log
// is asserted on directly: "no PUT was issued" is a first-class assertion
// here, not an inference from a posted error code.
// ---------------------------------------------------------------------------

/** The versionId the JSON doc's GET reports — deliberately distinct from the
 * host HTML doc's "V0" so a PUT carrying it proves the base came from the
 * prepare-time read of the TARGET, not from whatever the view had loaded. */
const JSON_VERSION = "V-JSON-7";

interface WriteHarness {
  ws: ReturnType<typeof wsSummary>;
  fetchMock: ReturnType<typeof mswFetch>;
  /** Everything posted into the frame since the harness was built. */
  posted: unknown[];
  frameWindow: Window;
}

/** Requests the app actually issued, as `${METHOD} ${pathname}` + parsed body. */
function requestLog(
  fetchMock: ReturnType<typeof mswFetch>
): { method: string; path: string; body: unknown }[] {
  return fetchMock.mock.calls.map((call) => {
    const url = new URL(String(call[0]));
    const init = (call[1] ?? {}) as RequestInit;
    let body: unknown = null;
    if (typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    return { method: (init.method ?? "GET").toUpperCase(), path: url.pathname, body };
  });
}

/** ANY write the app issued, whatever the path — the literal form of "no write
 * without an approval". Path-scoped filters would let a leak to a
 * differently-encoded path read as clean; nothing in these tests edits a
 * document, so a non-empty list is always the bug. */
function allPuts(
  fetchMock: ReturnType<typeof mswFetch>
): { method: string; path: string; body: unknown }[] {
  return requestLog(fetchMock).filter((r) => r.method === "PUT");
}

function jsonPuts(
  fetchMock: ReturnType<typeof mswFetch>,
  ws: ReturnType<typeof wsSummary>
): { method: string; path: string; body: unknown }[] {
  return requestLog(fetchMock).filter(
    (r) => r.method === "PUT" && r.path === `/v1/workspaces/${ws.ws}/docs/${JSON_PATH}`
  );
}

/**
 * Open `dashboard.html` in a workspace that also holds `data.json`, with the
 * JSON doc's PUT routed to a caller-supplied handler, and start capturing what
 * the host posts back into the frame.
 */
async function openForWrite(
  tag: string,
  opts: { put?: () => Response | Promise<Response> } = {}
): Promise<WriteHarness> {
  const ws = makeWs(tag);
  let tokenCount = 0;
  const routes: RouteMap = [
    http.post(`*/v1/workspaces/${ws.ws}/doc-frame-token`, () => frameTokenResponse(`tok-${++tokenCount}`)),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${JSON_PATH}`, () =>
        docReadResponse({ content: JSON_CONTENT, markers: [], versionId: JSON_VERSION })),
    http.put(`*/v1/workspaces/${ws.ws}/docs/${JSON_PATH}`, opts.put ??
        (() => docSaveResponse("V-JSON-8"))),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${HTML_PATH}`, () => docReadResponse({ content: HTML_CONTENT, markers: [], versionId: "V0" })),
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () => docsPageResponse([doc(JSON_PATH), doc(HTML_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse()),
  ];
  const fetchMock = mswFetch(...routes);
  await renderAndSettle(storeWith(fetchMock as unknown as typeof fetch));
  await pickWorkspace(ws);
  await openDocument(HTML_PATH);
  await waitFor(() => {
    expect(document.querySelector("[data-dm-html-doc-frame] iframe")).not.toBeNull();
  });

  // jsdom REPLACES an iframe's contentWindow once it navigates to the freshly
  // minted `/doc-frame/{token}` src, and that navigation lands a tick after
  // the element appears. Settling here — before capturing the window to spy
  // on and to post as `event.source` — is what keeps the spy attached to the
  // same window the host will actually post into.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const frameWindow = frameEl().contentWindow!;
  const posted: unknown[] = [];
  vi.spyOn(frameWindow, "postMessage").mockImplementation((msg: unknown) => {
    posted.push(msg);
  });
  return { ws, fetchMock, posted, frameWindow };
}

function confirmDialog(): HTMLElement {
  // The dialog is portalled to document.body (out of the prose container,
  // whose sticky doc bar outranks an in-place z-50), so `screen` — which
  // queries document.body — is the query root that still finds it.
  return screen.getByRole("dialog");
}

async function awaitDialog(): Promise<HTMLElement> {
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).not.toBeNull();
  });
  return confirmDialog();
}

function saveButton(dialog: HTMLElement): HTMLButtonElement {
  return within(dialog).getByRole("button", { name: "Save" }) as HTMLButtonElement;
}

/** Let the dialog's anti-click-redress arming delay elapse. Real timers, in an
 * `act` — RTL's `waitFor` (used throughout this file) does not cooperate with
 * fake timers without extra configuration. */
async function armDialog(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ARMING_MS + 50));
  });
}

/**
 * Wait out the arming delay, then confirm. Deliberately makes no assertion
 * about the pre-armed state: `awaitDialog` polls, so on a loaded machine the
 * dialog can first be observed after ARMING_MS has already passed. The arming
 * property gets its own test, where the timing IS the subject.
 */
async function clickSave(dialog: HTMLElement): Promise<void> {
  await armDialog();
  await act(async () => {
    fireEvent.click(saveButton(dialog));
  });
}

const SAMPLE_WRITE = { title: "Q4 dashboard", rows: [{ id: 2, name: "Grace" }] };
const SAMPLE_WRITE_BYTES = `${JSON.stringify(SAMPLE_WRITE, null, 2)}\n`;

/** A second, visibly different payload. Whenever a test needs to prove that a
 * dialog on screen belongs to the SECOND ask rather than being the first ask's
 * dialog left standing, the preview bytes are the discriminator. */
const SECOND_WRITE = { title: "Q1 dashboard", rows: [{ id: 3, name: "Linus" }] };
const SECOND_WRITE_BYTES = `${JSON.stringify(SECOND_WRITE, null, 2)}\n`;

/** Let the dialog's initial-focus `requestAnimationFrame` run. Two frames, not
 * one, so ordering against the effect's own rAF never matters — and both
 * together are ~32 ms, comfortably inside the arming window the focus-trap test
 * needs to still be open. */
async function flushDialogFocus(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

function declineButton(dialog: HTMLElement): HTMLButtonElement {
  return within(dialog).getByRole("button", { name: "Don't save" }) as HTMLButtonElement;
}

/** The portalled backdrop — the dialog's own parent, which is where the
 * click-outside handler lives. Reached through the dialog rather than by
 * querying `role="presentation"` globally, so an unrelated presentation node
 * elsewhere in the tree can never be mistaken for it. */
function backdropOf(dialog: HTMLElement): HTMLElement {
  const backdrop = dialog.parentElement;
  expect(backdrop).not.toBeNull();
  expect((backdrop as HTMLElement).getAttribute("role")).toBe("presentation");
  return backdrop as HTMLElement;
}

/**
 * Re-capture the (new) frame window after the doc frame has been unmounted and
 * remounted, spying on it the way `openForWrite` spies on the first one.
 * Viewing→Code→Viewing mints a fresh token, so jsdom navigates the new iframe
 * and hands out a DIFFERENT contentWindow — posting as the stale one would be
 * refused by the bridge's source check and prove nothing.
 */
async function recaptureFrame(): Promise<{ frameWindow: Window; posted: unknown[] }> {
  await waitFor(() => {
    expect(document.querySelector("[data-dm-html-doc-frame] iframe")).not.toBeNull();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const frameWindow = frameEl().contentWindow!;
  const posted: unknown[] = [];
  vi.spyOn(frameWindow, "postMessage").mockImplementation((msg: unknown) => {
    posted.push(msg);
  });
  return { frameWindow, posted };
}

describe("json data bridge: write-json goes through the host confirm dialog", () => {
  it("surfaces the host confirm dialog, naming the target path", async () => {
    const h = await openForWrite("wprompt");

    await postFromFrame(
      { dm: "write-json", id: "w1", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );

    const dialog = await awaitDialog();
    // The dialog is the HOST's, rendered outside the frame — it names the
    // target and previews the exact bytes that a confirm would write.
    // One line, led by the path and the size delta (epic #406 Phase 3).
    expect(dialog.textContent ?? "").toContain(`${JSON_PATH} · `);
    expect(dialog.textContent ?? "").toMatch(/\(\+\d/);
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Don't save" })).toBeTruthy();
    // The bytes are one click away, not on screen by default.
    const disclosure = within(dialog).getByRole("button", { name: "Show what will be written" });
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(document.getElementById("json-write-preview")?.hasAttribute("hidden")).toBe(true);
    expect(dialog.querySelector("pre")?.textContent).toBe(SAMPLE_WRITE_BYTES);

    // Merely ASKING never writes: the only doc traffic so far is the
    // prepare-time read.
    expect(allPuts(h.fetchMock)).toEqual([]);
    // …and nothing has been answered to the frame yet — the ask is pending on
    // the user, not resolved.
    expect(h.posted).toEqual([]);
  });

  it("Save issues the PUT with the prepare-time baseVersionId and answers ok", async () => {
    const h = await openForWrite("wsave");

    await postFromFrame(
      { dm: "write-json", id: "w2", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    const dialog = await awaitDialog();

    await clickSave(dialog);

    await waitFor(() => {
      expect(h.posted).toContainEqual({ dm: "write-json-result", id: "w2", ok: true });
    });

    const puts = jsonPuts(h.fetchMock, h.ws);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.body).toEqual({
      content: SAMPLE_WRITE_BYTES,
      // Pinned from the GET the PREPARE step made against the target doc — not
      // the host document's own version — so the write is staleness-checked
      // against what the dialog previewed.
      baseVersionId: JSON_VERSION,
    });

    // The dialog is gone once the choice is made.
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("Don't save answers denied AND issues no PUT at all", async () => {
    const h = await openForWrite("wdeny");

    await postFromFrame(
      { dm: "write-json", id: "w3", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    const dialog = await awaitDialog();

    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Don't save" }));
    });

    await waitFor(() => {
      expect(h.posted).toContainEqual({
        dm: "write-json-result",
        id: "w3",
        ok: false,
        error: "denied",
      });
    });

    // THE property: no write without an approval. Asserted on the request log
    // itself, because a "denied" answer to the frame would look identical if a
    // PUT had leaked out beside it — and asserted over EVERY PUT, not just
    // ones on the target path, so a leak to a mis-encoded path still fails.
    expect(allPuts(h.fetchMock)).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("Escape declines exactly as Don't save does", async () => {
    const h = await openForWrite("wesc");

    await postFromFrame(
      { dm: "write-json", id: "w4", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    const dialog = await awaitDialog();

    await act(async () => {
      fireEvent.keyDown(dialog, { key: "Escape" });
    });

    await waitFor(() => {
      expect(h.posted).toContainEqual({
        dm: "write-json-result",
        id: "w4",
        ok: false,
        error: "denied",
      });
    });
    expect(allPuts(h.fetchMock)).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("refuses a second ask while the first dialog is open, with busy", async () => {
    const h = await openForWrite("wbusy");

    await postFromFrame(
      { dm: "write-json", id: "w5", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    await awaitDialog();

    await postFromFrame(
      { dm: "write-json", id: "w6", path: JSON_PATH, data: { other: true } },
      h.frameWindow
    );

    await waitFor(() => {
      expect(h.posted).toContainEqual({
        dm: "write-json-result",
        id: "w6",
        ok: false,
        error: "busy",
      });
    });

    // Exactly one dialog — the second ask never stacked one, and the one on
    // screen is still the FIRST ask's (its payload, its id).
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(confirmDialog().querySelector("pre")?.textContent).toBe(SAMPLE_WRITE_BYTES);
    expect(allPuts(h.fetchMock)).toEqual([]);
  });

  it("refuses an unsupported path with no dialog and no write", async () => {
    const h = await openForWrite("wpath");

    await postFromFrame(
      { dm: "write-json", id: "w7", path: "notes.md", data: SAMPLE_WRITE },
      h.frameWindow
    );

    await waitFor(() => {
      expect(h.posted).toContainEqual({
        dm: "write-json-result",
        id: "w7",
        ok: false,
        error: "unsupported_path",
      });
    });

    // Refused at the gate: the user is never asked to authorize a write the
    // bridge would not perform anyway, and no doc traffic is generated for it.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(requestLog(h.fetchMock).filter((r) => r.path.endsWith("/docs/notes.md"))).toEqual([]);
    expect(allPuts(h.fetchMock)).toEqual([]);

    // …and the latch is released, so a legitimate ask still works afterwards.
    await postFromFrame(
      { dm: "write-json", id: "w8", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    await awaitDialog();
  });

  it("maps a stale-base 412 to conflict", async () => {
    const h = await openForWrite("wconflict", {
      // A real 412 envelope (built from contracts, never re-derived) — the
      // `conflict` mapping keys off `code`, so a hand-rolled body would prove
      // nothing about the production path.
      put: () => staleResponse(),
    });

    await postFromFrame(
      { dm: "write-json", id: "w9", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    const dialog = await awaitDialog();
    await clickSave(dialog);

    await waitFor(() => {
      expect(h.posted).toContainEqual({
        dm: "write-json-result",
        id: "w9",
        ok: false,
        error: "conflict",
      });
    });
    expect(jsonPuts(h.fetchMock, h.ws)).toHaveLength(1);
  });

  it("Save is inert until the arming delay elapses — click-redress defence", async () => {
    // The FRAME chooses when this dialog appears, with no preceding host-side
    // gesture. That invites baiting the user into a double-click whose second
    // click lands on Save the instant the dialog mounts. The property under
    // test is behavioural, not cosmetic: a click inside the arming window must
    // write NOTHING and answer nothing — `disabled` is merely how it's done.
    const h = await openForWrite("warm");

    await postFromFrame(
      { dm: "write-json", id: "w10", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    const dialog = await awaitDialog();

    expect(saveButton(dialog).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(saveButton(dialog));
    });
    // The ask is still pending on the user: no write, no answer, no dismissal.
    expect(allPuts(h.fetchMock)).toEqual([]);
    expect(h.posted).toEqual([]);
    expect(screen.queryByRole("dialog")).not.toBeNull();

    await armDialog();
    expect(saveButton(dialog).disabled).toBe(false);

    await act(async () => {
      fireEvent.click(saveButton(dialog));
    });
    await waitFor(() => {
      expect(h.posted).toContainEqual({ dm: "write-json-result", id: "w10", ok: true });
    });
    expect(jsonPuts(h.fetchMock, h.ws)).toHaveLength(1);
  });

  it("Escape declines even when focus has left the dialog subtree", async () => {
    // Esc is listened for on `document`, not the dialog div, because the
    // sandboxed frame can pull focus back into itself at any moment. Dispatched
    // straight at `document` with nothing focused, this event never traverses
    // the dialog — a listener still bound to the dialog div would miss it,
    // while the bubbling keyDown in the test above would pass either way.
    const h = await openForWrite("wescdoc");

    await postFromFrame(
      { dm: "write-json", id: "w11", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    await awaitDialog();

    await act(async () => {
      (document.activeElement as HTMLElement | null)?.blur();
      fireEvent.keyDown(document, { key: "Escape" });
    });

    await waitFor(() => {
      expect(h.posted).toContainEqual({
        dm: "write-json-result",
        id: "w11",
        ok: false,
        error: "denied",
      });
    });
    expect(allPuts(h.fetchMock)).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("answers an over-long path rather than dropping the ask silently", async () => {
    // A DIFFERENT refusal path from the "notes.md" test above: this message
    // never survives parseWriteJsonRequest at all (path > 512), so nothing
    // downstream would ever answer it. writeJsonParseRefusal is what keeps the
    // frame's promise from stranding while the frame is alive and healthy.
    const h = await openForWrite("wlongpath");

    await postFromFrame(
      { dm: "write-json", id: "w12", path: `${"a".repeat(600)}.json`, data: SAMPLE_WRITE },
      h.frameWindow
    );

    await waitFor(() => {
      expect(h.posted).toContainEqual({
        dm: "write-json-result",
        id: "w12",
        ok: false,
        error: "unsupported_path",
      });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(allPuts(h.fetchMock)).toEqual([]);

    // Refused before the busy latch is ever taken, so a legitimate ask still
    // gets its dialog afterwards.
    await postFromFrame(
      { dm: "write-json", id: "w13", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    await awaitDialog();
  });

  it("releases the busy latch on the SUCCESS path, so a later ask still prompts", async () => {
    // The latch deliberately outlives the dialog — it is held through the
    // commit PUT so a frame cannot stack a second ask onto an in-flight write.
    // That makes the SUCCESS path the one release that is easy to lose: the
    // refusal paths each clear it in an obviously-adjacent line, whereas this
    // one clears it inside an async `.then` behind an epoch guard. Losing it
    // would wedge the frame at "busy" for the rest of its life while every
    // other test in this file still passed — a dashboard that saves once and
    // then never again, with a fully green suite.
    const h = await openForWrite("wrelease");

    await postFromFrame(
      { dm: "write-json", id: "w14", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    await clickSave(await awaitDialog());

    await waitFor(() => {
      expect(h.posted).toContainEqual({ dm: "write-json-result", id: "w14", ok: true });
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // A SECOND legitimate ask, on the same live frame.
    await postFromFrame(
      { dm: "write-json", id: "w15", path: JSON_PATH, data: SECOND_WRITE },
      h.frameWindow
    );

    const second = await awaitDialog();
    // It is genuinely the second ask's dialog — its own payload, previewed
    // fresh — not the first one somehow left standing.
    expect(second.querySelector("pre")?.textContent).toBe(SECOND_WRITE_BYTES);
    // …and the frame was never told "busy" for it.
    expect(h.posted).not.toContainEqual({
      dm: "write-json-result",
      id: "w15",
      ok: false,
      error: "busy",
    });

    // The second ask is still pending on the user: the only PUT so far is the
    // first ask's.
    expect(jsonPuts(h.fetchMock, h.ws)).toHaveLength(1);

    // Confirming it writes for real — the released latch is a working latch,
    // not merely an un-set flag.
    await clickSave(second);
    await waitFor(() => {
      expect(h.posted).toContainEqual({ dm: "write-json-result", id: "w15", ok: true });
    });
    const puts = jsonPuts(h.fetchMock, h.ws);
    expect(puts).toHaveLength(2);
    expect(puts[1]?.body).toEqual({
      content: SECOND_WRITE_BYTES,
      baseVersionId: JSON_VERSION,
    });
  });

  it("drops an open ask when the frame's life ends, silently, and frees the latch", async () => {
    // Viewing→Code unmounts the frame. The ask belonged to THAT frame: the
    // dialog must go with it (authorizing a write for a document no longer on
    // screen is exactly the confusion the dialog exists to prevent), and no
    // result may be posted — the id means nothing to a successor frame, and the
    // window that asked is gone. The other half of the invariant is that the
    // epoch bump releases the busy latch: a successor frame that inherited a
    // stuck latch would answer "busy" forever.
    const h = await openForWrite("wframelife");

    await postFromFrame(
      { dm: "write-json", id: "w16", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    await awaitDialog();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
    });

    expect(currentModeIndicator()).toBe("code");
    expect(document.querySelector("[data-dm-html-doc-frame]")).toBeNull();
    // Gone with the frame — and silently: nothing answered, nothing written.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(h.posted).toEqual([]);
    expect(allPuts(h.fetchMock)).toEqual([]);

    // Back to Viewing: a brand-new frame, with a brand-new contentWindow.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Read" }));
    });
    expect(currentModeIndicator()).toBe("view");
    const next = await recaptureFrame();
    expect(next.frameWindow).not.toBe(h.frameWindow);

    // The successor frame is not serving a stuck latch.
    await postFromFrame(
      { dm: "write-json", id: "w17", path: JSON_PATH, data: SECOND_WRITE },
      next.frameWindow
    );
    const dialog = await awaitDialog();
    expect(dialog.querySelector("pre")?.textContent).toBe(SECOND_WRITE_BYTES);
    expect(next.posted).not.toContainEqual({
      dm: "write-json-result",
      id: "w17",
      ok: false,
      error: "busy",
    });

    // The dead frame's ask never resurfaced into the successor either.
    expect(next.posted).toEqual([]);
  });

  it("declines on a backdrop click, but not on a click inside the dialog", async () => {
    // Click-outside-declines is a portal-crossing property: the backdrop is
    // rendered into `document.body`, far from the prose container the dialog is
    // logically part of. The backdrop leg here is a true regression test —
    // remove the handler and no decline is ever posted.
    //
    // The inner-click leg is weaker, and worth being honest about: TWO defences
    // sit in series — the dialog's own `stopPropagation`, and the backdrop
    // handler's `target === currentTarget` guard — and each masks the other.
    // Removing either one alone still leaves the heading click inert, so this
    // leg only fails if BOTH go. It is pinned anyway because that pair is what
    // keeps an ordinary click (or a text drag ending on the backdrop) from
    // silently throwing the user's pending write away, and nothing else in this
    // file exercises a click inside the dialog at all.
    const h = await openForWrite("wbackdrop");

    await postFromFrame(
      { dm: "write-json", id: "w18", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    const dialog = await awaitDialog();
    const backdrop = backdropOf(dialog);

    // Inside the dialog: inert.
    const heading = within(dialog).getByRole("heading", { level: 2 });
    await act(async () => {
      fireEvent.click(heading);
    });
    expect(h.posted).toEqual([]);
    expect(screen.queryByRole("dialog")).not.toBeNull();

    // On the backdrop: declines, exactly as Don't save does.
    await act(async () => {
      fireEvent.click(backdrop);
    });

    await waitFor(() => {
      expect(h.posted).toContainEqual({
        dm: "write-json-result",
        id: "w18",
        ok: false,
        error: "denied",
      });
    });
    expect(allPuts(h.fetchMock)).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("never lets the keyboard reach Save while it is still disarmed", async () => {
    // The keyboard half of the click-redress defence. Initial focus goes to
    // the decline button, and while Save is disarmed the trap has exactly TWO
    // members — the payload disclosure and Don't save — because
    // FOCUSABLE_SELECTORS excludes disabled buttons, so a disarmed Save is not
    // a tab stop. No keystroke sequence parks focus on Save in time for a
    // baited Enter/Space to fire it.
    //
    // (Epic #406 Phase 3 added the disclosure; before it, the disarmed trap
    // had a single member. What is load-bearing is unchanged: Save is absent
    // from the cycle until it arms.)
    //
    // WHICH LEGS ACTUALLY BITE, since jsdom moves focus only when the handler
    // itself calls `.focus()` (a synthetic Tab keydown does no traversal):
    // a leg only moves focus when the active element is the cycle's `first`
    // (Shift+Tab) or its `last` (Tab). Legs that cannot move focus assert
    // `preventDefault` instead — the `fireEvent` return is `false` exactly
    // when the handler cancelled the event, which is the only observable
    // proof it ran.
    const h = await openForWrite("wtrap");

    await postFromFrame(
      { dm: "write-json", id: "w19", path: JSON_PATH, data: SAMPLE_WRITE },
      h.frameWindow
    );
    const dialog = await awaitDialog();
    await flushDialogFocus();

    const decline = declineButton(dialog);
    const disclosure = within(dialog).getByRole("button", {
      name: "Show what will be written",
    }) as HTMLButtonElement;
    expect(saveButton(dialog).disabled).toBe(true);
    expect(document.activeElement).toBe(decline);

    // Forward off the LAST member wraps to the first — the disclosure, never
    // the disarmed Save.
    let notPrevented = true;
    await act(async () => {
      notPrevented = fireEvent.keyDown(decline, { key: "Tab" });
    });
    expect(notPrevented).toBe(false);
    expect(saveButton(dialog).disabled).toBe(true);
    expect(document.activeElement).toBe(disclosure);

    // Backward off the FIRST member wraps to the last — which is Don't save
    // only while a disabled Save is excluded from `getFocusable`. Drop the
    // `:not([disabled])` from FOCUSABLE_SELECTORS and focus lands on Save
    // instead, failing here.
    await act(async () => {
      notPrevented = fireEvent.keyDown(disclosure, { key: "Tab", shiftKey: true });
    });
    expect(notPrevented).toBe(false);
    expect(saveButton(dialog).disabled).toBe(true);
    expect(document.activeElement).toBe(decline);

    // Tabbing around is not a decision: the ask is still pending, unanswered
    // and unwritten.
    expect(h.posted).toEqual([]);
    expect(allPuts(h.fetchMock)).toEqual([]);
    expect(screen.queryByRole("dialog")).not.toBeNull();

    // Once armed, Save joins the trap — the exclusion above was the disarmed
    // state, not a permanently Save-less dialog.
    await armDialog();
    expect(saveButton(dialog).disabled).toBe(false);
    disclosure.focus();
    await act(async () => {
      fireEvent.keyDown(disclosure, { key: "Tab", shiftKey: true });
    });
    expect(document.activeElement).toBe(saveButton(dialog));
  });
});
