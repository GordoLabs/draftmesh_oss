// @vitest-environment jsdom
//
// #313 D3: the desktop address bar follows the open document — `replaceState`
// only, never `pushState` (`navStack` plus the toolbar's Back button is this
// app's one navigator).
//
// This suite is the enumerated-site list from the spec, because the sync is the
// risky half of #313 and every one of these is a site where getting it wrong
// passes an ordinary test:
//
//   (a) a boot `?marker=` link must still reveal its comment — AND still be in
//       the address afterwards. The reveal alone proves nothing: it is stashed
//       off the parsed link before any effect runs, so a sync that stripped the
//       URL a render too early would leave this half green and lose the link on
//       the next reload. The URL assertion is the discriminating one.
//   (d) closing the last document takes `doc` back off — and, since issue
//       #468, leaves the workspace Home address `?openWs=<ws>`.
//   (e) a `?dir=` boot names a folder, not a document: `openWs` AND `dir` must
//       both survive (`parseDirDeepLink` needs both, so stripping `openWs`
//       leaves a dead link), and no `doc` is minted.
//
// Site (b) — the `?openWs`-only boot (issue #468: now the Home address, kept)
// — is boot-open-ws.test.tsx; site (c), the grant fallback, is
// deep-link-grant-fallback.test.tsx. Both must stay green through this change
// and are deliberately not re-written here.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { parseDeepLink } from "../src/workspaces/deep-link-param";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  marker,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";

const WS = wsSummary({ ws: "01WSADDRESSSYNC000000000", path: "/Users/maya/address-sync" });
const ROOT_DOC = "guide.md";
const NESTED_DOC = "specs/auth-design.md";
const CONTENT = "# Guide\n\nAlpha paragraph.\n";
const NOTE = marker({ id: "c-note", spliceByteOffset: 10, payload: { text: "the linked note" } });

function docItem(path: string) {
  return { path, byteSize: 512, modifiedAt: "2026-09-01T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/** Exact paths: a document read can no longer fall into the doc-list route. */
function makeFetch(): typeof fetch {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${ROOT_DOC}`, () =>
      docReadResponse({ content: CONTENT, markers: [NOTE], versionId: "V1" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${NESTED_DOC}`, () =>
      docReadResponse({ content: CONTENT, markers: [], versionId: "V1" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([docItem(ROOT_DOC), docItem(NESTED_DOC)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  ) as unknown as typeof fetch;
}

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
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
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(leafName));
    if (leaf == null) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

// ---------------------------------------------------------------------------
// Site (a) — a boot deep link is consumed BEFORE anything writes the URL
// ---------------------------------------------------------------------------

describe("#313 site (a) — a boot ?marker= link survives the address sync", () => {
  it("reveals the linked comment and leaves the marker link in the address", async () => {
    (Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = vi.fn();
    window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${ROOT_DOC}&marker=${NOTE.id}`);

    await renderAndSettle(storeWith(makeFetch()));

    // The reveal landed: the comments panel starts COLLAPSED, so the chip's
    // nav button existing at all is what proves the pipeline ran.
    const navBtn = await waitFor(() => {
      const btn = document.querySelector("[data-dm-chip-nav-btn='1']") as HTMLElement | null;
      if (!btn) throw new Error("linked chip's nav button not present");
      return btn;
    });
    expect(navBtn.closest("[data-dm-marker-id]")?.getAttribute("data-dm-marker-id")).toBe(NOTE.id);
    expect(document.body.textContent ?? "").toContain("the linked note");

    // AND the address is still the link that was followed — round-tripped
    // through the real parser, because the address is only durable if the
    // parser that boots the next visit reads back exactly what is there now.
    // A sync that ran one render early would have stripped `openWs`/`doc`
    // here, and `addressForDoc`'s stale-companion sweep would then have taken
    // `marker` with it on the very next mint.
    await waitFor(() => {
      expect(parseDeepLink(window.location.href)).toEqual({
        ok: true,
        value: { ws: WS.ws, docPath: ROOT_DOC, section: null, marker: NOTE.id },
      });
    });
    expect(window.location.href).toContain(`marker=${NOTE.id}`);

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// Site (d) — the mint, and the clear when the last document closes
// ---------------------------------------------------------------------------

describe("#313 site (d) — the address follows, and falls back to Home on close", () => {
  it("mints the open document's deep link, then the workspace Home address", async () => {
    await renderAndSettle(storeWith(makeFetch()));
    await pickWorkspace();

    // Issue #468: the workspace Home IS an address — `?openWs=<ws>` — so it can
    // be bookmarked, shared and reloaded in place. (Before #468 a workspace
    // alone had no address and this read "".)
    await waitFor(() => {
      expect(window.location.search).toBe(`?openWs=${WS.ws}`);
    });

    await openDocument(ROOT_DOC);
    await waitFor(() => {
      expect(parseDeepLink(window.location.href)).toEqual({
        ok: true,
        value: { ws: WS.ws, docPath: ROOT_DOC, section: null },
      });
    });

    fireEvent.click(await screen.findByTestId("header-map-trigger"));
    // Home again: `doc` comes off, `openWs` stays.
    await waitFor(() => {
      expect(window.location.search).toBe(`?openWs=${WS.ws}`);
    });
    // Never pushState: the app owns its own history, so the whole visit is one
    // entry and browser-Back is not a second, conflicting navigator.
    expect(window.location.pathname).toBe("/");
  });
});

// ---------------------------------------------------------------------------
// Site (e) — a directory link is an address for "no document open"
// ---------------------------------------------------------------------------

describe("#313 site (e) — a ?dir= boot keeps its link and mints no document", () => {
  it("leaves openWs and dir in place, opens nothing, and keeps the default title", async () => {
    window.history.pushState(null, "", `/?openWs=${WS.ws}&dir=${encodeURIComponent("specs")}`);

    await renderAndSettle(storeWith(makeFetch()));

    // The linked folder expanded — the boot did its job.
    await screen.findByText("auth-design.md");

    const params = new URLSearchParams(window.location.search);
    // BOTH: `parseDirDeepLink` needs `openWs` as much as `dir`, so a sync that
    // cleared only `doc`-and-`openWs` would leave a link that resolves to
    // nothing on reload.
    expect(params.get("openWs")).toBe(WS.ws);
    expect(params.get("dir")).toBe("specs");
    expect(params.has("doc")).toBe(false);
    expect(document.title).toBe("DraftMesh");

    // And the handover: opening a document from that tree mints the document
    // address and drops the now-unrelated `dir`.
    await openDocument(NESTED_DOC);
    await waitFor(() => {
      expect(parseDeepLink(window.location.href)).toEqual({
        ok: true,
        value: { ws: WS.ws, docPath: NESTED_DOC, section: null },
      });
    });
    expect(new URLSearchParams(window.location.search).has("dir")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Site (e), the other half — a `dir` that arrived ALONGSIDE a `doc`
// ---------------------------------------------------------------------------

describe("#313 site (e) — a boot link carrying both doc and dir still clears on close", () => {
  it("does not strand openWs/doc behind the directory guard", async () => {
    // `parseDeepLink` lets `doc` win when a link carries both, so the document
    // effect owns this boot — and the mint that follows PRESERVES `dir`,
    // because the href it rewrites already names the open document. That is
    // what makes the site (e) hold dangerous: a guard keyed on `dir` alone
    // would be permanently true from here on, so closing the document would
    // leave `?openWs=&doc=` in the address pointing at nothing open.
    window.history.pushState(
      null,
      "",
      `/?openWs=${WS.ws}&doc=${encodeURIComponent(ROOT_DOC)}&dir=${encodeURIComponent("specs")}`
    );

    await renderAndSettle(storeWith(makeFetch()));

    await waitFor(() => {
      expect(document.title).toBe("guide.md — DraftMesh");
    });
    // The companion survived the mint — the precondition this case exists for.
    expect(new URLSearchParams(window.location.search).get("dir")).toBe("specs");

    fireEvent.click(await screen.findByTestId("header-map-trigger"));
    // Issue #468: closing lands on Home, whose address is `?openWs=` alone —
    // the stranded `doc` comes off, and so does the `dir` that rode with it.
    await waitFor(() => {
      const params = new URLSearchParams(window.location.search);
      expect(params.get("openWs")).toBe(WS.ws);
      expect(params.has("doc")).toBe(false);
      expect(params.has("dir")).toBe(false);
    });
  });
});
