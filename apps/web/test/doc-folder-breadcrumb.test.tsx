// @vitest-environment jsdom
//
// Issue #312 — the doc bar's folder breadcrumb, and the reveal it drives.
//
// The gesture in one line: pressing an ancestor segment of the open document's
// path expands the Files pane down to that folder, makes its row the tree's
// roving-tabindex node, focuses and scrolls it — and leaves the document open
// and untouched. The deep-link half of #312 (`?openWs=&dir=`) shipped in
// August and is NOT re-tested here; boot-dir-deep-link.test.tsx owns it, and
// this file borrows its harness (real <App/>, routed daemon responses, folder
// rows asserted through the tree's own `[data-dm-folder-path]`).
//
// Two mechanics this file is deliberately strict about, because both are
// invisible to a "did the row appear" assertion:
//
//   - the ROVING half (test 6). A bare `el.focus()` would leave the row at
//     `tabIndex={-1}`, so the next arrow key would jump to `visibleKeys[0]`
//     and the tree's clamp effect would eat the reveal on the next render.
//   - the NONCE (test 7). The {ws, path} pair is identical on a repeat press,
//     so a value-compared request would silently drop every reveal after the
//     first.
//
// jsdom implements no `Element.prototype.scrollIntoView` and this repo has no
// global polyfill, so every test that drives a SUCCESSFUL reveal installs one
// and removes it again (a `vi.spyOn` would throw on the absent property, and
// `vi.restoreAllMocks()` would not undo a raw assignment).

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import { writeDocsCache } from "../src/workspaces/docs-cache";
import { openWorkspacePicker } from "./shell-test-utils";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const NESTED_DOC = "specs/api/retention.md";
const ROOT_DOC = "readme.md";
// A sibling chain that must stay COLLAPSED — the reveal expands the LINKED
// chain, not the whole tree.
const SIBLING_DOC = "notes/draft.md";
const DOC_CONTENT = "# Retention\n\nHow long we keep things.\n";

function doc(path: string): DocListItem {
  return { path, byteSize: 512, modifiedAt: "2026-09-01T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/**
 * Boot straight into an open document via `?openWs=&doc=`, which is the state
 * the breadcrumb lives in. Each caller passes its OWN workspace id: the docs
 * store persists a drained list to localStorage, so two tests that disagree
 * about a workspace's contents must not share an id.
 */
async function bootWithDoc(opts: {
  ws: string;
  docPath: string;
  docsPages: () => Response | Promise<Response>;
  telemetry?: { emit: Mock };
  onDocRead?: () => void;
}): Promise<void> {
  const summary = wsSummary({ ws: opts.ws, path: "/Users/maya/breadcrumb" });
  const fetchFn = mswFetch(
    http.get(`*/v1/workspaces/${opts.ws}/docs/${opts.docPath}`, () => {
      opts.onDocRead?.();
      return docReadResponse({ content: DOC_CONTENT });
    }),
    http.get(`*/v1/workspaces/${opts.ws}/docs`, () => opts.docsPages()),
    http.get("*/v1/workspaces", () => workspacesResponse([summary])),
    http.get("*/v1/info", () => infoResponse())
  );
  window.history.pushState(
    null,
    "",
    `/?openWs=${opts.ws}&doc=${encodeURIComponent(opts.docPath)}`
  );
  const store = storeWith(fetchFn);
  render(<App store={store} {...(opts.telemetry ? { telemetry: opts.telemetry } : {})} />);
  await act(async () => {
    await store.connect();
  });
  // The document is on screen before any breadcrumb exists to press.
  await waitFor(() => {
    const bar = document.querySelector("[data-dm-doc-title]");
    if (bar == null) throw new Error("no doc bar");
    expect(bar.textContent ?? "").toContain(docName(opts.docPath));
    // The file's first boot pays the cold import of the whole App; under a
    // busy shared host that alone overran waitFor's 1s default.
  }, { timeout: 5000 });
}

/**
 * Epic #406: the header's title line is the document's FIRST HEADING, not its
 * filename — `2026-09-14-ui-simplification.md` says far less than what the
 * document calls itself. Every fixture here shares one body, so the title is
 * the same word whichever path is open; the FOLDER TRAIL above it is what
 * differs, and that is what the breadcrumb cases are actually about.
 */
const DOC_TITLE = "Retention";

function docName(_path: string): string {
  return DOC_TITLE;
}

/** One page containing the whole three-document fixture. */
function fullDocsPage(): Response {
  return docsPageResponse([doc(ROOT_DOC), doc(NESTED_DOC), doc(SIBLING_DOC)], null);
}

/** The visible folder rows of the Files tree, by folder path. */
function visibleFolderPaths(): string[] {
  return Array.from(document.querySelectorAll("[data-dm-folder-path]")).map(
    (el) => el.getAttribute("data-dm-folder-path") ?? ""
  );
}

/** The doc bar's breadcrumb segment buttons, in order, by folder path. */
function crumbPaths(): string[] {
  return Array.from(document.querySelectorAll("[data-dm-breadcrumb-folder]")).map(
    (el) => el.getAttribute("data-dm-breadcrumb-folder") ?? ""
  );
}

function crumb(folderPath: string): HTMLElement {
  const el = document.querySelector(`[data-dm-breadcrumb-folder="${folderPath}"]`);
  if (el == null) throw new Error(`no breadcrumb segment for ${folderPath}`);
  return el as HTMLElement;
}

function folderRow(folderPath: string): HTMLElement {
  const el = document.querySelector(`[data-dm-folder-path="${folderPath}"]`);
  if (el == null) throw new Error(`no folder row for ${folderPath}`);
  return el as HTMLElement;
}

/**
 * Pick a workspace from the header picker. The click target is the BUTTON
 * inside the option row, not the row itself — clicking the row does nothing,
 * which silently turns a switch test into a no-op (idiom from
 * comment-deep-link.test.tsx / app-states.test.tsx).
 */
async function selectWorkspace(nameFragment: string): Promise<void> {
  const listbox = await openWorkspacePicker();
  const option = within(listbox)
    .getAllByRole("option")
    .find((o) => (o.textContent ?? "").includes(nameFragment));
  if (option === undefined) throw new Error(`no workspace option matching ${nameFragment}`);
  const btn = option.querySelector("button");
  if (btn === null) throw new Error("no button inside the workspace option");
  await act(async () => {
    fireEvent.click(btn);
  });
}

async function press(el: HTMLElement): Promise<void> {
  await act(async () => {
    el.click();
  });
}

/** jsdom ships no scrollIntoView; install one for the length of a test. */
function stubScrollIntoView(): Mock {
  const stub = vi.fn();
  Element.prototype.scrollIntoView = stub as unknown as Element["scrollIntoView"];
  return stub;
}

/**
 * A working `localStorage`, for the one test that needs the doc store's
 * stale-while-revalidate cache. This suite's jsdom exposes a `localStorage`
 * OBJECT with no methods, so docs-cache silently takes its "storage
 * unavailable" path and the warm-cache branch of open() never runs — a test of
 * that branch would pass for the wrong reason. Idiom borrowed verbatim from
 * admin-doc-picker.test.tsx.
 */
function installFakeStorage(): void {
  const map = new Map<string, string>();
  const fake: Storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    removeItem: (k: string) => void map.delete(k),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
  };
  vi.stubGlobal("localStorage", fake);
}

/** Seed that cache. `storedAt` is fixed — the cache has no age gate. */
function seedDocsCache(ws: string, paths: string[]): void {
  writeDocsCache(
    ws,
    paths.map((path) => ({ path })),
    1
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // A raw prototype assignment is NOT undone by restoreAllMocks.
  Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  window.history.pushState(null, "", "/");
});

/**
 * Boot with TWO workspaces listed, the document open in the first, and the
 * first workspace's doc list held open by `gate` — so a press can land while
 * the reveal is still PENDING.
 */
async function bootTwoWorkspaces(opts: {
  wsA: string;
  wsB: string;
  gate: Promise<void>;
}): Promise<void> {
  const a = wsSummary({ ws: opts.wsA, path: "/Users/maya/alpha" });
  const b = wsSummary({ ws: opts.wsB, path: "/Users/maya/bravo" });
  const fetchFn = mswFetch(
    http.get(`*/v1/workspaces/${opts.wsA}/docs/${NESTED_DOC}`, () =>
      docReadResponse({ content: DOC_CONTENT })
    ),
    http.get(`*/v1/workspaces/${opts.wsA}/docs`, async () => {
      await opts.gate;
      return fullDocsPage();
    }),
    http.get(`*/v1/workspaces/${opts.wsB}/docs`, () => docsPageResponse([doc("b.md")], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([a, b])),
    http.get("*/v1/info", () => infoResponse())
  );
  window.history.pushState(
    null,
    "",
    `/?openWs=${opts.wsA}&doc=${encodeURIComponent(NESTED_DOC)}`
  );
  const store = storeWith(fetchFn);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await waitFor(() => {
    const bar = document.querySelector("[data-dm-doc-title]");
    if (bar == null) throw new Error("no doc bar");
    expect(bar.textContent ?? "").toContain(DOC_TITLE);
  });
}

// ---------------------------------------------------------------------------
// 1 — what the breadcrumb renders
// ---------------------------------------------------------------------------

describe("doc bar breadcrumb: rendering", () => {
  it("renders one button per ANCESTOR folder of a nested document, filename plain", async () => {
    await bootWithDoc({
      ws: "01WSBREADCRUMBRENDER0001",
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
    });

    // specs/api/retention.md → "specs" and "specs/api". The filename is not a
    // folder and is not a button.
    expect(crumbPaths()).toEqual(["specs", "specs/api"]);
    expect(crumb("specs").textContent).toBe("specs");
    expect(crumb("specs/api").textContent).toBe("api");
    expect(crumb("specs/api").getAttribute("aria-label")).toBe("Show folder specs/api in Files");

    // The full path is still available on the line, and the filename is still
    // shown as text within it.
    const bar = document.querySelector("[data-dm-doc-title]");
    expect(bar?.textContent ?? "").toContain(DOC_TITLE);
    expect(
      Array.from(bar?.querySelectorAll("p") ?? []).some(
        (p) => p.getAttribute("title") === NESTED_DOC
      )
    ).toBe(true);

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("renders NO breadcrumb buttons for a root-level document", async () => {
    await bootWithDoc({
      ws: "01WSBREADCRUMBRENDER0002",
      docPath: ROOT_DOC,
      docsPages: fullDocsPage,
    });

    // The workspace root is always shown anyway — there is nothing to reveal.
    expect(crumbPaths()).toEqual([]);
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// 2, 3, 4, 5 — what pressing a segment does (and does not do)
// ---------------------------------------------------------------------------

describe("doc bar breadcrumb: the reveal", () => {
  it("reveals the pressed folder and its contents in the Files pane", async () => {
    stubScrollIntoView();
    await bootWithDoc({
      ws: "01WSBREADCRUMBREVEAL0001",
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
    });

    // Opening the document opened its folders. Fold them: the reveal has to
    // bring them back.
    fireEvent.click(screen.getByRole("button", { name: "Collapse all folders" }));
    expect(visibleFolderPaths()).not.toContain("specs/api");

    await press(crumb("specs/api"));

    // The folder's own row is visible, which is only possible with its
    // ancestor expanded too...
    await waitFor(() => {
      expect(visibleFolderPaths()).toEqual(expect.arrayContaining(["specs", "specs/api"]));
    });
    // ...and the folder's CONTENTS are on screen, which is the point.
    const tree = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => {
      expect(within(tree).getByText("retention.md")).toBeTruthy();
    });

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("expands the LINKED chain only — a sibling folder stays collapsed", async () => {
    stubScrollIntoView();
    await bootWithDoc({
      ws: "01WSBREADCRUMBREVEAL0002",
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
    });

    await press(crumb("specs/api"));
    await waitFor(() => {
      expect(visibleFolderPaths()).toContain("specs/api");
    });

    // "notes" is a root-level row, so it is still listed — but COLLAPSED: a
    // seed that expanded everything would put draft.md on screen.
    const tree = await screen.findByRole("tree", { name: "Files" });
    expect(visibleFolderPaths()).toContain("notes");
    expect(within(tree).queryByText("draft.md")).toBeNull();

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("does not navigate — the same document stays open, and is not re-read", async () => {
    stubScrollIntoView();
    let docReads = 0;
    await bootWithDoc({
      ws: "01WSBREADCRUMBREVEAL0003",
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
      onDocRead: () => {
        docReads += 1;
      },
    });
    const readsBefore = docReads;

    await press(crumb("specs"));
    await waitFor(() => {
      expect(visibleFolderPaths()).toContain("specs");
    });

    // Same document on screen, same prose, and no second read of it: a reveal
    // is not a navigation (so the WEB-019 force-save boundary never fires).
    const bar = document.querySelector("[data-dm-doc-title]");
    expect(bar?.textContent ?? "").toContain(DOC_TITLE);
    expect(document.body.textContent ?? "").toContain("How long we keep things.");
    expect(docReads).toBe(readsBefore);

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("expands a COLLAPSED Files pane — 'expand to the folder' needs a pane", async () => {
    stubScrollIntoView();
    await bootWithDoc({
      ws: "01WSBREADCRUMBREVEAL0004",
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
    });

    const collapse = await screen.findByRole("button", { name: "Collapse Files" });
    await press(collapse);
    await waitFor(() => {
      expect(screen.queryByRole("tree", { name: "Files" })).toBeNull();
    });

    await press(crumb("specs/api"));

    const tree = await screen.findByRole("tree", { name: "Files" });
    await waitFor(() => {
      expect(visibleFolderPaths()).toContain("specs/api");
    });
    expect(within(tree).getByText("retention.md")).toBeTruthy();

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// 6, 7 — the roving-tabindex half, and the nonce
// ---------------------------------------------------------------------------

describe("doc bar breadcrumb: focus", () => {
  it("focuses the revealed row AND makes it the roving-tabindex node", async () => {
    const scrolled = stubScrollIntoView();
    await bootWithDoc({
      ws: "01WSBREADCRUMBFOCUS00001",
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
    });

    await press(crumb("specs/api"));

    await waitFor(() => {
      expect(document.activeElement).toBe(folderRow("specs/api"));
    });
    // The roving half: tabIndex flips to 0 on the render AFTER the active key
    // commits. Without it the row is focused but still tabIndex -1, and the
    // next arrow key leaves for visibleKeys[0].
    await waitFor(() => {
      expect(folderRow("specs/api").getAttribute("tabindex")).toBe("0");
    });
    expect(scrolled).toHaveBeenCalled();

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("re-reveals on a second press of the SAME segment (the nonce)", async () => {
    stubScrollIntoView();
    await bootWithDoc({
      ws: "01WSBREADCRUMBFOCUS00002",
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
    });

    await press(crumb("specs/api"));
    await waitFor(() => {
      expect(document.activeElement).toBe(folderRow("specs/api"));
    });

    // The user goes back to the doc bar — focus leaves the tree, and the
    // {ws, path} of the next request is byte-identical to the last one.
    await act(async () => {
      crumb("specs/api").focus();
    });
    expect(document.activeElement).toBe(crumb("specs/api"));

    await press(crumb("specs/api"));
    await waitFor(() => {
      expect(document.activeElement).toBe(folderRow("specs/api"));
    });

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// 8, 9 — a pending reveal terminates: later page, and exhausted-without-it
// ---------------------------------------------------------------------------

describe("doc bar breadcrumb: pending reveals", () => {
  it("survives across pages: the folder on a LATER page still reveals", async () => {
    stubScrollIntoView();
    // Page 1 carries a non-null cursor and NONE of the target folder's docs,
    // so the row genuinely does not exist when the segment is pressed. Page 2
    // is held open until the assertion below has run.
    let releasePage2 = (): void => {};
    const page2Gate = new Promise<void>((resolve) => {
      releasePage2 = resolve;
    });
    let pageNo = 0;

    await bootWithDoc({
      ws: "01WSBREADCRUMBPAGING0001",
      docPath: NESTED_DOC,
      docsPages: async () => {
        pageNo += 1;
        if (pageNo === 1) return docsPageResponse([doc(SIBLING_DOC)], "cursor-p2");
        await page2Gate;
        return docsPageResponse([doc(NESTED_DOC)], null);
      },
    });

    await press(crumb("specs/api"));

    // Page 2 is still in flight: nothing to reveal, and nothing shouted about
    // it — folder nodes are derived, so "not here yet" must not read as
    // "not found".
    expect(visibleFolderPaths()).not.toContain("specs/api");
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => {
      releasePage2();
      await page2Gate;
    });

    // The request was still pending when the page landed, and completes on it.
    await waitFor(() => {
      expect(visibleFolderPaths()).toEqual(expect.arrayContaining(["specs", "specs/api"]));
    });
    // Focus AND the roving tabindex, not merely a visible row: the shell's
    // disclosure seed alone would render the row once page 2 landed, so these
    // two are what prove the pending REQUEST — not the seed — completed it.
    await waitFor(() => {
      expect(document.activeElement).toBe(folderRow("specs/api"));
    });
    await waitFor(() => {
      expect(folderRow("specs/api").getAttribute("tabindex")).toBe("0");
    });

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("gives up SILENTLY when the list is exhausted and the folder never appears", async () => {
    // The open document is reachable (it was deep-linked) but is not in this
    // workspace's listing at all, so no folder node is ever derived for it.
    await bootWithDoc({
      ws: "01WSBREADCRUMBPAGING0002",
      docPath: NESTED_DOC,
      docsPages: () => docsPageResponse([doc(SIBLING_DOC)], null),
    });

    await press(crumb("specs/api"));

    // Nothing revealed, nothing reported — and nothing broken. The tree still
    // shows what it does have (the sibling chain's root row), with no notice
    // of any kind: telling "empty" from "absent" would mean reporting
    // not-found on every slow load.
    await waitFor(() => {
      expect(visibleFolderPaths()).toContain("notes");
    });
    expect(visibleFolderPaths()).not.toContain("specs");
    expect(visibleFolderPaths()).not.toContain("specs/api");
    expect(screen.queryByRole("alert")).toBeNull();

    // The tree is still usable: its own rows still toggle, and the disclosure
    // reveals their documents.
    await press(folderRow("notes"));
    await waitFor(() => {
      expect(folderRow("notes").getAttribute("aria-expanded")).toBe("true");
    });
    const tree = await screen.findByRole("tree", { name: "Files" });
    expect(within(tree).getByText("draft.md")).toBeTruthy();
    // And the document is still open.
    expect(document.querySelector("[data-dm-doc-title]")?.textContent ?? "").toContain(
      DOC_TITLE
    );

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// 10 — telemetry
// ---------------------------------------------------------------------------

describe("doc bar breadcrumb: telemetry", () => {
  it("emits web.tree.expand {event:'reveal'} with the opaque ws id and nothing else", async () => {
    stubScrollIntoView();
    const emit = vi.fn();
    const ws = "01WSBREADCRUMBTELEM00001";
    await bootWithDoc({
      ws,
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
      telemetry: { emit },
    });

    await press(crumb("specs/api"));
    await waitFor(() => {
      expect(visibleFolderPaths()).toContain("specs/api");
    });

    // The beacon NAME is reused; only the discriminant is new. The workspace's
    // first ensureWorkspace also emits web.tree.expand {event:"expand"}, so
    // select by discriminant rather than counting.
    const reveals = emit.mock.calls.filter(
      ([name, tags]) =>
        name === "web.tree.expand" && (tags as { event?: string } | undefined)?.event === "reveal"
    );
    expect(reveals.length).toBe(1);

    // Opaque ws id + discriminant ONLY — never a path, never a folder name.
    const tags = reveals[0]?.[1] as Record<string, unknown>;
    expect(tags).toEqual({ ws, event: "reveal" });
    const serialized = JSON.stringify(tags);
    expect(serialized).not.toContain("specs");
    expect(serialized).not.toContain("api");
    expect(serialized).not.toContain("retention");

    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });
});

// ---------------------------------------------------------------------------
// 12-14 — regressions from the adversarial review of this change
// ---------------------------------------------------------------------------

describe("doc bar breadcrumb: review regressions", () => {
  it("does not replay a served reveal when the Files pane is re-mounted", async () => {
    // The request is SHELL state; the "already handled" marker used to be a ref
    // inside the tree. ShellBody mounts the Files pane conditionally, so a
    // collapse unmounts that tree and a re-expand builds a fresh one with an
    // empty ref — which served the still-standing request a second time and
    // yanked focus off whatever the user was on, with no gesture behind it.
    stubScrollIntoView();
    await bootWithDoc({
      ws: "01WSBREADCRUMBREMOUNT001",
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
    });

    await press(crumb("specs/api"));
    await waitFor(() => {
      expect(document.activeElement).toBe(folderRow("specs/api"));
    });

    await press(screen.getByRole("button", { name: "Collapse Files" }));

    // Park focus on something that is NOT in the tree, the way a user who
    // carried on working would.
    const parked = crumb("specs/api");
    parked.focus();
    expect(document.activeElement).toBe(parked);

    await press(screen.getByRole("button", { name: "Expand Files" }));

    // The tree comes back with the chain still expanded...
    await waitFor(() => {
      expect(visibleFolderPaths()).toContain("specs/api");
    });
    // ...and focus stays exactly where the user left it.
    expect(document.activeElement).toBe(parked);
  });

  it("waits out a stale-while-revalidate list instead of reading it as exhausted", async () => {
    // docs-store renders a previously drained list from localStorage
    // immediately with `revalidating: true` while the fresh drain is in
    // flight. Its contract says a caller needing a COMPLETE list must treat
    // that as still-loading: a folder absent from the CACHED list is not
    // absent from the workspace, and consuming the request there made the
    // first press after a reload silently do nothing.
    const WS = "01WSBREADCRUMBSWR0000001";
    installFakeStorage();
    // The cached list is STALE: it predates the nested document entirely.
    seedDocsCache(WS, [ROOT_DOC]);

    stubScrollIntoView();
    let releaseFresh = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseFresh = resolve;
    });
    await bootWithDoc({
      ws: WS,
      docPath: NESTED_DOC,
      docsPages: async () => {
        await gate;
        return fullDocsPage();
      },
    });

    // The warm cache is what the tree is showing, and the folder is not in it.
    await waitFor(() => {
      expect(screen.queryByText(ROOT_DOC)).toBeTruthy();
    });
    expect(visibleFolderPaths()).not.toContain("specs/api");

    await press(crumb("specs/api"));

    // Nothing has been revealed, and — the regression — the request has NOT
    // been written off as "exhausted, folder absent".
    expect(document.activeElement).not.toBe(document.querySelector('[data-dm-folder-path="specs/api"]'));

    // The fresh drain lands, and the reveal that was waiting completes.
    await act(async () => {
      releaseFresh();
      await gate;
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(folderRow("specs/api"));
    });
    expect(folderRow("specs/api").getAttribute("tabindex")).toBe("0");
  });

  it("offers no breadcrumb in the grant-fallback (share-link) view", async () => {
    // A share-link recipient reaches ONE document without being a member of
    // its workspace. Revealing its folder would select a workspace missing
    // from their own list and leave the shell in a hybrid state whose Map
    // trigger closes the only document they can reach. The `?dir=` boot effect
    // refuses grant fallback for directories on the same reasoning.
    const OWNER_WS = "01WSBREADCRUMBOWNER00001";
    const MINE = wsSummary({ ws: "01WSBREADCRUMBMINE000001", path: "/Users/maya/mine" });
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${OWNER_WS}/docs/${NESTED_DOC}`, () =>
        docReadResponse({ content: DOC_CONTENT })
      ),
      http.get(`*/v1/workspaces/${MINE.ws}/docs`, () => docsPageResponse([], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([MINE])),
      http.get("*/v1/info", () => infoResponse())
    );
    window.history.pushState(
      null,
      "",
      `/?openWs=${OWNER_WS}&doc=${encodeURIComponent(NESTED_DOC)}`
    );
    const store = storeWith(fetchFn);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });

    // The document itself renders standalone, as it did before this change.
    await waitFor(() => {
      const bar = document.querySelector("[data-dm-doc-title]");
      if (bar == null) throw new Error("no doc bar");
      expect(bar.textContent ?? "").toContain(DOC_TITLE);
    });

    // No reveal controls — and the path line is back to being plain text.
    // Epic #406: that plain text is the board's kicker ("specs/api /"), the
    // FOLDERS only; the document's own name is the title line under it.
    expect(crumbPaths()).toEqual([]);
    const bar = document.querySelector("[data-dm-doc-title]");
    expect(bar?.textContent ?? "").toContain("specs/api /");
    expect(bar?.textContent ?? "").toContain(DOC_TITLE);
    expect(document.documentElement.outerHTML).not.toContain(TOKEN);
  });

  it("abandons a still-pending reveal when the user switches workspace", async () => {
    // The tree's workspace-mismatch guard is a WAIT path with no report — a
    // tree showing workspace B has no business retiring a request against A.
    // Nothing else cleared it either, so an un-served request survived the
    // round trip and fired on RETURN to A, pulling focus into the tree with no
    // gesture behind it: the round-1 blocker through a different door.
    stubScrollIntoView();
    const WS_A = "01WSBREADCRUMBSWITCHA001";
    const WS_B = "01WSBREADCRUMBSWITCHB001";
    let releaseA = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    await bootTwoWorkspaces({ wsA: WS_A, wsB: WS_B, gate });

    // Press while A's doc list is still in flight: nothing can be revealed yet.
    await press(crumb("specs/api"));
    expect(visibleFolderPaths()).not.toContain("specs/api");

    // Leave for workspace B. Selecting another workspace clears the nav stack,
    // so the document closes with the reveal still un-served.
    await selectWorkspace("bravo");
    await waitFor(() => {
      expect(screen.queryByText("b.md")).toBeTruthy();
    });
    // The switch really happened: A's document is no longer open.
    expect(crumbPaths()).toEqual([]);

    // A's list lands in the background while the user is away.
    await act(async () => {
      releaseA();
      await gate;
    });

    // Park focus the way a user carrying on working would — BEFORE the return,
    // since the replay fires during it and a later .focus() would mask it.
    const parked = await screen.findByTestId("header-workspace-trigger");
    parked.focus();
    expect(document.activeElement).toBe(parked);

    await selectWorkspace("alpha");

    // A's folder rows are back (the chain stayed expanded)...
    await waitFor(() => {
      expect(visibleFolderPaths()).toContain("specs/api");
    });
    // ...and the abandoned reveal was NOT replayed: nothing took focus, and
    // the row never became the tree's roving node.
    expect(document.activeElement).not.toBe(folderRow("specs/api"));
    expect(folderRow("specs/api").getAttribute("tabindex")).toBe("-1");
  });
});

describe("doc bar breadcrumb: target size", () => {
  it("gives every crumb a 24px hit area that no clipping ancestor cuts off (#778)", async () => {
    stubScrollIntoView();
    await bootWithDoc({
      ws: "01WSBREADCRUMBRENDER0778",
      docPath: NESTED_DOC,
      docsPages: fullDocsPage,
    });
    // #778: each crumb has a 24px hit area (shared hit-slop), and every
    // clipping ancestor between it and the 48px bar gives that slop 5px of
    // room above and below without moving the line (padding + equal negative
    // margin) — `overflow: hidden` clips hit testing as well as paint.
    for (const folder of ["specs", "specs/api"]) {
      expect(crumb(folder).classList).toContain("dm-hit-target");
    }
    let el: HTMLElement | null = crumb("specs").parentElement;
    const clippers: HTMLElement[] = [];
    while (el !== null && !el.hasAttribute("data-dm-doc-bar")) {
      if (el.classList.contains("truncate") || el.classList.contains("overflow-hidden")) clippers.push(el);
      el = el.parentElement;
    }
    expect(clippers.length).toBe(3);
    for (const c of clippers) {
      expect(c.classList).toContain("py-[5px]");
      expect(c.classList).toContain("-my-[5px]");
    }
  });
});
