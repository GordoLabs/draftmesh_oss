// @vitest-environment jsdom
//
// Issue #605 part 3: a visible Comment action in EDITING mode, and the
// ⌘⌥M / Ctrl+Alt+M chord everywhere a selection can be commented on.
//
// Before #605 Editing showed nothing over a selection: the ReadSelectionMenu
// gate admitted only view|suggest, and the PM anchor path only ran while
// Suggesting. Editing now shows the same menu (Comment and Ask, no Suggest
// edit) and anchors through `pm-edit-anchor-align.ts`, which realigns the live
// doc across empty paragraphs and FAILS CLOSED when the live doc no longer
// lines up with its own source — never a comment on the wrong block.
//
// Harness conventions copied from pm-selection-popup.test.tsx: a unique ws id
// per test (doc-mode-memory.ts's module-level map outlives each test), a PM
// selection set through `editor.commands.setTextSelection` (what the anchor is
// derived from) plus a mocked DOM Range inside `.ProseMirror` (what the
// popup's visibility gate reads). jsdom is not a Mac, so the chord under test
// is Ctrl+Alt+M.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Editor } from "@tiptap/core";
import type { Annotation } from "@draftmesh/contracts";
import { App } from "../../src/App";
import { createConnectionStore, type ConnectionStore } from "../../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  docSaveResponse,
  markerAddResponse,
  wsSummary,
} from "../helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "../msw-fetch";
import { getPmEditor } from "../pm-test-utils";
import { fireSelectionGesture } from "../cm-test-utils";
import { openWorkspacePicker } from "../shell-test-utils";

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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

const DOC_PATH = "doc.md";

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSEDC${tag.padEnd(19, "0").slice(0, 19).toUpperCase()}`,
    path: `/Users/editcomment/${tag}`,
  });
}

type RouteMap = RequestHandler[];

function baseRoutes(ws: ReturnType<typeof wsSummary>): RouteMap {
  return [
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
      docsPageResponse([{ path: DOC_PATH, byteSize: 1024, modifiedAt: "2026-09-26T10:00:00.000Z" }], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
}

interface Harness {
  posts: Array<{ anchor: { quote: string; spliceByteOffset: number } }>;
  puts: number;
}

/** Opens a single-doc workspace and switches to `mode`. Every marker POST and
 *  save PUT is recorded; the doc GET always answers `content`. */
async function openDoc(tag: string, content: string, mode: "Edit" | "Read"): Promise<Harness> {
  const ws = makeWs(tag);
  const h: Harness = { posts: [], puts: 0 };
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (method === "POST" && url.pathname.endsWith("/markers")) {
      const body = JSON.parse(init?.body as string) as Harness["posts"][number];
      h.posts.push(body);
      const created: Annotation = {
        type: "comment",
        id: `c-${tag}`,
        author: "you",
        status: "open",
        replies: [],
        anchor: body.anchor.quote,
        spliceByteOffset: body.anchor.spliceByteOffset,
        payload: { text: "noted" },
      };
      return markerAddResponse(created, "V1");
    }
    if (method === "PUT" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${DOC_PATH}`) {
      h.puts++;
      return docSaveResponse(`VS${h.puts}`);
    }
    if (method === "GET" && url.pathname === `/v1/workspaces/${ws.ws}/docs/${DOC_PATH}`) {
      return docReadResponse({ content, markers: [], versionId: "V0" });
    }
    return mswFetch(...baseRoutes(ws))(input, init);
  }) as unknown as typeof fetch;

  const store = storeWith(fetchFn);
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
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
  if (mode === "Edit") {
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
  }
  return h;
}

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
  if (found === -1) throw new Error(`findPmPos: "${needle}" not found`);
  return found;
}

/** PM selection + a mocked DOM Range inside `.ProseMirror` (see header). */
async function selectPm(editor: Editor, from: number, to: number): Promise<void> {
  act(() => {
    editor.commands.setTextSelection({ from, to });
  });
  const root = document.querySelector(".ProseMirror");
  if (!root) throw new Error("no .ProseMirror");
  const textNode = document.createTreeWalker(root, NodeFilter.SHOW_TEXT).nextNode() as Text | null;
  if (!textNode) throw new Error("no text under .ProseMirror");
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, 1);
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    toString: () => textNode.textContent ?? "",
    getRangeAt: () => range,
  } as unknown as Selection);
  await act(async () => {
    fireSelectionGesture();
  });
}

async function selectPmQuote(quote: string, endQuote?: string): Promise<void> {
  const editor = getPmEditor(document);
  const from = findPmPos(editor.state.doc, quote);
  const to = endQuote === undefined ? from + quote.length : findPmPos(editor.state.doc, endQuote) + endQuote.length;
  await selectPm(editor, from, to);
}

function menu(): HTMLElement {
  const el = document.querySelector("[data-dm-read-selection-menu]");
  if (!el) throw new Error("selection menu not present");
  return el as HTMLElement;
}

function commentButton(): HTMLElement {
  return within(menu()).getByRole("button", { name: "Comment on this selection" });
}

async function submitComment(): Promise<void> {
  const composer = await screen.findByRole("form", { name: "Add comment" });
  await act(async () => {
    fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
      target: { value: "noted" },
    });
  });
  await act(async () => {
    fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
  });
}

const CHORD = { key: "m", code: "KeyM", ctrlKey: true, altKey: true };

describe("#605: Comment in Editing mode", () => {
  it("selecting prose in Edit shows the selection menu with Comment and Ask and no Suggest edit", async () => {
    await openDoc("menu", "# Doc\n\nHello world.\n", "Edit");
    await selectPmQuote("Hello");

    const names = Array.from(menu().querySelectorAll("button"))
      .map((b) => b.getAttribute("aria-label"))
      .filter((n) => n !== "More");
    expect(names).toEqual(["Comment on this selection", "Ask a question about this selection"]);
    expect(commentButton().getAttribute("aria-disabled")).toBeNull();
    expect(commentButton().getAttribute("aria-keyshortcuts")).toBe("Control+Alt+M");
  });

  it("Edit: select -> Comment -> submit posts the verbatim source anchor", async () => {
    const content = "# Doc\n\nHello world.\n";
    const h = await openDoc("post", content, "Edit");
    await selectPmQuote("world");
    expect(commentButton().getAttribute("aria-disabled")).toBeNull();

    await act(async () => {
      fireEvent.click(commentButton());
    });
    await submitComment();
    await waitFor(() => expect(h.posts).toHaveLength(1));
    expect(h.posts[0]!.anchor).toEqual({ quote: "world", spliceByteOffset: content.indexOf("world") });
    expect(h.puts).toBe(0);
  });

  it("Edit (#434): a selection inside a wrapped list item posts the raw source slice", async () => {
    const content = [
      "# Plan",
      "",
      "- **R1.** Send the welcome email once the admin",
      "  completes workspace setup, never before.",
      "",
    ].join("\n");
    const h = await openDoc("list434", content, "Edit");
    await selectPmQuote("admin", "completes workspace setup");
    expect(commentButton().getAttribute("aria-disabled")).toBeNull();

    await act(async () => {
      fireEvent.click(commentButton());
    });
    await submitComment();
    await waitFor(() => expect(h.posts).toHaveLength(1));
    expect(h.posts[0]!.anchor).toEqual({
      quote: "admin\n  completes workspace setup",
      spliceByteOffset: content.indexOf("admin\n  completes"),
    });
  });

  it("Edit: a selection in a block after an empty paragraph anchors to that block", async () => {
    const content = "# Doc\n\nFirst para.\n\nSecond para.\n";
    const h = await openDoc("emptypara", content, "Edit");
    const editor = getPmEditor(document);
    // An Enter at a block end: an empty top-level paragraph between First and
    // Second. It serializes to nothing, so the buffer stays clean — and every
    // later live index is now one past its parse index.
    const firstEnd = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize;
    act(() => {
      editor.view.dispatch(editor.state.tr.insert(firstEnd, editor.schema.nodes["paragraph"]!.create()));
    });
    expect(editor.state.doc.childCount).toBe(4);

    await selectPmQuote("Second");
    expect(commentButton().getAttribute("aria-disabled")).toBeNull();
    await act(async () => {
      fireEvent.click(commentButton());
    });
    await submitComment();
    await waitFor(() => expect(h.posts).toHaveLength(1));
    expect(h.posts[0]!.anchor).toEqual({ quote: "Second", spliceByteOffset: content.indexOf("Second") });
  });

  it(
    "Edit: a live doc that no longer aligns with its source (two adjacent bullet lists) says it could not attach and POSTs nothing",
    async () => {
      const content = "# Doc\n\n- alpha\n\nmiddle\n\n- beta\n";
      const h = await openDoc("mergedlists", content, "Edit");
      const editor = getPmEditor(document);
      // Delete the paragraph between the lists: the live doc holds two
      // adjacent bullet lists, whose serialization re-parses as ONE.
      const midStart = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize;
      act(() => {
        editor.view.dispatch(editor.state.tr.delete(midStart, midStart + editor.state.doc.child(2).nodeSize));
      });
      // The edit dirtied the buffer; Comment waits for the autosave.
      await waitFor(() => expect(h.puts).toBeGreaterThan(0), { timeout: 6000 });

      await selectPmQuote("beta");
      // Inside the waitFor: `puts` counts the PUT when it is SENT, and until
      // it lands the caption is the dirty-buffer one instead.
      await waitFor(() => {
        expect(commentButton().getAttribute("aria-disabled")).toBe("true");
        expect(menu().querySelector("[data-dm-selection-caption]")?.textContent).toBe(
          "This selection can't be quoted."
        );
      });

      // The chord reaches the same anchor derivation and says so out loud.
      const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
      await act(async () => {
        fireEvent.keyDown(pmRoot, CHORD);
      });
      expect(screen.queryByRole("form", { name: "Add comment" })).toBeNull();
      expect(document.querySelector("[data-dm-selection-notice]")?.textContent).toContain(
        "Couldn't attach a comment to this selection"
      );
      expect(h.posts).toHaveLength(0);
    },
    15000
  );
});

describe("#605: the Comment chord", () => {
  it("the comment shortcut with a selection opens the composer in Edit and in Read", async () => {
    await openDoc("chordedit", "# Doc\n\nHello world.\n", "Edit");
    await selectPmQuote("Hello");
    const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
    let notPrevented = true;
    await act(async () => {
      notPrevented = fireEvent.keyDown(pmRoot, CHORD);
    });
    expect(notPrevented).toBe(false);
    const composer = await screen.findByRole("form", { name: "Add comment" });
    expect(composer).toBeTruthy();
    cleanup();
    vi.restoreAllMocks();

    // Read: a plain DOM selection over the rendered widgets, focus on the body.
    const content = "# Doc\n\nHello reader.\n";
    const h = await openDoc("chordread", content, "Read");
    // #1460 U4: Read is the PM surface (read-only); search its own text.
    const container = document.querySelector("[data-doc-prose-area]")!;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let textNode: Text | null = null;
    while (walker.nextNode()) {
      const t = walker.currentNode as Text;
      if ((t.textContent ?? "").includes("reader") && t.parentElement?.closest(".ProseMirror") != null) {
        textNode = t;
        break;
      }
    }
    expect(textNode).not.toBeNull();
    const idx = textNode!.data.indexOf("reader");
    const range = document.createRange();
    range.setStart(textNode!, idx);
    range.setEnd(textNode!, idx + "reader".length);
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "reader",
      getRangeAt: () => range,
    } as unknown as Selection);
    await act(async () => {
      fireSelectionGesture();
    });
    await act(async () => {
      fireEvent.keyDown(document.body, CHORD);
    });
    await submitComment();
    await waitFor(() => expect(h.posts).toHaveLength(1));
    expect(h.posts[0]!.anchor).toEqual({ quote: "reader", spliceByteOffset: content.indexOf("reader") });
  });

  it("the comment shortcut with no selection does nothing and is not defaultPrevented", async () => {
    await openDoc("chordnone", "# Doc\n\nHello world.\n", "Edit");
    const editor = getPmEditor(document);
    act(() => {
      editor.commands.setTextSelection(findPmPos(editor.state.doc, "Hello"));
    });
    const pmRoot = document.querySelector(".ProseMirror") as HTMLElement;
    let notPrevented = false;
    await act(async () => {
      notPrevented = fireEvent.keyDown(pmRoot, CHORD);
    });
    expect(notPrevented).toBe(true);
    expect(screen.queryByRole("form", { name: "Add comment" })).toBeNull();
    expect(screen.queryByRole("form", { name: "Add question" })).toBeNull();

    // A chord typed OUTSIDE the document (a search box, say) never reaches a
    // selection the user left behind in the editor.
    await selectPmQuote("Hello");
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    await act(async () => {
      notPrevented = fireEvent.keyDown(outside, CHORD);
    });
    expect(notPrevented).toBe(true);
    expect(screen.queryByRole("form", { name: "Add comment" })).toBeNull();
    outside.remove();
  });
});
