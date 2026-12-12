// @vitest-environment jsdom
//
// Integration test for the "Copy link to section" affordance (ReadSelectionMenu,
// document-view.tsx's handleCopySectionLink): selecting text inside a rendered
// section and invoking Copy writes a shareable URL whose `#fragment` is the
// enclosing heading's slug, derived from its `data-sourcepos` source offset via
// `slugForHeadingAtOffset` — never the raw rendered DOM `id` (see
// findEnclosingHeadingElement's doc comment: per-block rendering never
// disambiguates duplicate heading text across blocks, so the raw id can
// collide). Also covers: a selection above the first heading links the whole
// document (no fragment), a clipboard failure surfaces the manual-copy
// fallback, a DUPLICATE heading's second occurrence gets the disambiguated
// `-1` slug (the bug fix), and a section well past the top of a longer
// document is still linked correctly.
//
// Selections are built as REAL Ranges over the actual rendered DOM (inside
// the mounted `[data-doc-prose-area]` container) — not a detached fake node —
// because ReadSelectionMenu's visibility gate requires the selection's
// container to be a genuine descendant of proseContainerRef (see document-
// view.tsx's readSelPos effect), unlike the toolbar's own "Comment on
// selection" button.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { resolveSectionAnchor } from "@draftmesh/contracts";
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
import { fireSelectionGesture } from "./cm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";
import { rememberMode } from "../src/ui/doc-mode-memory";

// ---------------------------------------------------------------------------
// Fixed workspace + document: intro text before any heading, then two
// sections with distinct body text to select from.
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSCOPYLINK00000000000AA", path: "/Users/maya/copy-link-test" });
const DOC_PATH = "guide.md";
const DOC_VERSION = "V0";
const DOC_CONTENT =
  "Intro paragraph before any heading.\n\n" +
  "## First Section\n\n" +
  "Content in the first section to select.\n\n" +
  "## Second Section\n\n" +
  "Content in the second section to select.\n";

function doc(path: string) {
  return { path, byteSize: 512, modifiedAt: "2026-07-08T10:00:00.000Z" };
}

type RouteMap = RequestHandler[];

function baseRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DOC_CONTENT, markers: [], versionId: DOC_VERSION })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function renderAndSettle(
  store: ConnectionStore,
  telemetry?: { emit: Mock }
): Promise<void> {
  // DocumentView is a lazy chunk (#666). Load it before rendering so its cold
  // transform is not spent inside the 1s waitFor budget in selectQuoteInProse.
  await import("../src/ui/document-view");
  render(<App store={store} {...(telemetry ? { telemetry } : {})} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(wsPath: string = WS.path): Promise<void> {
  const lastSegment = wsPath.split("/").filter((s) => s.length > 0).pop() ?? wsPath;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox).getAllByRole("option").find(
      (o) => (o.textContent ?? "").includes(lastSegment)
    );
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

// ---------------------------------------------------------------------------
// Real-DOM selection helper: find `quote` inside the mounted prose container
// (a real block widget's rendered text) and mock window.getSelection() to
// return a real, non-collapsed Range over it — a genuine descendant of
// proseContainerRef, unlike a detached fake node.
// ---------------------------------------------------------------------------

function findTextRange(root: Element, quote: string): Range {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = node.textContent ?? "";
    const idx = text.indexOf(quote);
    if (idx !== -1) {
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + quote.length);
      return range;
    }
  }
  throw new Error(`quote not found in rendered DOM: ${quote}`);
}

async function selectQuoteInProse(quote: string): Promise<void> {
  const container = await waitFor(() => {
    // #1460 U4: Read renders through the PM surface; the hidden CM6 buffer
    // inside the same prose area holds the raw bytes, so search PM only.
    const el = document.querySelector(".ProseMirror");
    if (el == null) throw new Error("no .ProseMirror mounted");
    // Also require the quote to actually be rendered yet (block widgets mount
    // asynchronously as CM6 decorations).
    if (!(el.textContent ?? "").includes(quote)) {
      throw new Error(`quote not yet rendered: ${quote}`);
    }
    return el as HTMLElement;
  });
  const range = findTextRange(container, quote);
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    toString: () => quote,
    getRangeAt: () => range,
  } as unknown as Selection);
  await act(async () => {
    fireSelectionGesture();
  });
}

/**
 * #406 Phase 2: the selection menu's row is annotation verbs only — "Copy link
 * to section" and "Share this section" moved into its own "⋯" overflow. Every
 * site below therefore opens that overflow before reaching for the item.
 */
async function findSectionAction(name: string): Promise<HTMLElement> {
  const more = await screen.findByRole("button", { name: "More" });
  await act(async () => {
    fireEvent.click(more);
  });
  const sub = await screen.findByRole("menu", { name: "Section actions" });
  return within(sub).getByRole("button", { name });
}

function stubClipboardSuccess(): Mock {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    writable: true,
    configurable: true,
  });
  return writeText;
}

function stubClipboardFailure(): void {
  Object.defineProperty(navigator, "clipboard", {
    value: {
      writeText: vi.fn().mockRejectedValue(new DOMException("Permission denied", "NotAllowedError")),
    },
    writable: true,
    configurable: true,
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // doc-mode-memory is module-level: a Suggesting-mode case would otherwise
  // reopen every LATER case in Suggesting. That used to pass unnoticed, because
  // the hidden CM6 stack still carried its block widgets behind PM; since
  // issue #500 it is bare there, so the view-mode cases must start in Viewing.
  rememberMode(WS.ws, DOC_PATH, "view");
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("Copy link to section", () => {
  it("copies a URL whose #fragment equals the enclosing heading's slug", async () => {
    const writeText = stubClipboardSuccess();
    const emit = vi.fn();
    await renderAndSettle(storeWith(mswFetch(...baseRoutes())), { emit });
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await selectQuoteInProse("first section to select");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const href = writeText.mock.calls[0]?.[0] as string;
    const url = new URL(href);
    expect(url.searchParams.get("openWs")).toBe(WS.ws);
    expect(url.searchParams.get("doc")).toBe(DOC_PATH);
    // The DOM id rehype-slug assigns to "## First Section" (github-slugger's
    // plain-text-slug convention — no duplicates here to disambiguate).
    expect(url.hash).toBe("#first-section");

    // Confirmation status renders.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-copy-link-status]")).not.toBeNull();
    });

    // `target` distinguishes this from the Files-tree "Copy link to folder"
    // emit, which shares this event name. Tags stay ws + outcome + target —
    // never the doc path, section slug, or URL.
    await waitFor(() => {
      expect(emit).toHaveBeenCalledWith("web.deeplink.copy", {
        ws: WS.ws,
        outcome: "success",
        target: "section",
      });
    });
  });

  it("copies a URL whose #fragment matches the SECOND section when selecting there", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...baseRoutes())));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await selectQuoteInProse("second section to select");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const href = writeText.mock.calls[0]?.[0] as string;
    const url = new URL(href);
    expect(url.hash).toBe("#second-section");
  });

  it("links the whole document (no #fragment) when the selection is above the first heading", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...baseRoutes())));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await selectQuoteInProse("Intro paragraph before any heading");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const href = writeText.mock.calls[0]?.[0] as string;
    const url = new URL(href);
    expect(url.searchParams.get("openWs")).toBe(WS.ws);
    expect(url.searchParams.get("doc")).toBe(DOC_PATH);
    expect(url.hash).toBe("");
  });

  it("surfaces the manual-copy fallback URL when the Clipboard API rejects", async () => {
    stubClipboardFailure();
    await renderAndSettle(storeWith(mswFetch(...baseRoutes())));
    await pickWorkspace();
    await openDocument(DOC_PATH);

    await selectQuoteInProse("first section to select");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    const fallback = await waitFor(() => {
      const el = document.querySelector("[data-dm-copy-link-fallback]");
      if (el == null) throw new Error("no fallback rendered");
      return el as HTMLElement;
    });
    const input = within(fallback).getByRole("textbox", { name: "Section link" }) as HTMLInputElement;
    const url = new URL(input.value);
    expect(url.searchParams.get("openWs")).toBe(WS.ws);
    expect(url.searchParams.get("doc")).toBe(DOC_PATH);
    expect(url.hash).toBe("#first-section");

    // No success confirmation shown alongside the fallback.
    expect(document.querySelector("[data-dm-copy-link-status]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Duplicate heading text: the bug fix. Two "Overview" sections — the raw
// per-block-rendered DOM id is "overview" for BOTH (see
// section-anchor-parity.test.tsx), but the produce path
// (findEnclosingHeadingElement + slugForHeadingAtOffset) must emit the
// disambiguated "overview-1" for the SECOND section, matching the
// consume-side resolver's single whole-document slugger pass.
// ---------------------------------------------------------------------------

const WS_DUP = wsSummary({ ws: "01WSCOPYLINKDUP0000000AA", path: "/Users/maya/copy-link-dup-test" });
const DUP_DOC_CONTENT =
  "# Intro\n\n" +
  "## Overview\n\n" +
  "First overview body text to select.\n\n" +
  "## Overview\n\n" +
  "Second overview body text to select.\n";

function dupRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS_DUP.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: DUP_DOC_CONTENT, markers: [], versionId: DOC_VERSION })
    ),
    http.get(`*/v1/workspaces/${WS_DUP.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS_DUP])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

describe("Copy link to section: duplicate heading text", () => {
  it("copies the disambiguated '-1' slug for the SECOND duplicate section", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...dupRoutes())));
    await pickWorkspace(WS_DUP.path);
    await openDocument(DOC_PATH);

    await selectQuoteInProse("Second overview body text to select");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const href = writeText.mock.calls[0]?.[0] as string;
    const url = new URL(href);
    // The bug fix: never "#overview" (the raw, colliding-with-the-first DOM
    // id) — the disambiguated slug the consume side (resolveSectionAnchor)
    // resolves back to THIS (second) section.
    expect(url.hash).toBe("#overview-1");
  });

  it("copies the plain slug for the FIRST duplicate section", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...dupRoutes())));
    await pickWorkspace(WS_DUP.path);
    await openDocument(DOC_PATH);

    await selectQuoteInProse("First overview body text to select");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const href = writeText.mock.calls[0]?.[0] as string;
    const url = new URL(href);
    expect(url.hash).toBe("#overview");
  });
});

// ---------------------------------------------------------------------------
// A section well past the top of a multi-section document (not the
// first/second heading tested above). Proves the produce path derives the
// slug from the heading's SOURCE offset (data-sourcepos), not from any
// assumption about the section being near the top of the document.
//
// (The genuinely below-the-fold — CM6-hasn't-rendered-it-yet — case is
// exercised on the CONSUME/reveal side by
// document-view-fragment-nav.test.tsx's long-target-document case: a real
// selection can only be made over text that's already rendered, so a
// below-the-fold COPY scenario isn't a reachable user interaction to begin
// with.)
// ---------------------------------------------------------------------------

const WS_LONG = wsSummary({ ws: "01WSCOPYLINKLONG000000AA", path: "/Users/maya/copy-link-long-test" });

function longDocContent(): string {
  let out = "# Long Document\n\n";
  for (let i = 1; i <= 5; i++) {
    out += `## Section ${i}\n\nFiller body text for section ${i}.\n\n`;
  }
  out += "## Final Section\n\nContent in the final section to select.\n";
  return out;
}

const LONG_DOC_CONTENT = longDocContent();

function longRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS_LONG.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: LONG_DOC_CONTENT, markers: [], versionId: DOC_VERSION })
    ),
    http.get(`*/v1/workspaces/${WS_LONG.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS_LONG])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

describe("Copy link to section: a section deep in a multi-section document", () => {
  it("copies the correct slug for a section well past the top of the document", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...longRoutes())));
    await pickWorkspace(WS_LONG.path);
    await openDocument(DOC_PATH);

    await selectQuoteInProse("Content in the final section to select");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const href = writeText.mock.calls[0]?.[0] as string;
    const url = new URL(href);
    expect(url.hash).toBe("#final-section");
  });
});

// ---------------------------------------------------------------------------
// Issue #47: the Suggesting-mode surface. View-mode headings are CM6 block
// widgets carrying `data-sourcepos`; the PM (tiptap) surface renders bare
// <h2> elements with NO sourcepos and NO id, so the DOM-attribute derivation
// can never resolve a section there — the shipped button copied whole-document
// links for every Suggesting-mode selection (focus group 2026-08-16, Raj's
// clipboard). These cases drive the popup from the mounted PM editor and
// assert the fragment survives; the derivation must go through the PM
// position -> source offset mapping instead of DOM attributes.
// ---------------------------------------------------------------------------

async function enterSuggestingMode(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "Suggest" }));
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
}

/** Like `selectQuoteInProse`, but scoped to the VISIBLE PM surface. The CM6
 *  stack stays mounted-but-hidden in PM modes (WEB-005 non-unmount
 *  discipline), so a whole-prose-area tree walk would find the quote in the
 *  hidden CM6 block widget — which still carries `data-sourcepos` — and miss
 *  the production condition entirely. A real Suggesting-mode selection lives
 *  in the PM DOM, where headings have no sourcepos. */
async function selectQuoteInPm(quote: string): Promise<void> {
  const pmRoot = await waitFor(() => {
    const el = document.querySelector(".ProseMirror");
    if (el == null) throw new Error("no .ProseMirror mounted");
    if (!(el.textContent ?? "").includes(quote)) {
      throw new Error(`quote not yet rendered in PM: ${quote}`);
    }
    return el as HTMLElement;
  });
  const range = findTextRange(pmRoot, quote);
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: false,
    rangeCount: 1,
    toString: () => quote,
    getRangeAt: () => range,
  } as unknown as Selection);
  await act(async () => {
    fireSelectionGesture();
  });
}

describe("Copy link to section: Suggesting mode (issue #47)", () => {
  it("copies a URL whose #fragment equals the enclosing heading's slug from the PM surface", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...baseRoutes())));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await enterSuggestingMode();

    await selectQuoteInPm("first section to select");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const href = writeText.mock.calls[0]?.[0] as string;
    const url = new URL(href);
    expect(url.searchParams.get("openWs")).toBe(WS.ws);
    expect(url.searchParams.get("doc")).toBe(DOC_PATH);
    expect(url.hash).toBe("#first-section");
  });

  it("still links the whole document (no #fragment) above the first heading on the PM surface", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...baseRoutes())));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await enterSuggestingMode();

    await selectQuoteInPm("Intro paragraph before any heading");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = new URL(writeText.mock.calls[0]?.[0] as string);
    expect(url.hash).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Issue #47: the heading-hover 🔗 affordance (view mode). A second,
// heading-only hover button beside the block-hover 💬 — Raj's ask three
// rounds running ("every wiki on earth has a ¶ next to the heading"). Slug
// authority is identical to the popup path: minted fresh at click time via
// slugForHeadingAtOffset, so duplicate heading text still gets the
// disambiguated `-1` form, never the colliding raw DOM id.
// ---------------------------------------------------------------------------

/** The mounted block widget whose rendered content contains `text`. */
// #1460 U4: Read is the PM surface — a "widget" is now its top-level node, and
// the hover affordances live in an overlay layer beside the surface (so they
// are looked up on the document, not inside the block).
function widgetContaining(text: string): HTMLElement {
  const widgets = Array.from(document.querySelectorAll(".ProseMirror > *"));
  const hit = widgets.find((w) => (w.textContent ?? "").includes(text));
  if (hit == null) throw new Error(`no block widget containing: ${text}`);
  return hit as HTMLElement;
}

describe("Heading-hover copy-link affordance (issue #47)", () => {
  it("shows 🔗 on heading hover and copies the heading's own slug", async () => {
    const writeText = stubClipboardSuccess();
    const emit = vi.fn();
    await renderAndSettle(storeWith(mswFetch(...baseRoutes())), { emit });
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const headingWidget = widgetContaining("Second Section");
    await act(async () => {
      fireEvent.mouseOver(headingWidget);
    });
    const linkBtn = document.querySelector("[data-dm-heading-link-btn]") as HTMLElement;
    expect(linkBtn).not.toBeNull();
    expect(linkBtn.getAttribute("aria-label")).toBe("Copy link to this heading");

    await act(async () => {
      fireEvent.click(linkBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = new URL(writeText.mock.calls[0]?.[0] as string);
    expect(url.searchParams.get("openWs")).toBe(WS.ws);
    expect(url.searchParams.get("doc")).toBe(DOC_PATH);
    expect(url.hash).toBe("#second-section");

    // Confirmation renders, and telemetry distinguishes the gesture.
    await waitFor(() => {
      expect(document.querySelector("[data-dm-copy-link-status]")).not.toBeNull();
    });
    await waitFor(() => {
      expect(emit).toHaveBeenCalledWith("web.deeplink.copy", {
        ws: WS.ws,
        outcome: "success",
        target: "heading",
      });
    });
  });

  it("offers no 🔗 on non-heading blocks (the 💬 still appears there)", async () => {
    stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...baseRoutes())));
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const bodyWidget = widgetContaining("Content in the first section");
    await act(async () => {
      fireEvent.mouseOver(bodyWidget);
    });
    expect(document.querySelector("[data-dm-heading-link-btn]")).toBeNull();
    expect(document.querySelector("[data-dm-block-comment-btn]")).not.toBeNull();
  });

  it("mints the disambiguated -1 slug for the SECOND of two identical headings", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...dupRoutes())));
    await pickWorkspace(WS_DUP.path);
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // Two widgets render the same "Overview" heading text; the second one in
    // document order is the duplicate that needs the -1 suffix.
    const overviewWidgets = Array.from(document.querySelectorAll(".ProseMirror > *")).filter(
      (w) => (w.matches("h2") || w.querySelector("h2") !== null) && (w.textContent ?? "").includes("Overview")
    );
    expect(overviewWidgets.length).toBe(2);
    const second = overviewWidgets[1] as HTMLElement;
    await act(async () => {
      fireEvent.mouseOver(second);
    });
    const linkBtn = document.querySelector("[data-dm-heading-link-btn]") as HTMLElement;
    await act(async () => {
      fireEvent.click(linkBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = new URL(writeText.mock.calls[0]?.[0] as string);
    expect(url.hash).toBe("#overview-1");
  });
});

// ---------------------------------------------------------------------------
// Issue #161: the 🔗 lift for SETEXT headings.
//
// #47 withheld the affordance on setext blocks because contracts' findHeadings
// was ATX-only, so a link minted there would have named the wrong section (or
// nothing). #161 widened the scan and — the fact the lift actually rests on —
// a `SetextHeading1|2` Lezer block's `from` equals the offset the resolver
// reports for that heading, so `verifiedHeadingSlug`'s round trip holds. This
// drives the real widget, so it proves the affordance is offered AND that what
// it copies resolves.
//
// Nested (blockquoted / list-nested) headings deliberately get no hover 🔗:
// this surface decorates top-level block widgets and such a heading is interior
// to a Blockquote/BulletList block. The last case pins that.
// ---------------------------------------------------------------------------

const WS_SETEXT = wsSummary({
  ws: "01WSCOPYLINKSETEXT0000AA",
  path: "/Users/maya/copy-link-setext-test",
});
const SETEXT_DOC_CONTENT =
  "# Intro\n\n" +
  "Setext Section\n" +
  "--------------\n\n" +
  "Body under the setext heading.\n\n" +
  "> ## Quoted Aside\n" +
  "> Quoted body text.\n";

function setextRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS_SETEXT.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: SETEXT_DOC_CONTENT, markers: [], versionId: DOC_VERSION })
    ),
    http.get(`*/v1/workspaces/${WS_SETEXT.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS_SETEXT])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

describe("Heading-hover copy-link affordance: setext headings (issue #161)", () => {
  it("offers the 🔗 on a setext heading and copies its resolving slug", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...setextRoutes())));
    await pickWorkspace(WS_SETEXT.path);
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const headingWidget = widgetContaining("Setext Section");
    await act(async () => {
      fireEvent.mouseOver(headingWidget);
    });
    const linkBtn = document.querySelector("[data-dm-heading-link-btn]") as HTMLElement;
    expect(linkBtn).not.toBeNull();

    await act(async () => {
      fireEvent.click(linkBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = new URL(writeText.mock.calls[0]?.[0] as string);
    expect(url.hash).toBe("#setext-section");

    // The link is honest, not just present: the consume side resolves that
    // fragment back to the setext heading's own start.
    const resolved = resolveSectionAnchor(SETEXT_DOC_CONTENT, {
      kind: "heading",
      slug: "setext-section",
      quote: null,
    });
    expect(resolved.status).toBe("resolved");
    if (resolved.status !== "resolved") return;
    expect(resolved.start).toBe(SETEXT_DOC_CONTENT.indexOf("Setext Section"));
  });

  it("still offers no 🔗 on the blockquote block holding a nested heading", async () => {
    stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...setextRoutes())));
    await pickWorkspace(WS_SETEXT.path);
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const quoteWidget = widgetContaining("Quoted Aside");
    await act(async () => {
      fireEvent.mouseOver(quoteWidget);
    });
    expect(document.querySelector("[data-dm-heading-link-btn]")).toBeNull();

    // But the heading IS nameable — the picker and the selection popup reach it
    // from a source offset rather than from a block widget.
    const resolved = resolveSectionAnchor(SETEXT_DOC_CONTENT, {
      kind: "heading",
      slug: "quoted-aside",
      quote: null,
    });
    expect(resolved.status).toBe("resolved");
  });
});

// ---------------------------------------------------------------------------
// Issue #47 hardening: a marker-BEARING document (every real document has
// envelopes; every pre-#47 fixture was marker-free — the same
// narrower-than-production *class* of gap that let the Suggesting-mode
// regression ship, though THAT bug was mode-shaped, not marker-shaped). The
// envelope sits between the two sections so any produce-path scanner that
// mishandles marker comment regions would mis-slug or mis-offset. Covers all
// three produce gestures: the view-mode popup, the heading-hover button, and
// (the one the #47 fix actually changed) the Suggesting-mode popup.
// ---------------------------------------------------------------------------

const WS_MARKED = wsSummary({ ws: "01WSCOPYLINKMRK0000000AA", path: "/Users/maya/copy-link-marked" });
const MARKED_DOC_CONTENT =
  "Intro paragraph before any heading.\n\n" +
  "## First Section\n\n" +
  "Content in the first section to select." +
  '<!-- @draftmesh{"type":"comment","id":"m1","author":"Maya","body":"check this","anchor":{"quote":"first section","spliceByteOffset":60}} -->\n\n' +
  "## Second Section\n\n" +
  "Content in the second section to select.\n";

function markedRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS_MARKED.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: MARKED_DOC_CONTENT, markers: [], versionId: DOC_VERSION })
    ),
    http.get(`*/v1/workspaces/${WS_MARKED.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS_MARKED])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

describe("Copy link to section: marker-bearing document (issue #47 hardening)", () => {
  it("still copies the enclosing heading's slug past an in-file marker envelope", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...markedRoutes())));
    await pickWorkspace(WS_MARKED.path);
    await openDocument(DOC_PATH);

    await selectQuoteInProse("second section to select");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = new URL(writeText.mock.calls[0]?.[0] as string);
    expect(url.hash).toBe("#second-section");
  });

  it("heading-hover 🔗 mints the right slug on the marker-bearing doc too", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...markedRoutes())));
    await pickWorkspace(WS_MARKED.path);
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const headingWidget = widgetContaining("Second Section");
    await act(async () => {
      fireEvent.mouseOver(headingWidget);
    });
    const linkBtn = document.querySelector("[data-dm-heading-link-btn]") as HTMLElement;
    await act(async () => {
      fireEvent.click(linkBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = new URL(writeText.mock.calls[0]?.[0] as string);
    expect(url.hash).toBe("#second-section");
  });
});

describe("Copy link to section: Suggesting mode on a marker-bearing document (issue #47)", () => {
  it("the PM derivation still mints the enclosing heading's slug past a marker envelope", async () => {
    const writeText = stubClipboardSuccess();
    await renderAndSettle(storeWith(mswFetch(...markedRoutes())));
    await pickWorkspace(WS_MARKED.path);
    await openDocument(DOC_PATH);
    await enterSuggestingMode();

    await selectQuoteInPm("second section to select");

    const copyBtn = await findSectionAction("Copy link to section");
    await act(async () => {
      fireEvent.click(copyBtn);
    });

    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const url = new URL(writeText.mock.calls[0]?.[0] as string);
    expect(url.hash).toBe("#second-section");
  });
});

// ---------------------------------------------------------------------------
// Issue #47 review fixes: the refuse-to-copy branch. Two shapes where the
// clicked heading cannot be honestly named on the wire:
//   1. An image-only title — a REAL heading (empty string is valid
//      github-slugger output, see doc-headings.ts), but an empty slug cannot
//      ride a URL fragment.
//   2. An empty `#` heading — Lezer calls it ATXHeading1 (so the 🔗 renders),
//      but contracts' findHeadings drops it, and the raw
//      slugForHeadingAtOffset fallback would mint the PRECEDING heading's
//      slug (the blocking review finding: a link to the WRONG section,
//      reported as success). The round-trip-verified mint refuses instead,
//      visibly.
// ---------------------------------------------------------------------------

const WS_UNNAME = wsSummary({ ws: "01WSCOPYLINKUNN0000000AA", path: "/Users/maya/copy-link-unname" });
const UNNAME_DOC_CONTENT =
  "## Alpha\n\n" +
  "Body of alpha.\n\n" +
  "# ![](cover.png)\n\n" +
  "Body under the image-only heading.\n\n" +
  "#\n\n" +
  "Body after the empty heading.\n";

function unnameRoutes(): RouteMap {
  return [
    http.get(`*/v1/workspaces/${WS_UNNAME.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({ content: UNNAME_DOC_CONTENT, markers: [], versionId: DOC_VERSION })
    ),
    http.get(`*/v1/workspaces/${WS_UNNAME.ws}/docs`, () => docsPageResponse([doc(DOC_PATH)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS_UNNAME])),
    http.get("*/v1/info", () => infoResponse()),
  ];
}

describe("Heading-hover 🔗 refuses unnameable headings (issue #47 review fix)", () => {
  async function openUnnameDoc(emit?: Mock): Promise<void> {
    await renderAndSettle(
      storeWith(mswFetch(...unnameRoutes())),
      emit ? { emit } : undefined
    );
    await pickWorkspace(WS_UNNAME.path);
    await openDocument(DOC_PATH);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
  }

  /** The block widget whose rendered content holds a heading matching `pick`. */
  function headingWidget(pick: (h: HTMLElement) => boolean): HTMLElement {
    const widgets = Array.from(document.querySelectorAll<HTMLElement>(".ProseMirror > *"));
    const hit = widgets.find((w) => {
      const h = w.matches("h1, h2, h3, h4, h5, h6") ? w : w.querySelector<HTMLElement>("h1, h2, h3, h4, h5, h6");
      return h != null && pick(h);
    });
    if (hit == null) throw new Error("no matching heading widget");
    return hit;
  }

  it("image-only heading: no copy, a visible message, and a fallback telemetry outcome", async () => {
    const writeText = stubClipboardSuccess();
    const emit = vi.fn();
    await openUnnameDoc(emit);

    const widget = headingWidget((h) => h.querySelector("img") != null);
    await act(async () => {
      fireEvent.mouseOver(widget);
    });
    const linkBtn = document.querySelector("[data-dm-heading-link-btn]") as HTMLElement;
    expect(linkBtn).not.toBeNull();
    await act(async () => {
      fireEvent.click(linkBtn);
    });

    // NOT a silent no-op: the user gets told, nothing lands on the clipboard,
    // and the miss is telemetered.
    expect(writeText).not.toHaveBeenCalled();
    await waitFor(() => {
      const status = document.querySelector("[data-dm-copy-link-status]");
      expect(status?.textContent ?? "").toContain("can't be linked");
    });
    expect(emit).toHaveBeenCalledWith("web.deeplink.copy", {
      ws: WS_UNNAME.ws,
      outcome: "fallback",
      target: "heading",
    });
  });

  it("empty `#` heading: refuses rather than minting the PRECEDING heading's slug", async () => {
    const writeText = stubClipboardSuccess();
    await openUnnameDoc();

    const widget = headingWidget((h) => (h.textContent ?? "").trim() === "" && h.querySelector("img") == null);
    await act(async () => {
      fireEvent.mouseOver(widget);
    });
    const linkBtn = document.querySelector("[data-dm-heading-link-btn]") as HTMLElement;
    expect(linkBtn).not.toBeNull();
    await act(async () => {
      fireEvent.click(linkBtn);
    });

    // The blocking review finding: before the round-trip guard this copied
    // "#alpha" — a link to a DIFFERENT section — with outcome:"success".
    expect(writeText).not.toHaveBeenCalled();
  });
});
