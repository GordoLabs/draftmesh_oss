// @vitest-environment jsdom
//
// P1-1/P1-6/P1-7 (rendered Suggest/Edit views + code view): DocMode is now
// "view" | "suggest" | "code". "view" and "suggest" are both rendered
// (read-only) surfaces — there is no per-block click-to-edit, no `e`
// shortcut, no Escape-to-exit, no dblclick accelerator, no edit-from-
// selection any more (all of that shipped with the retired ENH-3
// read/comment-vs-edit hybrid and is deleted along with it). "code" is the
// new whole-document raw-markdown editing surface — the ONLY place the CM6
// buffer is ever actually editable.
//
//   P1-1: a segmented Viewing/Suggesting control plus a separate `</>`
//         code-view toggle, reconfigured in place via a Compartment (no
//         EditorSurface remount — same `key={seed.mountId}` mechanism as
//         before).
//   P1-7: mode is remembered per doc per session (doc-mode-memory.ts),
//         including "code" now.
//   Selection popup (2026-07-04, replaces the ENH-3c double-click
//         accelerator): shows in a rendered mode (Viewing or Suggesting)
//         over a non-collapsed native DOM selection. Its Edit button is gone
//         (retired with the ENH-3 hybrid); P1-2 adds a Suggest button
//         alongside Comment.
//   `canModify` (renamed from ENH-3f's `canEnterEdit`): code view goes
//         read-only and the selection popup hides entirely while a
//         read-only overlay (version preview / stale "View latest") stands
//         in, even though the mode control itself stays switchable.
//
// Each test uses its OWN workspace id: doc-mode-memory.ts is a module-level
// Map that persists for the lifetime of this test file's process (see its
// own doc comment) — a shared ws/path across tests would let one test's
// `rememberMode` write leak into a later test's "default state" assertion.

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  docSaveResponse,
  historyPageResponse,
  versionContentResponse,
  marker,
  markerAddResponse,
  wsSummary,
} from "./helpers";
import { http, type RequestHandler } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView, fireSelectionGesture } from "./cm-test-utils";
import { getDocString, getPmEditor } from "./pm-test-utils";
import { openInspectorTab, openWorkspacePicker } from "./shell-test-utils";
import { DocumentView } from "../src/ui/document-view";
import { rememberMode } from "../src/ui/doc-mode-memory";
import type { DocumentCommandRegistration } from "../src/ui/document-commands";
import { dispatchShellShortcut } from "../src/ui/shell-shortcuts";
import type { HeaderLevel, HeaderMeasurement } from "../src/ui/pane-fit";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";

// jsdom has no layout engine, so ProseMirror's view construction (mounted by
// STORY-007's Editing mode) reaches for DOM APIs jsdom doesn't implement.
// Polyfill the minimum needed to mount (same polyfills as
// marker-chip-pm-node.test.tsx / pm-editor-scaffold.test.tsx).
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

// ---------------------------------------------------------------------------
// Per-test workspace factory (see file header re: doc-mode-memory isolation)
// ---------------------------------------------------------------------------

function makeWs(tag: string) {
  return wsSummary({
    ws: `01WSMODE${tag.padEnd(18, "0").slice(0, 18).toUpperCase()}`,
    path: `/Users/mode/${tag}`,
  });
}

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-07-03T10:00:00.000Z" };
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

// ---------------------------------------------------------------------------
// Render / navigation helpers (mirrors document-view-sticky-bar.test.tsx /
// document-view-inline-comments.test.tsx conventions)
// ---------------------------------------------------------------------------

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
      (item) =>
        item.hasAttribute("aria-selected") &&
        (item.textContent ?? "").includes(leafName)
    );
    if (!leaf) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/** Open a single-doc workspace and wait for the prose root to mount. */
async function openSingleDoc(
  tag: string,
  content: string,
  docPath = "doc.md"
): Promise<ReturnType<typeof wsSummary>> {
  const ws = makeWs(tag);
  const routes: RequestHandler[] = [
    http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () =>
      docReadResponse({ content, markers: [], versionId: "V0" })
    ),
    ...baseRoutes(ws, [docPath]),
  ];
  await renderAndSettle(storeWith(mswFetch(...routes)));
  await pickWorkspace(ws);
  await openDocument(docPath);
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
  return ws;
}

/** Reads the current mode off the always-present mode-control attribute. */
function currentModeIndicator(): string | null {
  return document.querySelector("[data-dm-mode-indicator]")?.getAttribute("data-dm-mode-indicator") ?? null;
}

function modeButton(name: "Read" | "Suggest" | "Edit" | "Source"): HTMLElement {
  return screen.getByRole("button", { name });
}

/**
 * Epic #406: Code stopped being a mode segment on a markdown document. It is
 * the overflow menu's "View markdown source" row (an owner decision, settled by
 * the prototype boards); the pressed "Source" segment appears only once the
 * reader is in it, so Read is always there to leave by.
 */
function clickViewSource(): void {
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "View markdown source" }));
}

/** The pressed "Source" segment — only meaningful once already in code mode. */
function codeToggleButton(): HTMLElement {
  return screen.getByRole("button", { name: "Source" });
}

/** Absolute PM position of the start of the first text run containing
 *  `needle` — mirrors document-view-edit-mode.test.tsx's helper of the same
 *  name, duplicated here (file-local, not exported from there). */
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
  if (found === -1) throw new Error(`findPmPos: "${needle}" not found in doc`);
  return found;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // Mirrors document-view-autosave-status.test.tsx: any test in this file
  // that switches to fake timers (the dirty-content/autosave-survival cluster
  // below) must not leak them into a later test.
  vi.useRealTimers();
  document.querySelectorAll("[data-dm-render-root]").forEach((el) => el.remove());
});

/**
 * Like `openSingleDoc`, but with a real PUT route wired for `docPath` and a
 * `fetch` wrapper that captures the JSON body of the LAST PUT issued — used
 * by the dirty-content-survives-mode-exit test below to assert the debounced
 * autosave eventually carries the edited bytes (mirrors
 * document-view-save.test.tsx's capturedBody pattern).
 */
async function openSingleDocCapturingPut(
  tag: string,
  content: string,
  docPath = "doc.md"
): Promise<{ ws: ReturnType<typeof wsSummary>; getPutBody: () => unknown }> {
  const ws = makeWs(tag);
  let putBody: unknown = null;
  const baseFetch = mswFetch(
    http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () =>
      docReadResponse({ content, markers: [], versionId: "V0" })
    ),
    http.put(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => docSaveResponse("V1")),
    ...baseRoutes(ws, [docPath])
  );
  const spyFetch: typeof fetch = async (input, init) => {
    const method = (
      (input instanceof Request ? input.method : (init as RequestInit | undefined)?.method) ?? "GET"
    ).toUpperCase();
    if (method === "PUT") {
      const body =
        input instanceof Request ? await input.clone().text() : (init as RequestInit | undefined)?.body;
      try {
        putBody = JSON.parse(typeof body === "string" ? body : "{}");
      } catch {
        putBody = body;
      }
    }
    return baseFetch(input, init);
  };
  await renderAndSettle(storeWith(spyFetch));
  await pickWorkspace(ws);
  await openDocument(docPath);
  await waitFor(() => {
    expect(document.querySelector(".ProseMirror")).not.toBeNull();
  });
  return { ws, getPutBody: () => putBody };
}

// ---------------------------------------------------------------------------
// 1. Default state: Viewing
// ---------------------------------------------------------------------------

describe("P1-1: default mode is Viewing", () => {
  it("doc opens in view mode — Viewing pressed, the PM view read-only, no CM view", async () => {
    await openSingleDoc("default1", "# Doc\n\nHello world.\n");

    expect(currentModeIndicator()).toBe("view");
    expect(modeButton("Read").getAttribute("aria-pressed")).toBe("true");
    expect(modeButton("Suggest").getAttribute("aria-pressed")).toBe("false");
    // Epic #406: no Source segment while the reader is not in the source view
    // — the verb lives in the overflow, and the segment exists only to get
    // back out of a mode you are already in.
    expect(screen.queryByRole("button", { name: "Source" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("menuitem", { name: "View markdown source" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));

    // #1461 U5.5: Read is the ProseMirror view; CodeMirror mounts only in Code.
    await waitFor(() => {
      expect(getPmEditor().isEditable).toBe(false);
    });
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2. Mode control: Viewing -> Suggesting -> Code -> back, no remount
// ---------------------------------------------------------------------------

describe("P1-1: mode control reconfigures in place — no remount between the PM modes", () => {
  // #1461 U5.3/U5.5 (spec D6): crossing the Code boundary is the one
  // deliberate remount — Code mounts a fresh CodeMirror view on the saved
  // bytes, and leaving it unmounts that view and mounts ProseMirror on them.
  // Between the PM modes the one ProseMirror view reconfigures in place.
  it("switching Viewing -> Suggesting -> Code -> back: one PM view across PM modes, CM only in Code", async () => {
    await openSingleDoc("switch1", "# Doc\n\nHello world.\n");

    const pmBefore = await waitFor(() => getPmEditor());
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();

    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    // Between the PM modes the PM view is untouched, and no CM is mounted.
    expect(getPmEditor()).toBe(pmBefore);
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();

    clickViewSource();
    await waitFor(() => expect(currentModeIndicator()).toBe("code"));
    await waitFor(() => {
      expect(getCmView(document).state.readOnly).toBe(false);
    });
    // D6: Code is a fresh view on the saved bytes; PM is gone.
    expect(document.querySelector('[data-testid="pm-host"]')).toBeNull();
    expect(getCmView(document).state.doc.toString()).toBe("# Doc\n\nHello world.\n");

    // Leaving Code is a direct toggle-group click, same as any other mode.
    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    await waitFor(() => expect(getPmEditor().isEditable).toBe(true));
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 2b. STORY-007: Editing mode option in the mode control
// ---------------------------------------------------------------------------

describe("STORY-007: Editing mode control", () => {
  it("the mode control offers an Editing option; clicking it sets data-dm-mode-indicator=\"edit\"", async () => {
    await openSingleDoc("editctrl1", "# Doc\n\nHello world.\n");

    const editingBtn = modeButton("Edit");
    expect(editingBtn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(editingBtn);
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));
    expect(modeButton("Edit").getAttribute("aria-pressed")).toBe("true");
    expect(modeButton("Read").getAttribute("aria-pressed")).toBe("false");
  });
});

// ---------------------------------------------------------------------------
// 3. Session memory: mode (including code) is remembered per doc
// ---------------------------------------------------------------------------

describe("P1-7: mode remembered per doc per session", () => {
  it("code mode on doc A survives switching to view-mode doc B and back", async () => {
    const ws = makeWs("mem1");
    const DOC_A = "a.md";
    const DOC_B = "b.md";
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/${DOC_A}`, () =>
        docReadResponse({ content: "# Doc A\n\nHello A.\n", markers: [], versionId: "V0" })
      ),
      http.get(`*/v1/workspaces/${ws.ws}/docs/${DOC_B}`, () =>
        docReadResponse({ content: "# Doc B\n\nHello B.\n", markers: [], versionId: "V0" })
      ),
      ...baseRoutes(ws, [DOC_A, DOC_B]),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument(DOC_A);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    clickViewSource();
    await waitFor(() => expect(currentModeIndicator()).toBe("code"));

    await openDocument(DOC_B);
    await waitFor(() => {
      const proseRoot = document.querySelector(".ProseMirror");
      expect(proseRoot).not.toBeNull();
      expect(proseRoot!.textContent).toContain("Doc B");
    });
    // Doc B has never been touched this session — lands in Viewing.
    expect(currentModeIndicator()).toBe("view");

    await openDocument(DOC_A);
    // Doc A was left in Code mode this session — restored on reopen. Code
    // view has no live-preview block widgets at all (raw markdown surface),
    // so `[data-dm-render-root]` never appears there — assert against the
    // CM6 buffer's raw text instead.
    await waitFor(() => expect(currentModeIndicator()).toBe("code"));
    await waitFor(() => {
      expect(getCmView(document).state.doc.toString()).toContain("Doc A");
    });
  });

  it("STORY-007: edit mode on doc A survives switching to view-mode doc B and back", async () => {
    const ws = makeWs("mem2");
    const DOC_A = "a.md";
    const DOC_B = "b.md";
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/${DOC_A}`, () =>
        docReadResponse({ content: "# Doc A\n\nHello A.\n", markers: [], versionId: "V0" })
      ),
      http.get(`*/v1/workspaces/${ws.ws}/docs/${DOC_B}`, () =>
        docReadResponse({ content: "# Doc B\n\nHello B.\n", markers: [], versionId: "V0" })
      ),
      ...baseRoutes(ws, [DOC_A, DOC_B]),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument(DOC_A);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));

    await openDocument(DOC_B);
    await waitFor(() => {
      const proseRoot = document.querySelector(".ProseMirror");
      expect(proseRoot).not.toBeNull();
      expect(proseRoot!.textContent).toContain("Doc B");
    });
    // Doc B has never been touched this session — lands in Viewing.
    expect(currentModeIndicator()).toBe("view");

    await openDocument(DOC_A);
    // Doc A was left in Editing mode this session — restored on reopen. The
    // live PM editor mounts (its own `.ProseMirror` contenteditable root),
    // not the CM6 rendered surface, so assert against that instead of
    // `[data-dm-render-root]`.
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent ?? "").toContain("Doc A");
    });
  });

  it("Phase 2b: suggest mode on doc A survives switching to view-mode doc B and back", async () => {
    const ws = makeWs("mem3");
    const DOC_A = "a.md";
    const DOC_B = "b.md";
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/${DOC_A}`, () =>
        docReadResponse({ content: "# Doc A\n\nHello A.\n", markers: [], versionId: "V0" })
      ),
      http.get(`*/v1/workspaces/${ws.ws}/docs/${DOC_B}`, () =>
        docReadResponse({ content: "# Doc B\n\nHello B.\n", markers: [], versionId: "V0" })
      ),
      ...baseRoutes(ws, [DOC_A, DOC_B]),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument(DOC_A);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));

    await openDocument(DOC_B);
    await waitFor(() => {
      const proseRoot = document.querySelector(".ProseMirror");
      expect(proseRoot).not.toBeNull();
      expect(proseRoot!.textContent).toContain("Doc B");
    });
    // Doc B has never been touched this session — lands in Viewing.
    expect(currentModeIndicator()).toBe("view");

    await openDocument(DOC_A);
    // Doc A was left in Suggesting mode this session — restored on reopen.
    // Suggesting also mounts the live PM editor (Phase 2b), so assert
    // against `.ProseMirror` the same way the Editing-mode-memory test above
    // does, not `[data-dm-render-root]`.
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent ?? "").toContain("Doc A");
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Selection popup: rendered modes only, Comment + Suggest, never in code
// ---------------------------------------------------------------------------

/**
 * Build a REAL DOM Range over `quote` inside a rendered block widget in the
 * mounted prose container, mock `window.getSelection` to report it, and fire
 * `selectionchange` so DocumentView's selection-popup effect picks it up.
 * Unlike `mockSelectionWithQuote` (a detached stand-in used elsewhere), this
 * range lives inside `[data-doc-prose-area]` — the containment check the
 * ReadSelectionMenu gate performs — and inside the widget's own
 * `[data-dm-render-root]`/`data-sourcepos` markup, so `domSelectionToAnchor`
 * resolves genuine source offsets from it.
 */
async function selectWidgetQuote(quote: string): Promise<void> {
  const container = document.querySelector("[data-doc-prose-area]");
  expect(container).not.toBeNull();
  const walker = document.createTreeWalker(container!, NodeFilter.SHOW_TEXT);
  let textNode: Text | null = null;
  let idx = -1;
  while (walker.nextNode()) {
    const t = walker.currentNode as Text;
    const i = (t.textContent ?? "").indexOf(quote);
    // #1460 U4: Read renders through the PM surface (its own text nodes).
    if (i !== -1 && t.parentElement?.closest(".ProseMirror") != null) {
      textNode = t;
      idx = i;
      break;
    }
  }
  expect(textNode).not.toBeNull();
  const range = document.createRange();
  range.setStart(textNode!, idx);
  range.setEnd(textNode!, idx + quote.length);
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
 * #406 Phase 2: "Suggest edit" is a Suggesting-mode verb, and on that surface
 * the anchor comes from `currentPmAnchorResult` — i.e. from the PM EDITOR's
 * own `state.selection`, not from the hidden CM6 widgets and not from the
 * mocked `window.getSelection`. So a suggest-flow case has to do both: set a
 * real PM text selection over the quote (what the anchor is derived from) and
 * mock the DOM selection inside `.ProseMirror` (what the popup's
 * visibility/position gate reads).
 */
async function selectPmQuote(quote: string): Promise<void> {
  const pmRoot = await waitFor(() => {
    const el = document.querySelector(".ProseMirror");
    if (el == null) throw new Error("no .ProseMirror mounted");
    if (!(el.textContent ?? "").includes(quote)) throw new Error(`quote not yet rendered in PM: ${quote}`);
    return el as HTMLElement;
  });
  const editor = getPmEditor(document);
  let pmFrom = -1;
  editor.state.doc.descendants((node, pos) => {
    if (pmFrom !== -1) return false;
    if (node.isText && (node.text ?? "").includes(quote)) {
      pmFrom = pos + (node.text as string).indexOf(quote);
      return false;
    }
    return true;
  });
  expect(pmFrom).toBeGreaterThan(-1);
  act(() => {
    editor.commands.setTextSelection({ from: pmFrom, to: pmFrom + quote.length });
  });

  const walker = document.createTreeWalker(pmRoot, NodeFilter.SHOW_TEXT);
  let textNode: Text | null = null;
  let idx = -1;
  while (walker.nextNode()) {
    const t = walker.currentNode as Text;
    const i = (t.textContent ?? "").indexOf(quote);
    if (i !== -1) {
      textNode = t;
      idx = i;
      break;
    }
  }
  expect(textNode).not.toBeNull();
  const range = document.createRange();
  range.setStart(textNode!, idx);
  range.setEnd(textNode!, idx + quote.length);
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

/** Collapse the mocked selection and re-fire selectionchange. */
async function collapseSelection(): Promise<void> {
  vi.spyOn(window, "getSelection").mockReturnValue({
    isCollapsed: true,
    rangeCount: 0,
    toString: () => "",
    getRangeAt: () => {
      throw new Error("no range");
    },
  } as unknown as Selection);
  await act(async () => {
    fireSelectionGesture();
  });
}

describe("selection popup: Comment + Suggest, rendered modes only", () => {
  // #406 Phase 2 ("Selection menu" target state): the verbs are gated by
  // mode. Viewing offers Comment and Ask only — suggesting an edit is a
  // Suggest-mode act, so the verb is ABSENT here rather than present-and-
  // dimmed. The positive case lives in "the menu also shows in suggest mode".
  it("selecting rendered text in view mode shows Comment and Ask, and no Suggest edit or Edit button", async () => {
    const quote = "paragraph text";
    const content = "# Heading\n\nFirst paragraph text here.\n\nSecond paragraph text here.\n";
    await openSingleDoc("readsel1", content);

    // No selection yet — no menu.
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();

    await selectWidgetQuote(quote);
    const menu = document.querySelector("[data-dm-read-selection-menu]");
    expect(menu).not.toBeNull();
    expect(within(menu as HTMLElement).getByRole("button", { name: "Comment on this selection" })).toBeTruthy();
    expect(
      within(menu as HTMLElement).getByRole("button", { name: "Ask a question about this selection" }),
    ).toBeTruthy();
    expect(within(menu as HTMLElement).queryByRole("button", { name: "Suggest edit" })).toBeNull();
    expect(within(menu as HTMLElement).queryByRole("button", { name: "Edit selection" })).toBeNull();

    // Still view mode — selecting/commenting/suggesting never requires leaving it.
    expect(currentModeIndicator()).toBe("view");

    // Groundwork task: the menu lives OUTSIDE the CM6 stack (a sibling of
    // it, not a descendant), so it serves the PM surface. #1461 U5.5: in Read
    // that stack is not mounted at all.
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();
    expect(document.querySelector('[data-testid="pm-host"]')!.contains(menu)).toBe(false);
  });

  it("the menu also shows in suggest mode", async () => {
    const quote = "paragraph text";
    const content = "# Heading\n\nFirst paragraph text here.\n";
    await openSingleDoc("readsel-suggest", content);

    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));

    // Issue #500: Suggesting's visible surface is PM; the CM6 stack behind it
    // is hidden AND bare (no block widgets), so the selection is made where a
    // reader can actually make one.
    await selectPmQuote(quote);
    const menu = document.querySelector("[data-dm-read-selection-menu]");
    expect(menu).not.toBeNull();
    expect(within(menu as HTMLElement).getByRole("button", { name: "Suggest edit" })).toBeTruthy();
  });

  /** Select `text` inside the Suggest surface's table island, the way a drag would. */
  async function selectIslandText(text: string, nth = 0): Promise<HTMLElement> {
    const island = await waitFor(() => {
      const el = document.querySelector(".ProseMirror .pm-island[data-kind='Table']");
      if (el === null || !(el.textContent ?? "").includes(text)) throw new Error("no table island yet");
      return el as HTMLElement;
    });
    const walker = document.createTreeWalker(island, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) {
      if ((walker.currentNode.textContent ?? "").includes(text)) nodes.push(walker.currentNode as Text);
    }
    const textNode = nodes[nth];
    expect(textNode).toBeDefined();
    const at = textNode!.textContent!.indexOf(text);
    const range = document.createRange();
    range.setStart(textNode!, at);
    range.setEnd(textNode!, at + text.length);
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => text,
      getRangeAt: () => range,
    } as unknown as Selection);
    await act(async () => {
      fireSelectionGesture();
    });
    return island;
  }

  /**
   * #1172 Unit 5: select `text` inside a cell of the Suggest surface's
   * editable table node, the way a drag would — the PM selection (what the
   * anchor path reads) and the native one (what the menu's gesture reads).
   * `nth` counts occurrences among the table's cells, in document order.
   */
  async function selectTableCellText(text: string, nth = 0): Promise<HTMLElement> {
    const table = await waitFor(() => {
      const el = document.querySelector(".ProseMirror table[data-dm-table]");
      if (el === null || !(el.textContent ?? "").includes(text)) throw new Error("no editable table yet");
      return el as HTMLElement;
    });
    const editor = getPmEditor(document);
    const hits: number[] = [];
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === "table") {
        node.descendants((child, childPos) => {
          if (child.isText) {
            let at = (child.text ?? "").indexOf(text);
            while (at !== -1) {
              hits.push(pos + 1 + childPos + at);
              at = (child.text ?? "").indexOf(text, at + 1);
            }
          }
          return true;
        });
        return false;
      }
      return true;
    });
    const pmFrom = hits[nth];
    expect(pmFrom).toBeDefined();
    act(() => {
      editor.commands.setTextSelection({ from: pmFrom!, to: pmFrom! + text.length });
    });
    const walker = document.createTreeWalker(table, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) {
      if ((walker.currentNode.textContent ?? "").includes(text)) nodes.push(walker.currentNode as Text);
    }
    const textNode = nodes[nth];
    expect(textNode).toBeDefined();
    const at = textNode!.textContent!.indexOf(text);
    const range = document.createRange();
    range.setStart(textNode!, at);
    range.setEnd(textNode!, at + text.length);
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      toString: () => text,
      getRangeAt: () => range,
    } as unknown as Selection);
    await act(async () => {
      fireSelectionGesture();
    });
    return table;
  }

  /** Open `content` with a capturing marker POST (it never resolves: the body is what's asserted). */
  async function openCapturingMarkerPost(tag: string, content: string): Promise<{ body: () => unknown }> {
    const ws = makeWs(tag);
    const docPath = "doc.md";
    let captured: unknown = null;
    const baseFetch = mswFetch(
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () =>
        docReadResponse({ content, markers: [], versionId: "V0" })
      ),
      ...baseRoutes(ws, [docPath])
    );
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        captured = JSON.parse(init?.body as string);
        return new Promise<Response>(() => {});
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;
    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    return { body: () => captured };
  }

  it("#1172 Unit 2 (on a table node since Unit 5): Suggest edit on one table cell proposes new text for that cell, and Comment keeps the cell", async () => {
    const content = "# Heading\n\nIntro line.\n\n| Part | Source |\n| --- | --- |\n| PN-1234-AB | Acme Supply |\n";
    const post = await openCapturingMarkerPost("island-suggest", content);
    // #1172 Unit 5: an admitted table is an editable node on the Suggest
    // surface too, never an island with a code-view button.
    await selectTableCellText("Acme Supply");
    expect(document.querySelector(".ProseMirror .pm-island[data-kind='Table']")).toBeNull();

    const menu = document.querySelector("[data-dm-read-selection-menu]") as HTMLElement | null;
    expect(menu).not.toBeNull();
    const comment = within(menu!).getByRole("button", { name: "Comment on this selection" });
    expect(comment.getAttribute("aria-disabled")).toBeNull();
    const suggest = within(menu!).getByRole("button", { name: "Suggest edit" });
    expect(suggest.getAttribute("aria-disabled")).toBeNull();

    await act(async () => {
      fireEvent.click(suggest);
    });
    const composer = await screen.findByRole("form", { name: "Add suggestion" });
    const field = within(composer).getByRole("textbox", { name: "Suggested text for this cell" }) as HTMLTextAreaElement;
    expect(field.value).toBe("Acme Supply");

    // A cell holds one line: a line break is refused before anything is sent.
    await act(async () => {
      fireEvent.change(field, { target: { value: "Acme\nSupply" } });
    });
    expect(within(composer).getByRole("alert").textContent).toBe("A table cell holds one line.");
    expect(within(composer).getByRole("button", { name: "Suggest replacement" }).hasAttribute("disabled")).toBe(true);

    // A typed pipe can't split the cell: it is written `\|`.
    await act(async () => {
      fireEvent.change(field, { target: { value: "Acme | Beta" } });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Suggest replacement" }));
    });
    const quoteAt = content.indexOf("Acme Supply");
    await waitFor(() =>
      expect(post.body()).toMatchObject({
        type: "suggestion",
        anchor: { quote: "Acme Supply", spliceByteOffset: quoteAt },
        payload: { op: "replace", replacement: "Acme \\| Beta" },
      })
    );
  });

  it("#1172 Unit 2 (on a table node since Unit 5): a cell value that repeats in the table widens to its row, and the payload rewrites only that cell", async () => {
    const content =
      "# Req\n\n| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R2 | Yes |\n";
    const post = await openCapturingMarkerPost("island-widen", content);
    await selectTableCellText("Yes", 0);
    const menu = document.querySelector("[data-dm-read-selection-menu]") as HTMLElement;
    await act(async () => {
      fireEvent.click(within(menu).getByRole("button", { name: "Suggest edit" }));
    });
    const composer = await screen.findByRole("form", { name: "Add suggestion" });
    const field = within(composer).getByRole("textbox", { name: "Suggested text for this cell" }) as HTMLTextAreaElement;
    // The cell's text, never the row's pipes.
    expect(field.value).toBe("Yes");
    await act(async () => {
      fireEvent.change(field, { target: { value: "No" } });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Suggest replacement" }));
    });
    const row = "| R1 | Yes |";
    await waitFor(() =>
      expect(post.body()).toMatchObject({
        type: "suggestion",
        anchor: { quote: row, spliceByteOffset: content.indexOf(row) },
        payload: { op: "replace", replacement: "| R1 | No |" },
      })
    );
  });

  it("#1172 Unit 2 (on a table node since Unit 5): a row that repeats keeps Suggest dimmed with the reason, and Comment falls back to the table", async () => {
    const content = "# Req\n\n| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R1 | Yes |\n";
    await openCapturingMarkerPost("island-ambiguous", content);
    await selectTableCellText("Yes", 1);
    const menu = document.querySelector("[data-dm-read-selection-menu]") as HTMLElement;
    const suggest = within(menu).getByRole("button", { name: "Suggest edit" });
    expect(suggest.getAttribute("aria-disabled")).toBe("true");
    expect(menu.querySelector("[data-dm-selection-caption]")?.textContent).toBe(
      "This row appears more than once in the table, so a change here could land on the other copy. Comment on it instead."
    );
    await act(async () => {
      fireEvent.click(within(menu).getByRole("button", { name: "Comment on this selection" }));
    });
    const composer = await screen.findByRole("form", { name: "Add comment" });
    // The whole-table fallback, whose quote starts at the header row; the
    // composer shows it through anchorDisplayText as cells (#1294).
    expect(composer.textContent ?? "").toContain("ID · Done / R1 · Yes / R1 · Yes");
    expect(composer.textContent ?? "").not.toContain("| ID | Done |");
  });

  it("#1172 Unit 2: a ragged table keeps Suggest dimmed with the ineligible-table reason", async () => {
    const content = "# Req\n\n| ID | Done |\n| --- | --- |\n| R1 | Yes | extra |\n";
    await openCapturingMarkerPost("island-ragged", content);
    await selectIslandText("R1");
    const menu = document.querySelector("[data-dm-read-selection-menu]") as HTMLElement;
    expect(within(menu).getByRole("button", { name: "Suggest edit" }).getAttribute("aria-disabled")).toBe("true");
    expect(menu.querySelector("[data-dm-selection-caption]")?.textContent).toBe(
      "This table uses formatting DraftMesh can't rewrite exactly, so it can't be redlined here. Comment on it, or edit it in code view."
    );
  });

  it("menu hides when the selection collapses, and never shows in code mode", async () => {
    const quote = "paragraph text";
    const content = "# Heading\n\nFirst paragraph text here.\n";
    await openSingleDoc("readsel2", content);

    await selectWidgetQuote(quote);
    expect(document.querySelector("[data-dm-read-selection-menu]")).not.toBeNull();

    await collapseSelection();
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();

    // Code mode: the same gesture must NOT summon the selection popup (the
    // code-view SelectionBubble owns selections there instead). Code view
    // has no `.dm-block-widget` markup at all (raw CM6 text), so this drives
    // the CM6 selection directly rather than reusing `selectWidgetQuote`
    // (which requires a widget ancestor).
    clickViewSource();
    await waitFor(() => {
      expect(getCmView(document).state.readOnly).toBe(false);
    });
    const view = getCmView(document);
    const from = view.state.doc.toString().indexOf(quote);
    expect(from).toBeGreaterThan(-1);
    act(() => {
      view.dispatch({ selection: { anchor: from, head: from + quote.length } });
    });
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();
  });

  it("dblclick on a rendered block no longer enters code mode (accelerator removed)", async () => {
    const content = "# Heading\n\nFirst paragraph text here.\n";
    await openSingleDoc("readsel4", content);

    // #1460 U4: Read's blocks are the PM surface's own top-level nodes.
    const widgets = Array.from(document.querySelectorAll(".ProseMirror > *"));
    const target = widgets.find((w) => (w.textContent ?? "").includes("First paragraph")) as HTMLElement;
    expect(target).toBeTruthy();

    fireEvent.dblClick(target, { bubbles: true });

    expect(currentModeIndicator()).toBe("view");
    expect(getPmEditor().isEditable).toBe(false);
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5. SelectionBubble visibility through DocumentView (code view only)
// ---------------------------------------------------------------------------

describe("SelectionBubble visibility: code view only", () => {
  it("bubble appears only in code mode with a non-empty CM selection", async () => {
    const content = "# Doc\n\nSelect this text please.\n";
    await openSingleDoc("bubble1", content);

    const from = content.indexOf("this text");
    const to = from + "this text".length;

    // View mode: no CM view is mounted at all (#1461 U5.5), so there is no
    // CM selection to summon the bubble.
    expect(document.querySelector('[data-testid="cm-host"]')).toBeNull();
    expect(document.querySelector("[data-dm-bubble-toolbar]")).toBeNull();

    // Code mode, non-empty selection: bubble present.
    clickViewSource();
    await waitFor(() => {
      expect(getCmView(document).state.readOnly).toBe(false);
    });
    const view = getCmView(document);
    act(() => {
      view.dispatch({ selection: { anchor: from, head: to } });
    });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-bubble-toolbar]")).not.toBeNull();
    });

    // Code mode, empty selection: bubble absent.
    act(() => {
      view.dispatch({ selection: { anchor: from, head: from } });
    });
    await waitFor(() => {
      expect(document.querySelector("[data-dm-bubble-toolbar]")).toBeNull();
    });
  });
});

// ---------------------------------------------------------------------------
// 6. Comment flow parity in view mode (regression pin)
// ---------------------------------------------------------------------------

describe("comment flow parity: selection -> Comment on selection -> composer works in view mode", () => {
  it("the happy-path add-comment flow works without entering code mode", async () => {
    const quote = "ship by Q3";
    const content = `# Doc\n\n${quote}\n`;
    const blockStart = content.indexOf(quote);

    const ws = makeWs("comment1");
    const docPath = "doc.md";
    const createdMarker = marker({
      id: "c-mode-9",
      status: "open",
      anchor: quote,
      spliceByteOffset: blockStart,
      payload: { text: "note in view mode" },
    });

    let docGetCount = 0;
    const routes: RequestHandler[] = [
      http.post(`*/v1/workspaces/${ws.ws}/docs/${docPath}/markers`, () => markerAddResponse(createdMarker, "V1")),
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content, markers: [], versionId: "V0" });
        }
        return docReadResponse({ content, markers: [createdMarker], versionId: "V1" });
      }),
      ...baseRoutes(ws, [docPath]),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // Still in view mode — no mode control was ever clicked.
    expect(currentModeIndicator()).toBe("view");

    await selectWidgetQuote(quote);
    const menu = document.querySelector("[data-dm-read-selection-menu]");
    expect(menu).not.toBeNull();

    const commentBtn = within(menu as HTMLElement).getByRole("button", { name: "Comment on this selection" });
    await act(async () => {
      fireEvent.click(commentBtn);
    });
    const composer = await screen.findByRole("form", { name: "Add comment" });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Comment text" }), {
        target: { value: "note in view mode" },
      });
    });
    await act(async () => {
      fireEvent.click(within(composer).getByRole("button", { name: "Comment" }));
    });

    await waitFor(() => {
      expect(screen.queryByRole("form", { name: "Add comment" })).toBeNull();
    });
    // Still view mode throughout — the comment flow never required code view.
    expect(currentModeIndicator()).toBe("view");
  });
});

// ---------------------------------------------------------------------------
// 6b. P1-2: Suggest flow via the ReadSelectionMenu
// ---------------------------------------------------------------------------

describe("P1-2 suggest flow: selection -> Suggest edit -> composer -> POST", () => {
  it("select -> Suggest edit -> edit text -> submit posts a type:suggestion op, locks the editor while posting, and closes on success", async () => {
    const quote = "ship by Q3";
    const content = `# Doc\n\n${quote}\n`;
    const blockStart = content.indexOf(quote);

    const ws = makeWs("suggest1");
    const docPath = "doc.md";
    // Existing marker authored by Maya — seeds her into useParticipants'
    // doc-derived list so the note's "@Maya" resolves to a structured ref
    // (mirrors deriveParticipants: author -> participant) rather than
    // falling back to a name-only ref.
    const existingMarker = marker({ id: "c-existing", author: "Maya", status: "open", replies: [] });
    const createdMarker = marker({
      id: "s-mode-1",
      type: "suggestion",
      status: "open",
      anchor: quote,
      spliceByteOffset: blockStart,
      payload: { op: "replace", replacement: "ship by Q4", text: "let's slip a quarter cc @Maya" },
      mentions: [{ name: "Maya" }],
    });

    let capturedPostBody: unknown = null;
    let resolvePost!: (r: Response) => void;
    const postPromise = new Promise<Response>((res) => {
      resolvePost = res;
    });

    let docGetCount = 0;
    const baseFetch = mswFetch(
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content, markers: [existingMarker], versionId: "V0" });
        }
        return docReadResponse({ content, markers: [existingMarker, createdMarker], versionId: "V1" });
      }),
      ...baseRoutes(ws, [docPath])
    );

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        try {
          capturedPostBody = JSON.parse(init?.body as string);
        } catch {
          /* */
        }
        return postPromise;
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // #406 Phase 2: "Suggest edit" is a Suggest-mode verb — the selection menu
    // offers it only there. The flow this case pins is unchanged otherwise.
    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));

    await selectPmQuote(quote);
    const menu = document.querySelector("[data-dm-read-selection-menu]");
    expect(menu).not.toBeNull();

    await act(async () => {
      fireEvent.click(within(menu as HTMLElement).getByRole("button", { name: "Suggest edit" }));
    });

    const composer = await screen.findByRole("form", { name: "Add suggestion" });
    const suggestedTextArea = within(composer).getByRole("textbox", { name: "Suggested text" });
    expect((suggestedTextArea as HTMLTextAreaElement).value).toBe(quote);

    await act(async () => {
      fireEvent.change(suggestedTextArea, { target: { value: "ship by Q4" } });
    });
    await act(async () => {
      fireEvent.change(within(composer).getByRole("textbox", { name: "Note (optional)" }), {
        target: { value: "let's slip a quarter cc @Maya" },
      });
    });

    // Button label reflects the inferred op.
    const submitBtn = within(composer).getByRole("button", { name: "Suggest replacement" });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    // While the op is in-flight, the composer's submit button is disabled/"Saving…"
    // (markerAdopt.editingLocked gates `submitting` — the same mechanism the
    // comment flow uses, no suggestion-specific carve-out).
    await waitFor(() => {
      const savingBtn = within(composer).getByRole("button", { name: "Saving…" });
      expect(savingBtn.hasAttribute("disabled")).toBe(true);
    });

    // POST body carries the suggestion contract, including the note's
    // structured @mention (extractMentionRefs -> op.mentions -> body.mentions,
    // the same pipeline the comment `add` flow uses).
    expect(capturedPostBody).toMatchObject({
      baseVersionId: "V0",
      type: "suggestion",
      anchor: { quote, spliceByteOffset: blockStart },
      payload: { op: "replace", replacement: "ship by Q4", text: "let's slip a quarter cc @Maya" },
      mentions: [{ name: "Maya" }],
    });

    // Resolve the in-flight POST — the op succeeds, canonical content is
    // adopted, and the composer closes.
    await act(async () => {
      resolvePost(markerAddResponse(createdMarker, "V1"));
    });

    await waitFor(() => {
      expect(screen.queryByRole("form", { name: "Add suggestion" })).toBeNull();
    });
    // The invariant is that the composer never disturbs the mode it was
    // summoned from — which since Phase 2 is Suggesting, not Viewing.
    expect(currentModeIndicator()).toBe("suggest");
  });

  it("clearing the suggested text switches the submit button to 'Suggest deletion', and an unchanged quote disables submit", async () => {
    const quote = "ship by Q3";
    const content = `# Doc\n\n${quote}\n`;
    await openSingleDoc("suggest2", content);

    // #406 Phase 2: the Suggest edit verb lives in Suggesting mode only.
    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));

    await selectPmQuote(quote);
    const menu = document.querySelector("[data-dm-read-selection-menu]");
    await act(async () => {
      fireEvent.click(within(menu as HTMLElement).getByRole("button", { name: "Suggest edit" }));
    });

    const composer = await screen.findByRole("form", { name: "Add suggestion" });
    const suggestedTextArea = within(composer).getByRole("textbox", { name: "Suggested text" });

    // Unchanged quote: submit disabled (inferSuggestionOp returns null).
    const unchangedBtn = within(composer).getByRole("button", { name: "Suggest replacement" });
    expect(unchangedBtn.hasAttribute("disabled")).toBe(true);

    // Clearing the text switches the label to "Suggest deletion" and enables submit.
    await act(async () => {
      fireEvent.change(suggestedTextArea, { target: { value: "" } });
    });
    const deleteBtn = within(composer).getByRole("button", { name: "Suggest deletion" });
    expect(deleteBtn.hasAttribute("disabled")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 7. Dirty content survives leaving code mode
// ---------------------------------------------------------------------------

describe("P1-1: dirty content survives leaving code mode", () => {
  // #1461 U5.3 (spec D6): leaving Code saves first, then Read mounts on the
  // saved bytes — the edit is in the PUT and on the Read surface.
  it("a real edit made in code mode is saved on leaving Code, and Read mounts on the saved bytes", async () => {
    const content = "# Doc\n\nHello world.\n";
    const edited = "# Doc\n\nHello world. Extra typed text.\n";
    const { getPutBody } = await openSingleDocCapturingPut("dirtycode", content);

    clickViewSource();
    await waitFor(() => {
      expect(getCmView(document).state.readOnly).toBe(false);
    });

    // Fake timers ONLY around the debounce-dependent steps (per the
    // jsdom + fake-timer convention documented in
    // document-view-autosave-status.test.tsx) — everything above this point
    // (mount, workspace pick, doc open, entering code view) already resolved
    // under real timers.
    vi.useFakeTimers();

    // A real content edit (SPIKE-ER-01: imperative dispatch stands in for
    // typing under jsdom).
    const view = getCmView(document);
    act(() => {
      view.dispatch({
        changes: { from: content.indexOf("Hello world.") + "Hello world.".length, insert: " Extra typed text." },
        userEvent: "input.type",
      });
    });
    expect(view.state.doc.toString()).toBe(edited);

    // NOTE: no `waitFor` from here on — @testing-library's `waitFor` polls on
    // real timers, which hang forever once `vi.useFakeTimers()` is active (see
    // document-view-autosave-status.test.tsx's identical caveat). `fireEvent`
    // already flushes the synchronous React update inside `act`, so the mode
    // flip is visible immediately after it returns.
    // D6: the switch saves first (the debounce is not waited for), and
    // only then flips the mode.
    fireEvent.click(modeButton("Read"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getPutBody()).toMatchObject({ content: edited });
    expect(currentModeIndicator()).toBe("view");

    // Read is a fresh projection of those saved bytes.
    vi.useRealTimers();
    await waitFor(() => expect(document.querySelector(".ProseMirror")?.textContent).toContain("Extra typed text."));
    expect(getDocString()).toBe(edited);
  });
});

// ---------------------------------------------------------------------------
// 8. canModify: code view goes read-only and the popup hides during a
//    version preview, but the mode control itself stays switchable
// ---------------------------------------------------------------------------

describe("canModify: read-only overlay gates code-view editability and the selection popup", () => {
  it("the mode control stays switchable, but code view is forced read-only and the selection popup is hidden, while previewing a historical version", async () => {
    const ws = makeWs("overlay1");
    const docPath = "doc.md";
    const content = "# Doc\n\nFirst paragraph text here.\n\nSecond paragraph text here.\n";
    const historicalContent = "# Doc\n\nOlder historical content.\n";
    const V_CUR = "Vcur-opaque";
    const V_OLD = "Vold-opaque";

    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}/history`, () =>
        historyPageResponse(
          [
            { versionId: V_CUR, when: "Today 3:00 PM", whatChanged: "Edited doc.md" },
            { versionId: V_OLD, when: "Yesterday 10:00 AM", whatChanged: "Added doc.md" },
          ],
          null
        )
      ),
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, ({ request }) => {
        if (new URL(request.url).searchParams.get("versionId") === V_OLD) {
          return versionContentResponse(historicalContent);
        }
        return docReadResponse({ content, markers: [], versionId: V_CUR });
      }),
      ...baseRoutes(ws, [docPath]),
    ];

    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // Drive a version preview through the History panel — the same route
    // prior art (document-view-history.test.tsx) uses to set previewContent.
    await act(async () => {
      await openInspectorTab("History");
    });
    const historyList = await screen.findByRole("list", { name: "Version history" });
    const versionButtons = within(historyList)
      .getAllByRole("button")
      .filter((b) => b.getAttribute("aria-label") !== null);
    // The SECOND row (the older, non-"Current" version) is the one that
    // actually triggers a preview fetch — selecting "Current" is a no-op.
    await act(async () => {
      fireEvent.click(versionButtons[1]!);
    });
    await waitFor(() => {
      expect(screen.getByText(/Older historical content/)).toBeTruthy();
    });

    // The selection popup stays suppressed even in a rendered mode, because
    // canModify is false while the preview overlay stands in. The live CM6
    // buffer stays mounted (merely hidden via the `hidden` attribute) under
    // the preview overlay — see document-view.tsx's module doc comment — so
    // its block widgets are still present to select over here. Checked in
    // Viewing: in a PM mode that stack is bare (issue #500).
    await selectWidgetQuote("First paragraph");
    expect(document.querySelector("[data-dm-read-selection-menu]")).toBeNull();

    // The mode control is still present and switchable during the preview.
    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));

    // STORY-007: unlike Viewing/Suggesting (read-only regardless of
    // canModify), Editing mounts a LIVE editor over the buffer — it must stay
    // disabled while a read-only overlay (this version preview) stands in,
    // since there is no live buffer for PM to project.
    const editingBtn = modeButton("Edit");
    expect(editingBtn.hasAttribute("disabled")).toBe(true);
    expect(editingBtn.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(editingBtn);
    expect(currentModeIndicator()).toBe("suggest");

    // Toggling to code view is still possible, but it's forced read-only.
    clickViewSource();
    await waitFor(() => expect(currentModeIndicator()).toBe("code"));
    expect(getCmView(document).state.readOnly).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 9. Phase 2b: Suggesting's surface flips from CM6 (rendered) to PmEditor
//    (suggest-capture). Deeper integration coverage (the full flush/adopt
//    pipeline) is a later task — this extends the mode matrix only.
// ---------------------------------------------------------------------------

describe("Phase 2b: Suggesting mounts the live PM surface", () => {
  it("Suggesting mounts a PM surface and no CM6 stack, with no formatting toolbar; Viewing/Editing/Code are otherwise unaffected", async () => {
    await openSingleDoc("pmflip1", "# Doc\n\nHello world.\n");

    // View mode (#1460 U4): the PM surface too, read-only — no formatting
    // toolbar; #1461 U5.5: no CM6 host at all.
    const pmRoot = document.querySelector(".ProseMirror");
    expect(pmRoot).not.toBeNull();
    expect(pmRoot!.getAttribute("contenteditable")).toBe("false");
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();
    const cmHost = (): Element | null => document.querySelector('[data-testid="cm-host"]');
    expect(cmHost()).toBeNull();

    // Suggesting: the SAME PM surface turns editable (no remount), still no
    // CM6 stack, still no formatting toolbar (out of scope for
    // Phase 2b).
    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.getAttribute("contenteditable")).toBe("true");
    });
    expect(document.querySelector(".ProseMirror")).toBe(pmRoot);
    expect(cmHost()).toBeNull();
    expect(screen.queryByRole("toolbar", { name: "Formatting" })).toBeNull();

    // Editing: the same PM surface (#1460 U4: one mounted editor, no
    // `key={mode}` remount), still no CM6 stack, but NOW the formatting
    // toolbar renders — the one difference between the two editing modes.
    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(cmHost()).toBeNull();
    expect(screen.getByRole("toolbar", { name: "Formatting" })).toBeTruthy();

    // Code view: CM6 only — no PM surface, the CM6 host mounted and visible.
    clickViewSource();
    await waitFor(() => expect(currentModeIndicator()).toBe("code"));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).toBeNull();
    });
    expect(cmHost()).not.toBeNull();
    expect(cmHost()!.closest("[hidden]")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 10. Phase 2b: typing in suggest mode marks pending, not editing
// ---------------------------------------------------------------------------

describe("Phase 2b: typing in suggest mode captures a pending suggestion instead of editing", () => {
  it("inserted text carries dm-suggest-pending styling and the document's bytes stay unchanged", async () => {
    const content = "# Doc\n\nHello world.\n";
    await openSingleDoc("pmsuggest-type", content);

    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    // Programmatic dispatch stands in for typing under jsdom (SPIKE-ER-01
    // convention) — the capture pipeline's suggestInsStampPlugin runs in
    // appendTransaction on ANY doc-changing transaction, so a plain
    // `insertContentAt` is captured exactly like a real keystroke would be.
    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "Hello");
    act(() => {
      editor.commands.insertContentAt(pos, "TYPED ");
    });

    await waitFor(() => {
      const ins = document.querySelector(".ProseMirror ins.dm-suggest-pending");
      expect(ins).not.toBeNull();
      expect(ins!.textContent ?? "").toContain("TYPED");
    });

    // The document's bytes are untouched: suggest capture is a proposal, not
    // an edit (#1461 U5.5: `serialize()` in Suggest is the committed source).
    expect(getDocString()).toBe(content);
  });
});

// ---------------------------------------------------------------------------
// 11. Phase 2b: leaving suggest mode with a pending region flushes a POST
// ---------------------------------------------------------------------------

describe("Phase 2b: leaving suggest mode with a pending region triggers a flush POST", () => {
  it("switching away from Suggesting POSTs the pending region as a suggestion op", async () => {
    const content = "# Doc\n\nHello world.\n";
    const ws = makeWs("pmsuggest-flush");
    const docPath = "doc.md";
    const createdMarker = marker({ id: "s-flush-1", type: "suggestion", status: "open" });

    let capturedPostBody: unknown = null;
    let docGetCount = 0;
    const baseFetch = mswFetch(
      http.post(`*/v1/workspaces/${ws.ws}/docs/${docPath}/markers`, () => markerAddResponse(createdMarker, "V1")),
      http.get(`*/v1/workspaces/${ws.ws}/docs/${docPath}`, () => {
        docGetCount++;
        if (docGetCount === 1) {
          return docReadResponse({ content, markers: [], versionId: "V0" });
        }
        return docReadResponse({ content, markers: [createdMarker], versionId: "V1" });
      }),
      ...baseRoutes(ws, [docPath])
    );

    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (method === "POST" && url.pathname.endsWith("/markers")) {
        try {
          capturedPostBody = JSON.parse(init?.body as string);
        } catch {
          /* */
        }
      }
      return (baseFetch as unknown as (i: RequestInfo | URL, o?: RequestInit) => Promise<Response>)(input, init);
    }) as unknown as typeof fetch;

    await renderAndSettle(storeWith(fetchFn));
    await pickWorkspace(ws);
    await openDocument(docPath);
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });

    const editor = getPmEditor(document);
    const pos = findPmPos(editor.state.doc, "Hello");
    act(() => {
      editor.commands.insertContentAt(pos, "TYPED ");
    });
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror ins.dm-suggest-pending")).not.toBeNull();
    });

    // Leave suggest mode — switchMode's leaving-a-PM-mode branch synchronously
    // flushes the pending region before this click handler returns; the POST
    // itself completes asynchronously afterward.
    fireEvent.click(modeButton("Read"));
    await waitFor(() => expect(currentModeIndicator()).toBe("view"));

    await waitFor(() => {
      expect(capturedPostBody).not.toBeNull();
    });
    expect(capturedPostBody).toMatchObject({ type: "suggestion" });
  });
});

// ---------------------------------------------------------------------------
// Issue #500: no CM6 stack is built behind PM (#1461 U5.5: none is mounted)
// ---------------------------------------------------------------------------

describe("issue #500: no CM6 stack behind a PM mode", () => {
  // #1460 U4: Read is a PM mode too. #1461 U5.5: CodeMirror is not mounted in
  // any markdown mode but Code — nothing is built behind the PM surface — and
  // the document is what the PM editor stands for.
  it("mounts no CM6 view in Read or Editing, and the PM surface holds the typed bytes", async () => {
    await openSingleDoc("pmhidden500", "# Doc\n\nHello world.\n");
    const cmHost = (): Element | null => document.querySelector('[data-testid="cm-host"]');
    expect(cmHost()).toBeNull();

    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")).not.toBeNull();
    });
    expect(cmHost()).toBeNull();

    const editor = getPmEditor(document);
    act(() => {
      editor.commands.insertContentAt(findPmPos(editor.state.doc, "Hello"), "TYPED ");
    });
    expect(cmHost()).toBeNull();

    fireEvent.click(modeButton("Read"));
    await waitFor(() => expect(currentModeIndicator()).toBe("view"));
    expect(cmHost()).toBeNull();
    expect(getDocString()).toContain("TYPED Hello world.");
    // The same editor reads the edit back (no remount, no re-projection).
    expect(document.querySelector(".ProseMirror")?.textContent).toContain("TYPED Hello world.");
  });
});

// ---------------------------------------------------------------------------
// #759: ⌘1-3 keep switching mode when the header has folded the segments away
// ---------------------------------------------------------------------------
//
// The shortcuts and the palette run the registered `mode-*` commands, which
// call `switchMode` — never a segment button. So they must work at L2 (the
// one-button menu) and at L4 (the switcher folded into `⋯`) exactly as at L0.
// Rendered against <DocumentView> directly, because the fold is driven through
// its `measureHeaderFit` test seam, which the shell never passes; the keys go
// through the shell's own dispatch (`dispatchShellShortcut`) over the
// registration the header publishes.

describe("#759: ⌘1-3 at a folded header", () => {
  // need(L) = 28 + 24 + min(120, title) + mode(L) + right(L): L0 672, L2 562,
  // L4 432 (no chip, so no L3).
  function widthsAt(clientWidth: number) {
    return (level: HeaderLevel): HeaderMeasurement => ({
      clientWidth,
      titleScrollWidth: 300,
      backWidth: 0,
      modeWidth: { 0: 200, 2: 90, 3: 90, 4: 40 }[level],
      rightWidth: 300,
    });
  }

  async function mountFolded(ws: string, clientWidth: number): Promise<() => DocumentCommandRegistration> {
    const path = "notes/keys.md";
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${ws}/docs/${path}`, () =>
        docReadResponse({ content: "# Keys\n\nHello world.\n", markers: [], versionId: "V1" })
      ),
      http.get("*/v1/info", () => infoResponse())
    );
    const connStore = storeWith(fetchFn);
    await connStore.connect();
    const connState = connStore.getState();
    if (connState.status !== "connected") throw new Error("test setup: connection did not settle");
    const { request } = connState;
    let registration: DocumentCommandRegistration | null = null;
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
        measureHeaderFit={widthsAt(clientWidth)}
        onRegisterCommands={(reg) => {
          registration = reg;
        }}
      />
    );
    await act(async () => {
      void docReadStore.open(ws, path);
    });
    await waitFor(() => expect(registration).not.toBeNull());
    return () => {
      if (registration === null) throw new Error("no registration");
      return registration;
    };
  }

  async function press(key: "1" | "2" | "3", reg: () => DocumentCommandRegistration): Promise<void> {
    await act(async () => {
      const ran = dispatchShellShortcut(
        { key, metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        { registration: reg(), handlers: {}, blocked: false },
        true
      );
      expect(ran).toBe(true);
    });
  }

  function headerLevel(): string | null {
    return document.querySelector("[data-dm-doc-bar]")?.getAttribute("data-dm-header-level") ?? null;
  }

  it("switches mode at L2, and the menu button follows", async () => {
    const reg = await mountFolded("01WSMODEKEYSL2000000000AAA", 600);
    expect(headerLevel()).toBe("2");
    const trigger = () => document.querySelector("[data-dm-mode-menu-trigger]");

    await press("2", reg);
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    expect(trigger()?.getAttribute("aria-label")).toBe("Document mode: Suggest");

    await press("3", reg);
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));
    expect(trigger()?.getAttribute("aria-label")).toBe("Document mode: Edit");

    await press("1", reg);
    await waitFor(() => expect(currentModeIndicator()).toBe("view"));
    expect(trigger()?.getAttribute("aria-label")).toBe("Document mode: Read");
    expect(headerLevel()).toBe("2");
  });

  it("switches mode at L4, and the header's current-mode word follows", async () => {
    const reg = await mountFolded("01WSMODEKEYSL4000000000AAA", 450);
    expect(headerLevel()).toBe("4");
    const word = () => document.querySelector("[data-dm-mode-current]")?.textContent;
    expect(word()).toBe("Read");

    await press("2", reg);
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    expect(word()).toBe("Suggest");

    await press("3", reg);
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));
    expect(word()).toBe("Edit");

    await press("1", reg);
    await waitFor(() => expect(currentModeIndicator()).toBe("view"));
    expect(word()).toBe("Read");
    expect(headerLevel()).toBe("4");
  });
});

// ---------------------------------------------------------------------------
// #741 D12: a warning before editing a signed document.
// ---------------------------------------------------------------------------

describe("the warning before editing a signed document (#741 D12)", () => {
  const HASH = "sha256:signed";
  const GUEST = `gl_${"01HX9Z8Y7W6V5T4S3R2Q1P0N0M"}_sess1234`;
  const grace = marker({
    id: "a-grace",
    type: "approval",
    author: "Grace Okafor",
    principalId: "p-grace",
    timestamp: "2026-10-25T10:00:00.000Z",
    payload: { decision: "approved", contentHash: HASH },
  });

  async function openWith(tag: string, markers: ReturnType<typeof marker>[]): Promise<ReturnType<typeof wsSummary>> {
    const ws = makeWs(tag);
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/doc.md`, () =>
        docReadResponse({ content: "# Doc\n\nHello world.\n", markers, versionId: "V0", contentHash: HASH })
      ),
      ...baseRoutes(ws, ["doc.md"]),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument("doc.md");
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    return ws;
  }

  function confirmBox(): HTMLElement | null {
    return document.querySelector("[data-dm-signed-edit-confirm]");
  }

  it("Edit on a document with a current approval opens the confirm and not Edit", async () => {
    await openWith("sgn1", [grace]);
    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(confirmBox()).not.toBeNull());
    expect(currentModeIndicator()).toBe("view");
    expect(confirmBox()!.textContent).toContain("This document is signed off.");
    expect(confirmBox()!.textContent).toContain("Grace Okafor approved the current text.");
    expect(within(confirmBox()!).getByRole("button", { name: "Suggest instead" })).toBeTruthy();
    fireEvent.click(within(confirmBox()!).getByRole("button", { name: "Cancel" }));
    expect(confirmBox()).toBeNull();
    expect(currentModeIndicator()).toBe("view");
  });

  it("Edit anyway arms Edit for the session; the next Edit asks nothing", async () => {
    await openWith("sgn2", [grace]);
    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(confirmBox()).not.toBeNull());
    fireEvent.click(within(confirmBox()!).getByRole("button", { name: "Edit anyway" }));
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));
    fireEvent.click(modeButton("Read"));
    await waitFor(() => expect(currentModeIndicator()).toBe("view"));
    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));
    expect(confirmBox()).toBeNull();
  });

  it("Suggest instead goes to Suggest", async () => {
    await openWith("sgn3", [grace]);
    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(confirmBox()).not.toBeNull());
    fireEvent.click(within(confirmBox()!).getByRole("button", { name: "Suggest instead" }));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
  });

  it("Source from the overflow is asked too", async () => {
    await openWith("sgn4", [grace]);
    clickViewSource();
    await waitFor(() => expect(confirmBox()).not.toBeNull());
    expect(currentModeIndicator()).toBe("view");
  });

  it("open guest comments alone trigger it", async () => {
    const guestComment = marker({ id: "c-g", type: "comment", author: "Elena Ruiz", principalId: GUEST, payload: { text: "3 months" } });
    await openWith("sgn5", [guestComment]);
    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(confirmBox()).not.toBeNull());
    expect(confirmBox()!.textContent).toContain("Elena Ruiz (guest) has 1 open comment here.");
  });

  it("a member's open comment alone does not", async () => {
    const memberComment = marker({ id: "c-m", type: "comment", author: "Dana", principalId: "p-dana", payload: { text: "ok" } });
    await openWith("sgn6", [memberComment]);
    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(currentModeIndicator()).toBe("edit"));
    expect(confirmBox()).toBeNull();
  });

  it("from Suggest, Edit asks too; Escape cancels and keeps Suggest", async () => {
    await openWith("sgn8", [grace]);
    fireEvent.click(modeButton("Suggest"));
    await waitFor(() => expect(currentModeIndicator()).toBe("suggest"));
    fireEvent.click(modeButton("Edit"));
    await waitFor(() => expect(confirmBox()).not.toBeNull());
    fireEvent.keyDown(confirmBox()!, { key: "Escape" });
    expect(confirmBox()).toBeNull();
    expect(currentModeIndicator()).toBe("suggest");
  });

  it("a suggestion's Accept on the signed document carries the out-of-date line", async () => {
    const suggestion = marker({
      id: "s-1",
      type: "suggestion",
      author: "Caliper",
      principalId: "p-caliper",
      anchor: "Hello world",
      payload: { op: "replace", replacement: "Hello there" },
    });
    await openWith("sgn9", [grace, suggestion]);
    const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
    if (toggle.getAttribute("aria-expanded") !== "true") {
      await act(async () => {
        fireEvent.click(toggle);
      });
    }
    const accept = await waitFor(() => {
      const btn = screen.getAllByRole("button", { name: "Accept suggestion" })[0];
      if (btn === undefined) throw new Error("no Accept");
      return btn;
    });
    fireEvent.click(accept);
    await waitFor(() =>
      expect(screen.getByText("Accepting will put 1 approval out of date.")).toBeTruthy()
    );
  });

  it("a remembered Edit on a signed document opens in Read", async () => {
    const ws = makeWs("sgn7");
    rememberMode(ws.ws, "doc.md", "edit");
    const routes: RequestHandler[] = [
      http.get(`*/v1/workspaces/${ws.ws}/docs/doc.md`, () =>
        docReadResponse({ content: "# Doc\n\nHello world.\n", markers: [grace], versionId: "V0", contentHash: HASH })
      ),
      ...baseRoutes(ws, ["doc.md"]),
    ];
    await renderAndSettle(storeWith(mswFetch(...routes)));
    await pickWorkspace(ws);
    await openDocument("doc.md");
    await waitFor(() => expect(document.querySelector(".ProseMirror")).not.toBeNull());
    expect(currentModeIndicator()).toBe("view");
  });
});
