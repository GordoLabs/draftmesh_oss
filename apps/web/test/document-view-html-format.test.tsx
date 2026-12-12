// @vitest-environment jsdom
//
// HTML document support, web-app slice: format plumbing + mode gating.
//
// `.html` documents are render + comment only — never edit, never suggest.
// Viewing shows the sandboxed rendered frame (see html-doc-frame.test.tsx and
// document-view-html-frame.test.tsx for the frame itself) while the CM6 buffer
// stays mounted-but-hidden behind it (so marker adoption still lands in the
// buffer); commenting is reachable from BOTH the frame's selection bridge and
// the Code view's selection bubble.
//
// Format is derived purely from the path via `docFormatForPath` (the single
// extension sniff shared with the engine) — there is no wire field.
//
// Each test uses its OWN workspace id: doc-mode-memory.ts is a module-level
// Map that persists for the lifetime of this file's process, so a shared
// ws/path would let one test's `rememberMode` write leak into the next.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
  marker,
  markerAddResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView, fireSelectionGesture, endSelectionGesture } from "./cm-test-utils";
import { findDocSurface, getPmEditor } from "./pm-test-utils";
import { toggleBold } from "../src/editor/editor-state";
import { openWorkspacePicker } from "./shell-test-utils";

// jsdom has no layout engine; CM6/PM reach for DOM APIs it doesn't implement.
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

const HTML_PATH = "page.html";
const HTML_CONTENT = "<h1>Plan</h1>\n<p>ship by Q3</p>\n";


function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSHTML${tag.padEnd(18, "0").slice(0, 18).toUpperCase()}`,
    path: `/Users/html/${tag}`,
  });
}

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-07-24T10:00:00.000Z" };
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
  render(<App store={store} />);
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

/** Open a single-doc workspace and wait for the CM6 host to mount (it stays
 *  mounted for HTML docs — only hidden — so this is a valid readiness gate in
 *  every mode). */
async function openSingleDoc(
  tag: string,
  opts: {
    docPath?: string;
    content?: string;
    markers?: Parameters<typeof docReadResponse>[0]["markers"];
    extraRoutes?: RequestHandler[];
    fetchWrapper?: (base: typeof fetch) => typeof fetch;
  } = {}
): Promise<ReturnType<typeof wsSummary>> {
  const ws = makeWs(tag);
  const docPath = opts.docPath ?? HTML_PATH;
  const routes: RequestHandler[] = [
    http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () =>
      docReadResponse({
        content: opts.content ?? HTML_CONTENT,
        markers: opts.markers ?? [],
        versionId: "V0",
      })
    ),
    ...(opts.extraRoutes ?? []),
    ...baseRoutes(ws, [docPath]),
  ];
  const base = mswFetch(...routes) as unknown as typeof fetch;
  await renderAndSettle(storeWith(opts.fetchWrapper ? opts.fetchWrapper(base) : base));
  await pickWorkspace(ws);
  await openDocument(docPath);
  // #1461 U5.5: CodeMirror (html) or ProseMirror (markdown) — never both.
  await findDocSurface();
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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

// ---------------------------------------------------------------------------
// Mode gating
// ---------------------------------------------------------------------------

describe("html docs: mode gating", () => {
  it("opens in Viewing with the sandboxed render frame, and offers only Viewing + Code", async () => {
    await openSingleDoc("open");

    expect(currentModeIndicator()).toBe("view");
    expect(modeGroupButtonNames()).toEqual(["Read", "Source"]);
    expect(screen.queryByRole("button", { name: "Suggest" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();

    expect(document.querySelector("[data-dm-html-doc-frame]")).not.toBeNull();
  });

  it("keeps the CM6 buffer mounted-but-hidden behind the frame in Viewing", async () => {
    await openSingleDoc("hidden");

    const host = document.querySelector('[data-testid="cm-host"]');
    expect(host).not.toBeNull();
    // The whole CM6 stack is inside a `hidden` wrapper while the rendered
    // frame stands in — mounted (so marker adoption still lands in the buffer),
    // but not visible.
    expect(host?.closest("div[hidden]")).not.toBeNull();
    expect(getCmView().state.doc.toString()).toBe(HTML_CONTENT);
  });

  it("clamps a remembered Editing mode to Viewing on open (and mounts no PM editor)", async () => {
    const ws = makeWs("remedit");
    rememberMode(ws.ws, HTML_PATH, "edit");

    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/${HTML_PATH}`, () =>
        docReadResponse({ content: HTML_CONTENT, markers: [], versionId: "V0" })
      ),
      ...baseRoutes(ws, [HTML_PATH]),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument(HTML_PATH);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="cm-host"]')).not.toBeNull();
    });

    expect(currentModeIndicator()).toBe("view");
    expect(document.querySelector(".ProseMirror")).toBeNull();
    expect(document.querySelector("[data-dm-html-doc-frame]")).not.toBeNull();
  });

  it("clamps a remembered Suggesting mode to Viewing on open", async () => {
    const ws = makeWs("remsug");
    rememberMode(ws.ws, HTML_PATH, "suggest");

    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/${HTML_PATH}`, () =>
        docReadResponse({ content: HTML_CONTENT, markers: [], versionId: "V0" })
      ),
      ...baseRoutes(ws, [HTML_PATH]),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument(HTML_PATH);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="cm-host"]')).not.toBeNull();
    });

    expect(currentModeIndicator()).toBe("view");
    expect(document.querySelector(".ProseMirror")).toBeNull();
  });

  it("switches to Code and back to Viewing, never leaving the two allowed modes", async () => {
    await openSingleDoc("switch");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
    });
    expect(currentModeIndicator()).toBe("code");
    expect(document.querySelector("[data-dm-html-doc-frame]")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Read" }));
    });
    expect(currentModeIndicator()).toBe("view");
    expect(document.querySelector("[data-dm-html-doc-frame]")).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Read-only
// ---------------------------------------------------------------------------

describe("html docs: read-only buffer", () => {
  it("keeps the CM6 buffer readOnly in Code mode, so user input does nothing", async () => {
    await openSingleDoc("ro");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
    });
    expect(currentModeIndicator()).toBe("code");

    const view = getCmView();
    expect(view.state.readOnly).toBe(true);
    // `EditorView.editable.of(false)` rides alongside the readOnly facet, so
    // the contentDOM itself refuses keyboard input.
    expect(view.contentDOM.getAttribute("contenteditable")).toBe("false");

    // Every editing command self-guards on `state.readOnly` (see
    // editor-state.ts) — the reachable write paths are all no-ops.
    await act(async () => {
      view.dispatch({ selection: { anchor: 0, head: 4 } });
    });
    expect(toggleBold(view)).toBe(false);
    expect(view.state.doc.toString()).toBe(HTML_CONTENT);
  });

  it("issues no PUT for an html doc even after the buffer is programmatically changed", async () => {
    const puts: string[] = [];
    await openSingleDoc("nosave", {
      fetchWrapper: (base) =>
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "PUT") puts.push(String(input));
          return (base as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(
            input,
            init
          );
        }) as unknown as typeof fetch,
    });

    // Programmatic dispatches bypass the readOnly facet (that is how marker
    // adoption works) — the save path itself must refuse the format.
    const view = getCmView();
    await act(async () => {
      view.dispatch({ changes: { from: 0, insert: "<!-- x -->" } });
    });
    // A real save attempt: CM6's blur handler routes to saveCurrent("blur") →
    // triggerSave. Without the format guard this WOULD issue a PUT (the buffer
    // is genuinely dirty after the dispatch above).
    await act(async () => {
      fireEvent.blur(view.contentDOM);
    });

    expect(puts).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Commenting (Code view)
// ---------------------------------------------------------------------------

/** Fabricate a DOM selection over `quote` in a render-root/data-sourcepos
 *  block inside the real prose area — the `domSelectionToAnchor` fallback
 *  path `anchorFromCurrentSelection` uses when CM6 doesn't hold focus (jsdom).
 *  Mirrors document-view-annotate.test.tsx's fixture of the same name. */
function mockSelectionWithQuote(quote: string, source: string): void {
  const start = source.indexOf(quote);
  const renderRoot = document.createElement("div");
  renderRoot.setAttribute("data-dm-render-root", "");
  const block = document.createElement("p");
  block.setAttribute("data-sourcepos", `1:1:${start}-2:1:${start + quote.length}`);
  block.textContent = quote;
  renderRoot.appendChild(block);
  (document.querySelector("[data-doc-prose-area]") ?? document.body).appendChild(renderRoot);

  const textNode = block.firstChild!;
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, quote.length);

  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    toString: () => quote,
    getRangeAt: () => range,
  } as unknown as Selection);
}

function bubbleToolbar(): HTMLElement {
  const el = document.querySelector("[data-dm-bubble-toolbar]");
  expect(el).not.toBeNull();
  return el as HTMLElement;
}

describe("html docs: commenting from the Code view", () => {
  it("shows a Comment-only selection bubble (no markdown formatting) and posts the marker", async () => {
    const quote = "ship by Q3";
    const spliceByteOffset = HTML_CONTENT.indexOf(quote);
    const created = marker({
      id: "c-html-1",
      status: "open",
      anchor: quote,
      spliceByteOffset,
      payload: { text: "still Q3?" },
    });

    let postBody: unknown = null;
    const ws2 = makeWs("comment");
    // The daemon advances the version and starts returning the new marker on
    // every re-read after a successful marker op — the adopt path (which is
    // what clears `editingLocked` and re-arms commenting) depends on that, so
    // the fixture has to model it rather than replaying a frozen V0.
    let postCount = 0;
    const routes: RequestHandler[] = [
      http.post(`*/v1/workspaces/${ws2.ws}/docs/${HTML_PATH}/markers`, () => {
        postCount += 1;
        return markerAddResponse({ ...created, id: `c-html-${postCount}` }, `V${postCount}`);
      }),
      http.get(`*/v1/workspaces/${ws2.ws}/docs/${HTML_PATH}`, () =>
        docReadResponse({
          content: HTML_CONTENT,
          markers: postCount === 0 ? [] : [{ ...created, id: `c-html-${postCount}` }],
          versionId: `V${postCount}`,
        })
      ),
      ...baseRoutes(ws2, [HTML_PATH]),
    ];
    const base = mswFetch(...routes);
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") {
        try {
          postBody = JSON.parse(init?.body as string);
        } catch {
          /* not a JSON body — irrelevant here */
        }
      }
      return (base as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(
        input,
        init
      );
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace(ws2);
    await openDocument(HTML_PATH);
    await waitFor(() => {
      expect(document.querySelector('[data-testid="cm-host"]')).not.toBeNull();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
    });

    // A settled non-empty CM selection summons the bubble; the DOM selection
    // above supplies the anchor (CM6 never holds focus under jsdom). The
    // explicit gesture end is required because the bubble waits for the
    // selection drag to finish (src/ui/selection-settle.ts) and an imperative
    // CM dispatch produces no pointer events of its own.
    const view = getCmView();
    await act(async () => {
      view.dispatch({ selection: { anchor: spliceByteOffset, head: spliceByteOffset + quote.length } });
      endSelectionGesture();
    });
    mockSelectionWithQuote(quote, HTML_CONTENT);

    const toolbar = bubbleToolbar();
    // Comment only — the markdown formatting commands are suppressed for HTML.
    expect(within(toolbar).getByRole("button", { name: "Comment on selection" })).toBeTruthy();
    expect(within(toolbar).queryByRole("button", { name: "Bold" })).toBeNull();
    expect(within(toolbar).queryByRole("button", { name: "Italic" })).toBeNull();
    expect(within(toolbar).queryByRole("button", { name: "Inline code" })).toBeNull();
    expect(within(toolbar).queryByRole("button", { name: "Link" })).toBeNull();

    await act(async () => {
      fireEvent.click(within(toolbar).getByRole("button", { name: "Comment on selection" }));
    });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    const textarea = within(composer).getByRole("textbox", { name: "Comment text" });
    await act(async () => {
      fireEvent.change(textarea, { target: { value: "still Q3?" } });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    await waitFor(() => {
      expect(postBody).not.toBeNull();
    });
    expect(postBody).toMatchObject({
      baseVersionId: "V0",
      type: "comment",
      anchor: { quote, spliceByteOffset },
      payload: { text: "still Q3?" },
    });

    // A SECOND comment must still be reachable. Marker adoption dispatches the
    // daemon's canonical bytes into the buffer programmatically (readOnly does
    // not block that), so the buffer goes dirty — and `annotatingDisabled`
    // keys off `dirty`. For markdown a save would clear it; HTML never saves,
    // so this only works because the adopt effect advances `lastSaved` itself.
    // Without that, comment #1 would work and every later one would be dead.
    // The composer closes once the op succeeds and its canonical bytes are
    // adopted — the readiness gate for a follow-up comment.
    await waitFor(() => {
      expect(screen.queryByRole("form", { name: "Add comment" })).toBeNull();
    });
    postBody = null;
    // Collapse first, so re-selecting the same range is a real selectionSet
    // update and the bubble's `cmSelection` feed actually fires again.
    await act(async () => {
      getCmView().dispatch({ selection: { anchor: 0 } });
    });
    await act(async () => {
      getCmView().dispatch({
        selection: { anchor: spliceByteOffset, head: spliceByteOffset + quote.length },
      });
      endSelectionGesture();
    });
    mockSelectionWithQuote(quote, HTML_CONTENT);
    const secondBtn = within(bubbleToolbar()).getByRole("button", {
      name: "Comment on selection",
    });
    expect(secondBtn.hasAttribute("disabled")).toBe(false);
    await act(async () => {
      fireEvent.click(secondBtn);
    });
    const composer2 = await screen.findByRole("form", { name: "Add comment" });
    await act(async () => {
      fireEvent.change(within(composer2).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "second thought" },
      });
    });
    await act(async () => {
      fireEvent.click(within(composer2).getByRole("button", { name: "Comment" }));
    });
    console.log("SUBMIT2 disabled?", within(composer2).getByRole("button", { name: "Comment" }).getAttribute("disabled"), "aria", within(composer2).getByRole("button", { name: "Comment" }).getAttribute("aria-disabled"));
    await waitFor(() => {
      expect(postBody).not.toBeNull();
    });
    expect(postBody).toMatchObject({ type: "comment", payload: { text: "second thought" } });
  });

  it("ignores a HOST-document selection in Viewing (the frame's bridge owns the menu)", async () => {
    await openSingleDoc("nomenu");
    mockSelectionWithQuote("ship by Q3", HTML_CONTENT);
    await act(async () => {
      fireSelectionGesture();
    });
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Comments presentation
// ---------------------------------------------------------------------------

describe("html docs: comments presentation", () => {
  it("renders existing comments in the list, with no in-place margin and no view toggle", async () => {
    const quote = "ship by Q3";
    const existing = marker({
      id: "c-html-2",
      status: "open",
      anchor: quote,
      spliceByteOffset: HTML_CONTENT.indexOf(quote),
      payload: { text: "is Q3 firm?" },
    });
    await openSingleDoc("list", { markers: [existing] });

    // Expand the comments panel (force-collapsed on every doc open, WEB-008).
    const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
    await act(async () => {
      fireEvent.click(toggle);
    });

    const list = await screen.findByRole("list", { name: "Comments" });
    expect(within(list).getByText("is Q3 firm?")).toBeTruthy();

    // The in-place margin is a CM6-geometry layer over a hidden/raw surface —
    // never rendered for HTML — and its toggle is hidden along with it.
    expect(document.querySelector(".dm-annotation-margin")).toBeNull();
    expect(document.querySelector("[data-dm-comments-view-toggle]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Markdown regression
// ---------------------------------------------------------------------------

describe("markdown docs are unaffected", () => {
  it("still offers all four modes and the comments view toggle", async () => {
    await openSingleDoc("md", { docPath: "plan.md", content: "# Plan\n\nship by Q3\n" });

    expect(currentModeIndicator()).toBe("view");
    // Epic #406: a markdown doc offers Read/Suggest/Edit. "Source" is NOT a
    // segment there — it is the overflow's "View markdown source" row (an
    // owner decision), and the segment appears only once the reader is in it,
    // so Read is reachable to leave by.
    expect(modeGroupButtonNames()).toEqual(["Read", "Suggest", "Edit"]);
    expect(document.querySelector("[data-dm-html-doc-frame]")).toBeNull();
    // Read is read-only for markdown too — the ProseMirror view (#1461 U5.5:
    // no CodeMirror view is mounted outside Code).
    await waitFor(() => expect(getPmEditor().isEditable).toBe(false));
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));
    });
    expect(currentModeIndicator()).toBe("code");
    expect(modeGroupButtonNames()).toEqual(["Read", "Suggest", "Edit", "Source"]);
    await waitFor(() => expect(getCmView().state.readOnly).toBe(false));
  });
});

// ---------------------------------------------------------------------------
// #406 fix round 1 (F10): "View markdown source" is a MARKDOWN verb.
// ---------------------------------------------------------------------------

describe("F10: the overflow does not duplicate the format's own Source segment", () => {
  it("offers no View markdown source row on an HTML doc, which already has a Source segment", async () => {
    await openSingleDoc("f10", { docPath: HTML_PATH, content: HTML_CONTENT });

    // The format's own editing surface is already a segment in the mode
    // control — that is where Code lives for html/json/gref/script.
    expect(modeGroupButtonNames()).toContain("Source");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    });
    // So the overflow row would be the same verb a second time, under a name
    // ("markdown source") that is not even true of the document.
    expect(screen.queryByRole("menuitem", { name: "View markdown source" })).toBeNull();

    // The palette registers the same set, so it must not carry it either.
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    await act(async () => {
      fireEvent.keyDown(document, { key: "k", metaKey: true });
    });
    const palette = await screen.findByRole("dialog", { name: "Search this workspace" });
    expect(within(palette).queryByText("View markdown source")).toBeNull();
  });
});
