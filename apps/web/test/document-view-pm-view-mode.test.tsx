// @vitest-environment jsdom
//
// #1460 U4 (spec D5, §7 items 9 and 12): View (Read), Suggest and Edit are
// modes of ONE mounted ProseMirror view. Read is `editable: false` over the
// same editor; a mode switch reconfigures it and never remounts; Code is the
// one markdown mode on the CodeMirror buffer. This file covers the Read half:
//
//   - Read mounts the PM surface, not the rendered CodeMirror one;
//   - view → suggest → edit → view keeps one editor (one `.ProseMirror` node,
//     one Editor instance);
//   - view → code adopts nothing from PM — the buffer stays byte-identical
//     (the serializer is not byte-exact over every input, inv4);
//   - a Comment from a reader's DOM selection anchors through PM;
//   - margin badges and in-place chips render in view, suggest and edit;
//   - the block 💬 on a list item and the heading 🔗 work on Read;
//   - an in-doc `#fragment` link reveals its heading on Read.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  markerAddResponse,
  marker,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";
import { getCmView, fireSelectionGesture } from "./cm-test-utils";
import { getDocString, getPmEditor } from "./pm-test-utils";
import { mockPmViewSelection, waitForPmView } from "./pm-view-test-utils";
import { resetThreadFilters } from "../src/ui/comments-filter-memory";

if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () =>
    ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

const DOC_PATH = "notes.md";
const DOC =
  "# Title\n\n" +
  "First paragraph here.\n\n" +
  "## Second Section\n\n" +
  "Second paragraph here.\n\n" +
  "- Item one\n" +
  "- Item two\n\n" +
  "[Jump down](#second-section)\n";

let wsCounter = 0;
function makeWs() {
  wsCounter += 1;
  const tag = `PMVIEW${wsCounter}`.padEnd(18, "0");
  return wsSummary({ ws: `01WS${tag}`.slice(0, 26), path: `/Users/maya/pm-view-${wsCounter}` });
}

function stubLocalStorage(): void {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  });
}

interface Harness {
  fetchSpy: ReturnType<typeof vi.fn>;
  posts: Array<{ anchor?: { quote: string; spliceByteOffset: number } }>;
}

async function openDoc(
  content: string,
  options: { markers?: Annotation[]; created?: Annotation } = {}
): Promise<Harness> {
  const ws = makeWs();
  const posts: Harness["posts"] = [];
  const routes: RequestHandler[] = [
    http.post(`*/v1/workspaces/${ws.ws}/docs/${DOC_PATH}/markers`, () =>
      markerAddResponse(options.created ?? marker({ id: "c-new", type: "comment" }), "V1")
    ),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content, markers: options.markers ?? [], versionId: "V0" })
    ),
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 256, modifiedAt: "2026-11-09T10:00:00.000Z" }], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse()),
  ];
  const inner = mswFetch(...routes);
  const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST" && String(input instanceof Request ? input.url : input).endsWith("/markers")) {
      posts.push(JSON.parse(String(init?.body)) as Harness["posts"][number]);
    }
    return (inner as unknown as typeof fetch)(input, init);
  });
  const store: ConnectionStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: fetchSpy as unknown as typeof fetch,
  });
  render(<App store={store} />);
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
  await waitForPmView();
  return { fetchSpy, posts };
}

/** Every non-GET request against a document other than a marker write. */
function docWrites(fetchSpy: Harness["fetchSpy"]): string[] {
  return fetchSpy.mock.calls
    .map(([input, init]) => {
      const req = input instanceof Request ? input : null;
      const method = ((req?.method ?? (init as RequestInit | undefined)?.method) ?? "GET").toUpperCase();
      return `${method} ${new URL(req ? req.url : String(input)).pathname}`;
    })
    .filter((line) => !line.startsWith("GET ") && line.includes("/docs/") && !line.endsWith("/markers"));
}

async function switchTo(name: "Read" | "Suggest" | "Edit" | "Source", indicator: string): Promise<void> {
  if (name === "Source") {
    // Epic #406: Code is the overflow menu's "View markdown source" row.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    });
    const row = await screen.findByRole("menuitem", { name: "View markdown source" });
    await act(async () => {
      fireEvent.click(row);
    });
  } else {
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name }));
    });
  }
  await waitFor(() => {
    expect(document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator")).toBe(indicator);
  });
}

async function submitComment(text: string): Promise<void> {
  const composer = await screen.findByRole("form", { name: "Add comment" });
  fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), { target: { value: text } });
  await act(async () => {
    fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
  });
}

beforeEach(() => {
  stubLocalStorage();
});

afterEach(() => {
  cleanup();
  resetThreadFilters();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("#1460 U4: Read renders through the one mounted ProseMirror view", () => {
  it("View mounts the PM surface, non-editable, and no rendered CodeMirror DOM", async () => {
    await openDoc(DOC);
    const { dom, editor } = await waitForPmView();
    expect(editor.isEditable).toBe(false);
    expect(dom.textContent).toContain("First paragraph here.");
    expect(document.querySelector(".dm-block-widget")).toBeNull();
    expect(document.querySelector("[data-dm-render-root]")).toBeNull();
    // #1461 U5.5: ProseMirror is the model; no CodeMirror view is mounted.
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();
    expect(document.querySelector('[data-testid="pm-host"]')).not.toBeNull();
  });

  it("view → suggest → edit → view keeps one editor instance", async () => {
    await openDoc(DOC);
    const { dom, editor } = await waitForPmView();
    await switchTo("Suggest", "suggest");
    expect(document.querySelector(".ProseMirror")).toBe(dom);
    expect(getPmEditor()).toBe(editor);
    expect(editor.isEditable).toBe(true);
    await switchTo("Edit", "edit");
    expect(document.querySelector(".ProseMirror")).toBe(dom);
    expect(getPmEditor()).toBe(editor);
    await switchTo("Read", "view");
    expect(document.querySelector(".ProseMirror")).toBe(dom);
    expect(getPmEditor()).toBe(editor);
    expect(editor.isEditable).toBe(false);
  });

  it("view → code adopts nothing from PM: a table with edge whitespace stays byte-identical", async () => {
    const content = "# T\n\n|  a |b  |\n|---|:-:|\n|  1 |   2|\n\nTail.  \n";
    const { fetchSpy } = await openDoc(content);
    await switchTo("Source", "code");
    expect(document.querySelector(".ProseMirror")).toBeNull();
    expect(getCmView().state.doc.toString()).toBe(content);
    expect(docWrites(fetchSpy)).toEqual([]);
    // And back: Read mounts ProseMirror on the saved bytes.
    await switchTo("Read", "view");
    await waitForPmView();
    expect(getDocString()).toBe(content);
    expect(docWrites(fetchSpy)).toEqual([]);
  });

  it("a Comment from a reader's DOM selection on Read anchors through PM", async () => {
    const { posts } = await openDoc(DOC);
    mockPmViewSelection("Second paragraph");
    await act(async () => {
      fireSelectionGesture();
    });
    const menu = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-dm-read-selection-menu]");
      if (el === null) throw new Error("no read selection menu");
      return el;
    });
    await act(async () => {
      fireEvent.click(within(menu).getByRole("button", { name: "Comment on this selection" }));
    });
    await submitComment("why here?");
    await waitFor(() => expect(posts.length).toBe(1));
    expect(posts[0]!.anchor).toEqual({ quote: "Second paragraph", spliceByteOffset: DOC.indexOf("Second paragraph") });
  });

  it("margin badges render over the PM surface in view, suggest and edit", async () => {
    const c1 = marker({
      id: "c-1",
      type: "comment",
      status: "open",
      anchor: "First paragraph",
      spliceByteOffset: DOC.indexOf("First paragraph") + "First paragraph here.".length,
    });
    await openDoc(DOC, { markers: [c1] });
    const badge = (): Element | null => document.querySelector(".dm-marker-body-layer [data-dm-marker-number]");
    await waitFor(() => expect(badge()).not.toBeNull());
    await switchTo("Suggest", "suggest");
    await waitFor(() => expect(badge()).not.toBeNull());
    await switchTo("Edit", "edit");
    await waitFor(() => expect(badge()).not.toBeNull());
    await switchTo("Read", "view");
    await waitFor(() => expect(badge()).not.toBeNull());
  });

  it("in-place chips render beside the PM surface in view, suggest and edit", async () => {
    const c1 = marker({
      id: "c-1",
      type: "comment",
      status: "open",
      anchor: "First paragraph",
      spliceByteOffset: DOC.indexOf("First paragraph") + "First paragraph here.".length,
    });
    await openDoc(DOC, { markers: [c1] });
    const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
    await act(async () => {
      fireEvent.click(toggle);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Comment layout" }));
    });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu", { name: "Comment layout" })).getByRole("menuitemradio", { name: "In place" }));
    });
    const chipInProse = (): Element | null =>
      document.querySelector("[data-doc-prose-area] [data-dm-marker-id='c-1']");
    await waitFor(() => expect(chipInProse()).not.toBeNull());
    await switchTo("Suggest", "suggest");
    await waitFor(() => expect(chipInProse()).not.toBeNull());
    await switchTo("Edit", "edit");
    await waitFor(() => expect(chipInProse()).not.toBeNull());
  });

  it("the block 💬 on a list item comments on that item alone", async () => {
    const { posts } = await openDoc(DOC);
    const { dom } = await waitForPmView();
    const item = Array.from(dom.querySelectorAll("li")).find((li) => (li.textContent ?? "").includes("Item two"));
    expect(item).toBeDefined();
    fireEvent.mouseOver(item!.querySelector("p") ?? item!);
    const btn = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-dm-block-comment-btn]");
      if (el === null) throw new Error("no block comment button");
      return el;
    });
    await act(async () => {
      fireEvent.click(btn);
    });
    await submitComment("on item two");
    await waitFor(() => expect(posts.length).toBe(1));
    const anchor = posts[0]!.anchor!;
    expect(anchor.quote).toContain("Item two");
    expect(anchor.quote).not.toContain("Item one");
    expect(DOC.slice(anchor.spliceByteOffset, anchor.spliceByteOffset + anchor.quote.length)).toBe(anchor.quote);
  });

  it("the heading 🔗 copies a link to that heading", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await openDoc(DOC);
    const { dom } = await waitForPmView();
    fireEvent.mouseOver(dom.querySelector("h2")!);
    const btn = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-dm-heading-link-btn]");
      if (el === null) throw new Error("no heading link button");
      return el;
    });
    await act(async () => {
      fireEvent.click(btn);
    });
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(String(writeText.mock.calls[0]![0])).toContain("second-section");
  });

  it("an in-doc #fragment link reveals its heading on Read", async () => {
    const scrolled: Element[] = [];
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      scrolled.push(this);
    };
    try {
      await openDoc(DOC);
      const { editor } = await waitForPmView();
      const view = editor.view;
      const a = view.dom.querySelector<HTMLAnchorElement>('a[href="#second-section"]');
      expect(a).not.toBeNull();
      const pos = view.posAtDOM(a!.firstChild!, 1);
      const event = new MouseEvent("mouseup", { button: 0 });
      Object.defineProperty(event, "target", { value: a });
      let handled = false;
      act(() => {
        handled = view.someProp("handleClick", (f) => f(view, pos, event)) === true;
      });
      expect(handled).toBe(true);
      await waitFor(() => expect(scrolled.some((el) => el.tagName === "H2" && view.dom.contains(el))).toBe(true));
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
});
