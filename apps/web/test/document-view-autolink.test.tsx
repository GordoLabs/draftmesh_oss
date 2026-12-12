// @vitest-environment jsdom
//
// Issue #883 Part A, end to end through <DocumentView> (the
// document-view-trail.test.tsx harness): autodetected references on the View
// surface resolve against the shell's document list (a `docTreeStore` — here a
// hand-driven fake, so the list's arrival is under the test's control and no
// listing request is involved), clicks route through handleLinkClick, an
// external link opens a new tab instead of navigating the app's tab (G1), a
// same-origin deep link navigates in-app (G5), and viewing writes nothing
// (D1 — the file is never rewritten).

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import { DocumentView } from "../src/ui/document-view";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import type { DocsState, DocsStore } from "../src/workspaces/docs-store";
import type { DocTreeStore } from "../src/workspaces/doc-tree-store";
import { TOKEN, stubProvider, infoResponse, docReadResponse } from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { getPmEditor } from "./pm-test-utils";

// jsdom has no layout engine; the Edit/Suggest cases mount a real ProseMirror
// view (same minimal polyfills as document-view-edit-mode.test.tsx).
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

const PATH = "README.md";
const TARGET = "specs/target.md";

function content(ws: string): string {
  return [
    "# Readme",
    "",
    "See specs/target.md and missing.md for detail.",
    "",
    "Background lives in overview.md.",
    "",
    "Visit [the site](https://example.com/page) today.",
    "",
    `Or the [deep link](${window.location.origin}/?openWs=${ws}&doc=specs%2Ftarget.md).`,
    "",
  ].join("\n");
}

function item(path: string): DocListItem {
  return { path, byteSize: 100, modifiedAt: "2026-10-05T10:00:00.000Z" } as DocListItem;
}

/** A DocsStore whose state the test sets, and a tree that hands it out. */
function fakeTree(ws: string, initial: DocsState): { tree: DocTreeStore; set: (s: DocsState) => void } {
  let state = initial;
  const listeners = new Set<() => void>();
  const docs: DocsStore = {
    getState: () => state,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    open: async () => {},
    loadMore: async () => {},
    retry: async () => {},
    refresh: async () => {},
  };
  const tree: DocTreeStore = {
    ensureWorkspace: () => docs,
    getWorkspace: (w) => (w === ws ? docs : undefined),
    subscribe: () => () => {},
  };
  return {
    tree,
    set: (s) => {
      state = s;
      for (const l of listeners) l();
    },
  };
}

function loaded(ws: string, paths: string[]): DocsState {
  return { status: "loaded", ws, docs: paths.map(item), nextCursor: null, loadingMore: false };
}

async function mount(
  ws: string,
  tree: DocTreeStore,
  onNavigateDoc: (ws: string, path: string) => void
): Promise<ReturnType<typeof mswFetch>> {
  const inner = mswFetch(
    http.get(`*/v1/workspaces/${ws}/docs/${PATH}`, () =>
      docReadResponse({ content: content(ws), markers: [], versionId: "V1" })
    ),
    http.get("*/v1/info", () => infoResponse())
  );
  const connStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn: inner,
  });
  await connStore.connect();
  const connState = connStore.getState();
  if (connState.status !== "connected") throw new Error("test setup: connection did not settle");
  const { request } = connState;
  const docReadStore = createDocReadStore({ request });
  render(
    <DocumentView
      docReadStore={docReadStore}
      docSaveStore={createDocSaveStore({ request })}
      docHistoryStore={createDocHistoryStore({ request })}
      markerOpStore={createMarkerOpStore({ request })}
      approvalOpStore={createApprovalOpStore({ request })}
      signoffRequestOpStore={createSignoffRequestOpStore({ request })}
      request={request}
      onNavigateDoc={onNavigateDoc}
      docTreeStore={tree}
    />
  );
  await act(async () => {
    void docReadStore.open(ws, PATH);
  });
  // #1460 U4: Read renders through the PM surface.
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
  return inner;
}

function anchorWithText(text: string): HTMLAnchorElement {
  const a = Array.from(document.querySelectorAll<HTMLAnchorElement>(".ProseMirror a")).find((el) =>
    (el.textContent ?? "").startsWith(text)
  );
  if (a === undefined) throw new Error(`no rendered anchor "${text}"`);
  return a;
}

function click(el: Element): MouseEvent {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  el.dispatchEvent(event);
  return event;
}

/** Every request that is not a GET — viewing must issue none against a doc. */
function writes(fetchSpy: ReturnType<typeof mswFetch>): string[] {
  return fetchSpy.mock.calls
    .map(([input, init]) => {
      const req = input instanceof Request ? input : null;
      const method = (req?.method ?? init?.method ?? "GET").toUpperCase();
      return `${method} ${new URL(req ? req.url : String(input)).pathname}`;
    })
    .filter((line) => !line.startsWith("GET ") && line.includes("/docs/"));
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("DocumentView — autodetected references (#883)", () => {
  it("links a listed reference, leaves an unlisted one as text, and navigates on click", async () => {
    const ws = "01WSAUTOLINKDV00000000AAA";
    const { tree } = fakeTree(ws, loaded(ws, [PATH, TARGET]));
    const onNavigateDoc = vi.fn();
    const fetchSpy = await mount(ws, tree, onNavigateDoc);

    const a = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".ProseMirror .dm-autolink");
      if (el === null) throw new Error("no autolink yet");
      return el;
    });
    expect(a.textContent).toBe("specs/target.md");
    expect(a.getAttribute("data-dm-ref-href")).toBe("/specs/target.md");
    // `missing.md` is not listed: no link.
    expect(Array.from(document.querySelectorAll(".ProseMirror .dm-autolink")).some((el) => el.textContent === "missing.md")).toBe(
      false
    );

    const event = click(a);
    expect(event.defaultPrevented).toBe(true);
    expect(onNavigateDoc).toHaveBeenCalledWith(ws, TARGET);
    // Viewing (and following) wrote nothing to any document.
    expect(writes(fetchSpy)).toEqual([]);
  });

  it("lights a reference up when the document list arrives after first paint", async () => {
    const ws = "01WSAUTOLINKDV00000000BBB";
    const fake = fakeTree(ws, { status: "loading", ws });
    await mount(ws, fake.tree, vi.fn());
    expect(document.querySelector(".ProseMirror .dm-autolink")).toBeNull();

    act(() => fake.set(loaded(ws, [PATH, TARGET])));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-autolink")?.getAttribute("data-dm-ref-href")).toBe("/specs/target.md");
    });
  });

  it("suppresses the basename rung while the list is partial, then links once it is complete", async () => {
    const ws = "01WSAUTOLINKDV00000000FFF";
    const paths = [PATH, TARGET, "product/overview.md"];
    const fake = fakeTree(ws, { ...(loaded(ws, paths) as Extract<DocsState, { status: "loaded" }>), nextCursor: "c1" });
    await mount(ws, fake.tree, vi.fn());
    const hrefs = (): (string | null)[] =>
      Array.from(document.querySelectorAll(".ProseMirror .dm-autolink")).map((a) => a.getAttribute("data-dm-ref-href"));
    // An exact listed path resolves on a partial list; a bare basename does not.
    await waitFor(() => expect(hrefs()).toEqual(["/specs/target.md"]));

    act(() => fake.set(loaded(ws, paths)));
    await waitFor(() => expect(hrefs()).toEqual(["/specs/target.md", "/product/overview.md"]));
  });

  it("opens an external link in a new tab and leaves the document where it is", async () => {
    const ws = "01WSAUTOLINKDV00000000CCC";
    const { tree } = fakeTree(ws, loaded(ws, [PATH, TARGET]));
    const onNavigateDoc = vi.fn();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    await mount(ws, tree, onNavigateDoc);

    const a = anchorWithText("the site");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toContain("noopener");
    expect(a.getAttribute("rel")).toContain("noreferrer");
    const event = click(a);
    expect(event.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith("https://example.com/page", "_blank", "noopener,noreferrer");
    expect(onNavigateDoc).not.toHaveBeenCalled();
  });

  it("navigates a same-origin deep link into this workspace in-app", async () => {
    const ws = "01WSAUTOLINKDV00000000DDD";
    const { tree } = fakeTree(ws, loaded(ws, [PATH, TARGET]));
    const onNavigateDoc = vi.fn();
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    await mount(ws, tree, onNavigateDoc);

    const event = click(anchorWithText("deep link"));
    expect(event.defaultPrevented).toBe(true);
    expect(onNavigateDoc).toHaveBeenCalledWith(ws, TARGET);
    expect(open).not.toHaveBeenCalled();
  });

  /** Switch the mounted document to a PM mode and wait for the decorated
   *  reference; returns the PM position inside it. */
  async function enterPmMode(name: "Edit" | "Suggest"): Promise<number> {
    fireEvent.click(screen.getByRole("button", { name }));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror .dm-autolink")?.textContent).toBe("specs/target.md");
    });
    const editor = getPmEditor();
    let pos = -1;
    editor.state.doc.descendants((node, at) => {
      if (pos !== -1 || !node.isText) return;
      const i = (node.text ?? "").indexOf("specs/target.md");
      if (i !== -1) pos = at + i + 3;
    });
    if (pos === -1) throw new Error("reference text not in the PM doc");
    return pos;
  }

  /** Drive the PM click handlers the way a real mouseup does. Both modifier
   *  flags are set when `modifier` is asked for, so the case holds on either
   *  platform's ⌘ / Ctrl rule. */
  function pmClick(pos: number, modifier: boolean): boolean {
    const view = getPmEditor().view;
    const event = new MouseEvent("mouseup", { button: 0, metaKey: modifier, ctrlKey: modifier });
    const span = document.querySelector(".ProseMirror .dm-autolink");
    if (span !== null) Object.defineProperty(event, "target", { value: span });
    return view.someProp("handleClick", (f) => f(view, pos, event)) === true;
  }

  it("Edit: decorates a listed reference and a ⌘/Ctrl-click navigates; a plain click does not", async () => {
    const ws = "01WSAUTOLINKDV00000000GGG";
    const { tree } = fakeTree(ws, loaded(ws, [PATH, TARGET]));
    const onNavigateDoc = vi.fn();
    await mount(ws, tree, onNavigateDoc);
    const pos = await enterPmMode("Edit");

    expect(pmClick(pos, false)).toBe(false);
    expect(onNavigateDoc).not.toHaveBeenCalled();

    let handled = false;
    act(() => {
      handled = pmClick(pos, true);
    });
    expect(handled).toBe(true);
    expect(onNavigateDoc).toHaveBeenCalledWith(ws, TARGET);
  });

  it("Suggest: a plain click on a decorated reference navigates", async () => {
    const ws = "01WSAUTOLINKDV00000000HHH";
    const { tree } = fakeTree(ws, loaded(ws, [PATH, TARGET]));
    const onNavigateDoc = vi.fn();
    await mount(ws, tree, onNavigateDoc);
    const pos = await enterPmMode("Suggest");

    let handled = false;
    act(() => {
      handled = pmClick(pos, false);
    });
    expect(handled).toBe(true);
    expect(onNavigateDoc).toHaveBeenCalledWith(ws, TARGET);
  });

  it("renders references as plain text with no document list", async () => {
    const ws = "01WSAUTOLINKDV00000000EEE";
    const fake = fakeTree(ws, { status: "idle" });
    await mount(ws, fake.tree, vi.fn());
    expect(document.querySelector(".ProseMirror .dm-autolink")).toBeNull();
    // #1460 U4: on the PM surface an unresolved reference is plain text.
    expect(document.querySelector(".ProseMirror")?.textContent ?? "").toContain("specs/target.md");
  });
});
