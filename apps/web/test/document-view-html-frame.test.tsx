// @vitest-environment jsdom
//
// End-to-end: commenting on an HTML document through the sandboxed frame's
// selection bridge.
//
// The host page can never read the frame's selection (opaque origin), so the
// whole flow hangs off a postMessage: bridge message → parent-side mapping onto
// the raw source → ReadSelectionMenu → composer → the SAME marker-op POST every
// other comment path uses. The assertions that matter are (a) the POSTed anchor
// really addresses the quoted bytes, and (b) a message from the wrong window is
// ignored — the frame is untrusted content and `event.source` is the only guard
// standing between it and the comment pipeline.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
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
import { openWorkspacePicker } from "./shell-test-utils";

if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

const HTML_PATH = "page.html";
const HTML_CONTENT = "<h1>Plan</h1>\n<p>\n  ship the\n  release by Q3\n</p>\n";
/** Raw span the rendered selection "ship the release by Q3" maps back to. */
const QUOTE = "ship the\n  release by Q3";

type RouteMap = RequestHandler[];

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSFRM${tag.padEnd(19, "0").slice(0, 19).toUpperCase()}`,
    path: `/Users/frame/${tag}`,
  });
}

function frameTokenResponse(token: string): Response {
  return new Response(JSON.stringify({ token, url: `/doc-frame/${token}` }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** Open a single-doc HTML workspace with the frame-token route wired. */
async function openHtmlDoc(
  tag: string,
  opts: { markerRoute?: RouteMap; onFetch?: (input: RequestInfo | URL, init?: RequestInit) => void } = {}
): Promise<void> {
  const ws = makeWs(tag);
  let tokenCount = 0;
  const routes: RouteMap = [
    http.post(`*/v1/workspaces/${ws.ws}/doc-frame-token`, () => frameTokenResponse(`tok-${++tokenCount}`)),
    http.get(`*/v1/workspaces/${ws.ws}/docs/${HTML_PATH}`, () =>
      docReadResponse({ content: HTML_CONTENT, markers: [], versionId: "V0" })
    ),
    ...(opts.markerRoute ?? []),
    http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
      docsPageResponse([{ path: HTML_PATH, byteSize: 128, modifiedAt: "2026-07-24T10:00:00.000Z" }], null)
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([ws])),
    http.get("*/v1/info", () => infoResponse()),
  ];
  const base = mswFetch(...routes) as unknown as (
    i: RequestInfo | URL,
    o?: RequestInit
  ) => Promise<Response>;
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    opts.onFetch?.(input, init);
    return base(input, init);
  }) as unknown as typeof fetch;

  const store: ConnectionStore = createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });

  const lastSegment = ws.path.split("/").filter((s) => s.length > 0).pop()!;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
    if (!option) throw new Error("no workspace option");
    fireEvent.click(option.querySelector("button")!);
  });

  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(HTML_PATH));
    if (!leaf) throw new Error("no doc leaf");
    fireEvent.click(leaf);
  });

  await waitFor(() => {
    expect(document.querySelector("[data-dm-html-doc-frame] iframe")?.getAttribute("src")).toBe(
      "/doc-frame/tok-1"
    );
  });
}

function frameWindow(): Window {
  const el = document.querySelector("[data-dm-html-doc-frame] iframe") as HTMLIFrameElement;
  expect(el.contentWindow).not.toBeNull();
  return el.contentWindow!;
}

async function postFromFrame(data: unknown, source: Window | null): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new MessageEvent("message", { data, source, origin: "null" } as MessageEventInit)
    );
  });
}

function selectionMessage(text: string, before = "", after = ""): unknown {
  return {
    dm: "selection",
    text,
    before,
    after,
    rect: { top: 120, left: 40, width: 200, height: 18 },
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("html doc-frame: selection → comment", () => {
  it("maps a bridge selection, shows a Comment-only menu, and posts the mapped anchor", async () => {
    const ws = makeWs("post");
    let postBody: unknown = null;
    let tokenCount = 0;
    let postCount = 0;
    const created = marker({
      id: "c-frame-1",
      status: "open",
      anchor: QUOTE,
      spliceByteOffset: HTML_CONTENT.indexOf(QUOTE),
      payload: { text: "still Q3?" },
    });
    const routes: RouteMap = [
      http.post(`*/v1/workspaces/${ws.ws}/doc-frame-token`, () => frameTokenResponse(`tok-${++tokenCount}`)),
      http.post(`*/v1/workspaces/${ws.ws}/docs/${HTML_PATH}/markers`, () => {
        postCount += 1;
        return markerAddResponse(created, `V${postCount}`);
      }),
      http.get(`*/v1/workspaces/${ws.ws}/docs/${HTML_PATH}`, () =>
        docReadResponse({
          content: HTML_CONTENT,
          markers: postCount === 0 ? [] : [created],
          versionId: `V${postCount}`,
        })
      ),
      http.get(`*/v1/workspaces/${ws.ws}/docs`, () =>
        docsPageResponse([{ path: HTML_PATH, byteSize: 128, modifiedAt: "2026-07-24T10:00:00.000Z" }], null)
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([ws])),
      http.get("*/v1/info", () => infoResponse()),
    ];
    const base = mswFetch(...routes) as unknown as (
      i: RequestInfo | URL,
      o?: RequestInit
    ) => Promise<Response>;
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST" && String(input).endsWith("/markers")) {
        postBody = JSON.parse(init!.body as string);
      }
      return base(input, init);
    }) as unknown as typeof fetch;

    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    const lastSegment = ws.path.split("/").filter((s) => s.length > 0).pop()!;
    const listbox = await openWorkspacePicker();
    await waitFor(() => {
      const option = within(listbox)
        .getAllByRole("option")
        .find((o) => (o.textContent ?? "").includes(lastSegment));
      if (!option) throw new Error("no workspace option");
      fireEvent.click(option.querySelector("button")!);
    });
    const tree = await screen.findByRole("tree");
    await waitFor(() => {
      const leaf = within(tree)
        .getAllByRole("treeitem")
        .find((i) => i.hasAttribute("aria-selected") && (i.textContent ?? "").includes(HTML_PATH));
      if (!leaf) throw new Error("no doc leaf");
      fireEvent.click(leaf);
    });
    // The file's first mount pays the editor's cold load (about 1.2 s on a
    // 4-core runner), past waitFor's 1 s default.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-html-doc-frame] iframe")).not.toBeNull();
    }, { timeout: 5000 });
    // waitFor can see the frame before React has run the passive effect that
    // attaches the selection listener; a message posted then is simply lost.
    await act(async () => {});

    // No selection yet → no menu.
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();

    await postFromFrame(selectionMessage("ship the release by Q3"), frameWindow());

    const menu = document.querySelector("[data-dm-read-selection-menu]");
    expect(menu).not.toBeNull();
    const menuEl = menu as HTMLElement;
    // Comment only: HTML has no suggestion surface, and "Copy link to section"
    // cannot be derived from an opaque-origin selection.
    expect(within(menuEl).getByRole("button", { name: "Comment on this selection" })).toBeTruthy();
    expect(within(menuEl).queryByRole("button", { name: "Suggest edit" })).toBeNull();
    expect(within(menuEl).queryByRole("button", { name: "Copy link to section" })).toBeNull();

    await act(async () => {
      fireEvent.click(within(menuEl).getByRole("button", { name: "Comment on this selection" }));
    });

    const composer = await screen.findByRole("form", { name: "Add comment" });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "still Q3?" },
      });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    await waitFor(() => expect(postBody).not.toBeNull());
    expect(postBody).toMatchObject({
      baseVersionId: "V0",
      type: "comment",
      anchor: { quote: QUOTE, spliceByteOffset: HTML_CONTENT.indexOf(QUOTE) },
      payload: { text: "still Q3?" },
    });
    // The anchor must genuinely address those bytes in the document the daemon
    // holds — the invariant the whole mapping exists to preserve.
    const { anchor } = postBody as { anchor: { quote: string; spliceByteOffset: number } };
    expect(HTML_CONTENT.slice(anchor.spliceByteOffset, anchor.spliceByteOffset + anchor.quote.length)).toBe(
      anchor.quote
    );
  });

  it("ignores a selection message from a window that is not the frame", async () => {
    await openHtmlDoc("spoof");

    await postFromFrame(selectionMessage("ship the release by Q3"), window);
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();

    // …and the very same payload from the real frame DOES open the menu, so
    // this test can never pass by the message being malformed.
    await postFromFrame(selectionMessage("ship the release by Q3"), frameWindow());
    expect(document.querySelector("[data-dm-read-selection-menu]")).not.toBeNull();
  });

  it("hides the menu when the frame reports the selection was cleared", async () => {
    await openHtmlDoc("cleared");

    await postFromFrame(selectionMessage("ship the release by Q3"), frameWindow());
    expect(document.querySelector("[data-dm-read-selection-menu]")).not.toBeNull();

    await postFromFrame({ dm: "selection-cleared" }, frameWindow());
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();
  });

  // The token assertion is the discriminating half here: a Code round trip
  // genuinely unmounts the frame, so coming back MUST mint a second token (the
  // first is single-use and long since burnt). The stale-hint assertion pins
  // the paired bookkeeping — the baseline resets with the frame, so a
  // freshly-minted frame is never diffed against the previous one's bytes.
  it("re-mints a fresh token on a Code round trip, with no stale hint on arrival", async () => {
    await openHtmlDoc("roundtrip");
    expect(screen.queryByText(/Rendered view may be stale/)).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Source" }));
    });
    expect(document.querySelector("[data-dm-html-doc-frame]")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Read" }));
    });

    // The round trip unmounted the frame, so coming back mints a NEW token —
    // a frame showing the very latest bytes. Diffing it against the baseline
    // the PREVIOUS frame captured would claim it was stale on arrival.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-html-doc-frame] iframe")?.getAttribute("src")).toBe(
        "/doc-frame/tok-2"
      );
    });
    expect(screen.queryByText(/Rendered view may be stale/)).toBeNull();
  });

  it("still opens the composer for text that exists only at runtime (orphan anchor)", async () => {
    await openHtmlDoc("orphan");

    await postFromFrame(selectionMessage("generated by a script at runtime"), frameWindow());
    const menu = document.querySelector("[data-dm-read-selection-menu]") as HTMLElement;
    expect(menu).not.toBeNull();
    await act(async () => {
      fireEvent.click(within(menu).getByRole("button", { name: "Comment on this selection" }));
    });

    // Losing the comment would be the worst outcome; the daemon records an
    // orphaned marker with the quote preserved instead.
    expect(await screen.findByRole("form", { name: "Add comment" })).toBeTruthy();
  });
});

// Issue #408: a `navigate` bridge message opens another document of the SAME
// workspace, through the same navigation the tree and internal links use. The
// frame is untrusted, so the discriminating assertions are the negatives: a
// climbing path, a URL, and a message from the wrong window all go nowhere.
describe("html doc-frame: navigate", () => {
  const TARGET = "boards/checkout.html";

  function mintedPaths(fetchFn: ReturnType<typeof vi.fn>): string[] {
    return fetchFn.mock.calls
      .filter(([input, init]) => String(input).endsWith("/doc-frame-token") && init?.method === "POST")
      .map(([, init]) => (JSON.parse(String(init?.body)) as { path: string }).path);
  }

  it("opens the named document when the frame asks", async () => {
    const calls = vi.fn();
    await openHtmlDoc("nav", {
      markerRoute: [
        http.get(`*/v1/workspaces/${makeWs("nav").ws}/docs/${TARGET}`, () =>
          docReadResponse({ content: "<h1>Checkout</h1>", markers: [], versionId: "V1" })
        ),
      ],
      onFetch: calls,
    });
    expect(mintedPaths(calls)).toEqual([HTML_PATH]);

    await postFromFrame({ dm: "navigate", doc: TARGET }, frameWindow());

    // The target mounted its own frame: a fresh single-use token for ITS path.
    await waitFor(() => expect(mintedPaths(calls)).toEqual([HTML_PATH, TARGET]));
    expect(document.querySelector("[data-dm-html-doc-frame] iframe")?.getAttribute("title")).toBe(
      `Rendered view of ${TARGET}`
    );
  });

  // The bridge forwards a link's raw #fragment as `section` for every target.
  // pendingFragment only knows markdown headings, so on an .html target it
  // must be dropped — not resolved to "unresolved" and painted as a false
  // "section no longer exists" notice over a page that has the anchor.
  it("opens an .html target with a #fragment at the top, with no section-not-found notice", async () => {
    const calls = vi.fn();
    await openHtmlDoc("navfrag", {
      markerRoute: [
        http.get(`*/v1/workspaces/${makeWs("navfrag").ws}/docs/${TARGET}`, () =>
          docReadResponse({ content: '<h2 id="summary">Summary</h2>', markers: [], versionId: "V1" })
        ),
      ],
      onFetch: calls,
    });

    await postFromFrame({ dm: "navigate", doc: TARGET, section: "summary" }, frameWindow());

    await waitFor(() => expect(mintedPaths(calls)).toEqual([HTML_PATH, TARGET]));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.queryByText(/section that no longer exists/)).toBeNull();
  });

  it("ignores a climbing path, a URL, and a message from a window that is not the frame", async () => {
    const calls = vi.fn();
    await openHtmlDoc("navno", { onFetch: calls });

    await postFromFrame({ dm: "navigate", doc: "../outside.html" }, frameWindow());
    await postFromFrame({ dm: "navigate", doc: "https://evil.example/x.html" }, frameWindow());
    await postFromFrame({ dm: "navigate", doc: "shots/a.png" }, frameWindow());
    await postFromFrame({ dm: "navigate", doc: TARGET }, window);

    expect(mintedPaths(calls)).toEqual([HTML_PATH]);
    expect(document.querySelector("[data-dm-html-doc-frame] iframe")?.getAttribute("title")).toBe(
      `Rendered view of ${HTML_PATH}`
    );
  });
});
