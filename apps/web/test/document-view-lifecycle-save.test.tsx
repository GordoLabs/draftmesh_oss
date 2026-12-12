// @vitest-environment jsdom
//
// WEB-019 (part A): lifecycle-edge auto-save — blur, in-prose navigation, and
// window-close (beforeunload). Component integration tests over the real
// <App/>, mirroring the harness established by document-view-save.test.tsx
// and document-view-autosave.test.tsx (renderAndSettle → pickWorkspace →
// openDocument → interact → assert).
//
// Stage A (editor rebuild, Task 3.1): the rich/code "surface switch" boundary
// retired along with the surface split (there is only one CM6 buffer now —
// AC2 below is dropped entirely, per the plan's explicit "surface-switch
// retires" note). "Typing" is simulated per SPIKE-ER-01 by dispatching
// changes directly against the live `EditorView` (exposed via the
// `[data-testid="cm-host"]` element's `__cmView` back-reference — see
// test/cm-test-utils.ts) rather than mutating contentEditable DOM. Blur is
// fired on CM6's own `.cm-content` element — the editor's `onBlur` extension
// (editor-state.ts's `EditorView.domEventHandlers`) is a real native listener
// on that exact node (mirrors CM6, not a React synthetic `onBlur`).
//
// AC3 (in-prose navigation) still drives <DocumentView> directly rather than
// the full <App/> for the same reason as before the rebuild: driving it
// through the full shell hits a real timing race between the target doc's
// GET and the leaving doc's PUT that is unrelated to this boundary's own
// contract (see the AC3 describe block below for the full rationale, carried
// over unchanged from the pre-rebuild version of this file).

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
import type { Annotation } from "@draftmesh/contracts";
import { App } from "../src/App";
import { DocumentView } from "../src/ui/document-view";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  docSaveResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView, tryGetCmView } from "./cm-test-utils";
import { ensureCodeView, forgetCodeView, getPmEditor, pmTypeText, tryGetPmHandle } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";

// ---------------------------------------------------------------------------
// Fixed workspace + documents used across all tests
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSLIFECYCLE000000000AA", path: "/Users/maya/lifecycle-docs" });
const DOC_PATH = "plan.md";
const OTHER_PATH = "other.md";
const ORIGINAL_PARA = "Some initial content.";
const EDITED_PARA = "Some initial content, edited.";
// The doc includes a real internal .md link so live-preview's block widget
// renders a clickable <a> (see editor/live-preview.ts's LINK-NAV click
// delegation) — a plain left-click on this anchor drives the real
// handleLinkClick path in document-view.tsx, no simulation needed for the
// click itself.
const DOC_CONTENT = [
  "# Plan",
  "",
  ORIGINAL_PARA,
  "",
  "See [Other](other.md) for more.",
  "",
].join("\n");
const DOC_VERSION_V0 = "V0";
const EDITED_CONTENT = "# Plan\n\nEdited content.";

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-12T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

function recordingTelemetry(): {
  telemetry: Telemetry;
  events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }>;
} {
  const events: Array<{ event: WebTelemetryEvent; tags?: TelemetryTags }> = [];
  return {
    events,
    telemetry: {
      emit(event, tags) {
        events.push({ event, tags: tags as TelemetryTags | undefined });
      },
    },
  };
}

/** Method-aware routes (GET + PUT share the same doc URL) for a single doc. */
function makeMethodRoutes(
  docPath: string,
  getHandler: () => Response | Promise<Response>,
  putHandler: () => Response | Promise<Response>
): ReturnType<typeof mswFetch> {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${docPath}`, getHandler),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${docPath}`, putHandler),
    // The sign-off chip's history read: the old prefix match answered it with
    // the document's GET handler, so it still does.
    http.get(`*/v1/workspaces/${WS.ws}/docs/${docPath}/history`, getHandler),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(docPath)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
}

// ---------------------------------------------------------------------------
// Render / drive helpers (mirrors document-view-save.test.tsx / document-view-autosave.test.tsx)
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore, telemetry?: Telemetry): Promise<void> {
  render(<App store={store} telemetry={telemetry} />);
  await act(async () => {
    await store.connect();
  });
}

async function pickWorkspace(): Promise<void> {
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop() ?? WS.path;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox).getAllByRole("option").find(
      (o) => (o.textContent ?? "").includes(lastSegment)
    );
    if (option === undefined) throw new Error(`no workspace option for ${lastSegment}`);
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
    if (leaf === undefined) throw new Error(`no leaf treeitem for ${path}`);
    fireEvent.click(leaf);
  });
}

/** Wait for the document's editor to mount — ProseMirror in Read, Suggest
 *  and Edit, CodeMirror in Code (#1461 U5.5: only one is ever mounted). The
 *  host element paints before its editor is attached, so wait for the editor
 *  itself: under load the gap outlasted the next `getCmView()` (#1047). */
async function waitForEditor(): Promise<void> {
  await waitFor(() => {
    if (tryGetPmHandle() === null && tryGetCmView() === null) throw new Error("editor not mounted yet");
  }, { timeout: 5000 });
}

/** Replace the whole CM6 buffer (mirrors the old whole-textarea-replace helper). */
async function typeIntoEditor(value: string): Promise<void> {
  ensureCodeView(); // #1461 U5.2: the CM6 buffer is live only in Code
  const view = getCmView();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  });
}

/** Replace one paragraph's text within the live CM6 buffer, leaving the rest
 *  of the document (e.g. the doc-link paragraph) untouched — the CM6
 *  equivalent of the old "mutate one contentEditable block" simulation. */
async function editParagraph(originalText: string, newText: string): Promise<void> {
  ensureCodeView(); // #1461 U5.2: the CM6 buffer is live only in Code
  const view = getCmView();
  const src = view.state.doc.toString();
  const idx = src.indexOf(originalText);
  if (idx === -1) throw new Error(`text not found in CM buffer: "${originalText}"`);
  await act(async () => {
    view.dispatch({ changes: { from: idx, to: idx + originalText.length, insert: newText } });
  });
}

/** Fire a native blur on CM6's own contentDOM (`.cm-content`) — the editor's
 *  `onBlur` extension is a real DOM listener attached directly there (see
 *  editor-state.ts), so this is what actually triggers it under jsdom. */
function blurEditor(): void {
  const cmContent = document.querySelector(".cm-content");
  if (cmContent === null) throw new Error("blurEditor: .cm-content not found — is the editor mounted?");
  fireEvent.blur(cmContent);
}

/** Advance the fake clock and let pending microtasks (fetch promises) settle. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Let pending microtasks settle under REAL timers (no fake-timer scope active). */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

function expectNoTokenAndNoGitInDom(): void {
  const html = document.documentElement.outerHTML;
  expect(html).not.toContain(TOKEN);
  expect(document.body.textContent ?? "").not.toMatch(
    /\bcommit\b|\bbranch\b|\bmerge\b|\boid\b|\bsha\b/i
  );
}

/** Capture PUT request bodies via a wrapping fetch spy (mirrors document-view-save.test.tsx). */
function capturingFetch(inner: typeof fetch): {
  fetchFn: typeof fetch;
  puts: Array<{ content?: string; baseVersionId?: string }>;
} {
  const puts: Array<{ content?: string; baseVersionId?: string }> = [];
  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const req = input instanceof Request ? input : null;
    const method = ((req?.method ?? (init as RequestInit | undefined)?.method) ?? "GET").toUpperCase();
    if (method === "PUT") {
      const bodyText = req
        ? await req.clone().text()
        : String((init as RequestInit | undefined)?.body ?? "");
      try {
        puts.push(JSON.parse(bodyText) as { content?: string; baseVersionId?: string });
      } catch {
        puts.push({});
      }
    }
    return inner(input, init);
  });
  return { fetchFn, puts };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  forgetCodeView(WS.ws, [DOC_PATH, OTHER_PATH]);
});

// ---------------------------------------------------------------------------
// AC 1: Blur flushes + saves
// ---------------------------------------------------------------------------

describe("WEB-019: blur force-saves the CM6 buffer", () => {
  it("blur without waiting for the debounce fires exactly one PUT, cancels the pending debounce, and settles Saved", async () => {
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse("V1")
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const { telemetry, events } = recordingTelemetry();
    const store = storeWith(fetchFn);

    await renderAndSettle(store, telemetry);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    // Edit — onDocChange has already scheduled the WEB-018 debounce/max-wait timers.
    await editParagraph(ORIGINAL_PARA, EDITED_PARA);

    // Blur WITHOUT advancing the debounce — the lifecycle boundary must force-save
    // synchronously on its own, not rely on the debounce firing.
    await act(async () => {
      blurEditor();
    });
    await advance(0);

    expect(puts.length).toBe(1);
    expect(puts[0]).toMatchObject({ content: expect.stringContaining(EDITED_PARA) as unknown as string, baseVersionId: DOC_VERSION_V0 });

    // The pending WEB-018 debounce/max-wait timers were cancelled by
    // saveCurrent's clearAutoSaveTimers() — advancing well past the 10s
    // max-wait cap must NOT produce a second PUT.
    await advance(12000);
    expect(puts.length).toBe(1);

    // Status settles to "Saved".
    const statuses = screen.getAllByRole("status");
    expect(statuses.some((s) => s.textContent?.includes("Saved"))).toBe(true);

    // Telemetry carries trigger:"blur" on the attempt/success events.
    const saveEvents = events.filter((e) => e.event === "web.doc.save");
    expect(saveEvents.some((e) => e.tags?.["trigger"] === "blur")).toBe(true);

    expectNoTokenAndNoGitInDom();
  });

  it("a net-zero blur (edit then revert before blur) fires ZERO PUTs", async () => {
    let putCount = 0;
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        return docSaveResponse("V1");
      }
    );
    const store = storeWith(inner);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Edit, then revert to the EXACT original bytes before blur — the save
    // path must see a byte-identical buffer and treat it as a no-op.
    await editParagraph(ORIGINAL_PARA, EDITED_PARA);
    await editParagraph(EDITED_PARA, ORIGINAL_PARA);

    await act(async () => {
      blurEditor();
    });
    await settle();

    expect(putCount).toBe(0);

    const statuses = screen.getAllByRole("status");
    expect(statuses.every((s) => !s.textContent?.includes("Edited"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 2 (surface switch) retired — there is only one CM6 buffer now, no
// rich/code toggle to force a save on switching between.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// AC 3: In-prose navigation saves the leaving doc
// ---------------------------------------------------------------------------

// This AC is scoped to WEB-019 part A's own contract: "the leaving doc is
// flushed + saved before the navigation request is made." Driving it through
// the full <App/> (real docReadStore.open() for the target doc, as the shell
// wiring in connection-screens.tsx does — that wiring is WEB-019 part B) hits
// a real timing race unrelated to this task: the target doc's GET and the
// leaving doc's PUT are both mocked as instant promises with a DIFFERENT
// number of microtask hops (the PUT path awaits req.clone().text() before
// resolving; the GET path does not), so the target doc's "loaded" transition
// can arrive before the leaving doc's save settles — racing document-view's
// own doc-switch init effect (a pre-existing, unrelated guard). That is a
// store/shell-level integration concern, not this boundary's contract, so per
// the task's explicit fallback this AC drives <DocumentView> directly with a
// spied onNavigateDoc — proving the flush+save-before-navigate ordering this
// task owns without depending on a second store's load timing.
describe("WEB-019: in-prose navigation flushes + saves the leaving doc before navigating", () => {
  it("clicking an internal doc link saves plan.md's edit (correct base/bytes) BEFORE onNavigateDoc is called", async () => {
    const sequence: string[] = [];
    const puts: Array<{ content?: string; baseVersionId?: string }> = [];
    const inner = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 })
      ),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docSaveResponse("V1")),
      // connStore.connect() probes GET /v1/info before minting `request` —
      // this standalone harness bypasses <App/> entirely, so it must still
      // route this one connection-handshake call.
      http.get("*/v1/info", () => infoResponse())
    );
    const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
      const req = input instanceof Request ? input : null;
      const method = ((req?.method ?? (init as RequestInit | undefined)?.method) ?? "GET").toUpperCase();
      if (method === "PUT") {
        // Recorded synchronously, before any await — doSave's fetch() call is
        // issued synchronously within the same tick as saveCurrent(), so this
        // ordering is a faithful proxy for "the save was dispatched".
        sequence.push("put-issued");
        const bodyText = req
          ? await req.clone().text()
          : String((init as RequestInit | undefined)?.body ?? "");
        try {
          puts.push(JSON.parse(bodyText) as { content?: string; baseVersionId?: string });
        } catch {
          puts.push({});
        }
      }
      return inner(input, init);
    });

    const connStore = storeWith(fetchFn);
    await connStore.connect();
    const connState = connStore.getState();
    if (connState.status !== "connected") throw new Error("test setup: connection did not settle");
    const { request } = connState;

    const docReadStore = createDocReadStore({ request });
    const docSaveStore = createDocSaveStore({ request });
    const docHistoryStore = createDocHistoryStore({ request });
    const markerOpStore = createMarkerOpStore({ request });
    const approvalOpStore = createApprovalOpStore({ request });

    const navigateSpy = vi.fn((_ws: string, _path: string) => {
      sequence.push("navigate");
    });

    render(
      <DocumentView
        docReadStore={docReadStore}
        docSaveStore={docSaveStore}
        docHistoryStore={docHistoryStore}
        markerOpStore={markerOpStore}
        approvalOpStore={approvalOpStore}
        signoffRequestOpStore={createSignoffRequestOpStore({ request })}
        request={request}
        onNavigateDoc={navigateSpy}
      />
    );

    await act(async () => {
      await docReadStore.open(WS.ws, DOC_PATH);
    });
    await waitForEditor();

    // Edit left uncommitted at the moment of the navigation click — mirrors a
    // user editing and then clicking away via a doc link. #1461 U5.2: made in
    // Edit (the ProseMirror view; Code would unmount the rendered link) and
    // carried back to Read, where the link is a plain click.
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(getPmEditor(document).isEditable).toBe(true));
    pmTypeText(", edited", { at: { after: "Some initial content" } });
    fireEvent.click(screen.getByRole("button", { name: "Read" }));
    await waitFor(() => expect(getPmEditor(document).isEditable).toBe(false));

    // The real live-preview-rendered anchor for the "[Other](other.md)" link
    // — a genuine in-app navigation click via editor-state.ts's onLinkClick,
    // not a simulated callback invocation.
    const link = document.querySelector('a[href="other.md"]') as HTMLAnchorElement | null;
    expect(link).not.toBeNull();

    await act(async () => {
      fireEvent.click(link!, { button: 0 });
    });
    await settle();

    // Navigation was requested for the resolved sibling path.
    expect(navigateSpy).toHaveBeenCalledWith(WS.ws, OTHER_PATH);

    // The leaving doc's PUT: flushed content, correct base.
    expect(puts.length).toBe(1);
    expect(puts[0]).toMatchObject({ content: expect.stringContaining(EDITED_PARA) as unknown as string, baseVersionId: DOC_VERSION_V0 });

    // Ordering: the save was dispatched strictly before onNavigateDoc fired.
    expect(sequence).toEqual(["put-issued", "navigate"]);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 4: beforeunload guard
// ---------------------------------------------------------------------------

describe("WEB-019: beforeunload guard", () => {
  it("a small dirty buffer flushes with keepalive without prompting on unload", async () => {
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse("V1")
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    await typeIntoEditor(EDITED_CONTENT);

    const e = new Event("beforeunload", { cancelable: true });
    await act(async () => {
      window.dispatchEvent(e);
    });
    await settle();

    expect(e.defaultPrevented).toBe(false);
    expect(puts.length).toBeGreaterThanOrEqual(1);
    expect(puts[0]).toMatchObject({ content: EDITED_CONTENT, baseVersionId: DOC_VERSION_V0 });

    expectNoTokenAndNoGitInDom();
  });

  it("a clean buffer does NOT prevent the default unload (no spurious nag)", async () => {
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse("V1")
    );
    const store = storeWith(inner);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    const e = new Event("beforeunload", { cancelable: true });
    await act(async () => {
      window.dispatchEvent(e);
    });
    await settle();

    expect(e.defaultPrevented).toBe(false);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 5: lifecycle save coalesces with an in-flight save (concurrency)
// ---------------------------------------------------------------------------

describe("WEB-019: a lifecycle save coalesces with an in-flight save instead of double-PUTting", () => {
  it("a second lifecycle save while a PUT is in flight is queued, not double-PUT; the queued save follows against the advanced base", async () => {
    let resolveFirstPut!: (r: Response) => void;
    const firstPutPromise = new Promise<Response>((resolve) => {
      resolveFirstPut = resolve;
    });

    let putCount = 0;
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        if (putCount === 1) return firstPutPromise;
        return docSaveResponse("V2");
      }
    );
    const { fetchFn, puts } = capturingFetch(inner);
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    // First edit + blur — PUT #1 issued and held pending (in flight).
    await editParagraph(ORIGINAL_PARA, EDITED_PARA);
    await act(async () => {
      blurEditor();
    });
    await advance(0);

    expect(putCount).toBe(1);
    const statuses1 = screen.getAllByRole("status");
    expect(statuses1.some((s) => s.textContent?.includes("Saving"))).toBe(true);

    // A second lifecycle save (another blur, after a further edit) fires
    // while the first PUT is still in flight. docSaveStore.save's single
    // pending-queue slot (already covered at the store level by
    // doc-save-store.test.ts's "two rapid saves never overlap" case) must
    // coalesce this into a queued follow-up rather than a second concurrent PUT.
    const SECOND_EDIT = "Some initial content, edited twice.";
    await editParagraph(EDITED_PARA, SECOND_EDIT);
    await act(async () => {
      blurEditor();
    });
    await advance(0);

    // Single-PUT invariant: no second concurrent PUT was issued.
    expect(putCount).toBe(1);

    // Resolve the first PUT — the queued save fires automatically against
    // the advanced base (V1).
    await act(async () => {
      resolveFirstPut(docSaveResponse("V1"));
      await vi.advanceTimersByTimeAsync(0);
    });
    await advance(0);

    expect(putCount).toBe(2);
    expect(puts[1]).toMatchObject({ content: expect.stringContaining(SECOND_EDIT) as unknown as string, baseVersionId: "V1" });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC4 live gap (feat-2026-07-16-signoff): the approval staleness badge must
// refresh after autosave, not just after a doc open / silentRefresh. Root
// cause was the header's `contentHash` prop being sourced solely from
// docReadStore's loaded state, which the autosave path never touches.
// ---------------------------------------------------------------------------

/**
 * Epic #406 Phase 0+1 replaced the old inline approval badge with the header's
 * one sign-off chip, and folded `data-dm-approval-stale` into the chip's KIND:
 * "approved" is a decision that still covers the bytes on screen, "outdated" is
 * the same decision gone stale. What this file buys is unchanged — the
 * staleness comparison must track an AUTOSAVE, with no doc re-read — so the
 * assertions below read that one attribute instead.
 */
function signoffChipKind(): string {
  const chip = document.querySelector("[data-dm-signoff-chip]");
  if (chip === null) throw new Error("sign-off chip not rendered");
  return chip.getAttribute("data-dm-signoff-chip") ?? "";
}

const HASH_A = "sha256:hash-a";
const HASH_B = "sha256:hash-b";

function approvalMarker(contentHash: string): Annotation {
  return {
    type: "approval",
    id: "a-maya",
    author: "Maya",
    principalId: "maya",
    principalKind: "user",
    timestamp: "2026-07-16T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: { decision: "approved", contentHash, versionId: DOC_VERSION_V0 },
    spliceByteOffset: 0,
  };
}

describe("AC4 live gap: the sign-off chip goes outdated after an autosave, not just after a re-read", () => {
  it("a save success reporting a NEW contentHash flips an already-current chip to outdated, without a doc re-read", async () => {
    const inner = makeMethodRoutes(
      DOC_PATH,
      () =>
        docReadResponse({
          content: DOC_CONTENT,
          versionId: DOC_VERSION_V0,
          contentHash: HASH_A,
          markers: [approvalMarker(HASH_A)],
        }),
      () => docSaveResponse("V1", HASH_B)
    );
    const store = storeWith(inner);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Loaded state: the approval is pinned to HASH_A, doc's current hash is
    // also HASH_A — badge starts current (not stale).
    await waitFor(() => {
      expect(signoffChipKind()).toBe("approved");
    });

    // Prose edit + blur force-saves; the daemon reports the edit moved the
    // hash to HASH_B. No GET/silentRefresh happens on this path — the badge
    // must still flip to stale purely from the save response.
    await editParagraph(ORIGINAL_PARA, EDITED_PARA);
    await act(async () => {
      blurEditor();
    });
    await settle();

    await waitFor(() => {
      expect(signoffChipKind()).toBe("outdated");
    });

    expectNoTokenAndNoGitInDom();
  });

  it("an older-daemon save response with no contentHash never clobbers a known hash (leniency)", async () => {
    const inner = makeMethodRoutes(
      DOC_PATH,
      () =>
        docReadResponse({
          content: DOC_CONTENT,
          versionId: DOC_VERSION_V0,
          contentHash: HASH_A,
          markers: [approvalMarker(HASH_A)],
        }),
      () => docSaveResponse("V1") // no contentHash in the 200 body
    );
    const store = storeWith(inner);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    await editParagraph(ORIGINAL_PARA, EDITED_PARA);
    await act(async () => {
      blurEditor();
    });
    await settle();

    // The badge is still evaluated against the last KNOWN hash (HASH_A, from
    // the read) — content genuinely changed but the daemon gave no evidence,
    // so the comparison still uses HASH_A vs the approval's HASH_A pin and
    // stays current rather than lying stale OR silently going blind.
    expect(signoffChipKind()).toBe("approved");

    expectNoTokenAndNoGitInDom();
  });

  it("doc-switch resets savedContentHash — doc B's chip is driven by doc B's own loaded hash, not doc A's leftover save override", async () => {
    const HASH_C = "sha256:hash-c";
    const DOC_B_CONTENT = "# Notes\n\nSome doc B content.";
    const DOC_B_VERSION = "VB0";

    const docAGet = () =>
      docReadResponse({
        content: DOC_CONTENT,
        versionId: DOC_VERSION_V0,
        contentHash: HASH_A,
        markers: [approvalMarker(HASH_A)],
      });
    const docBGet = () =>
      docReadResponse({
        content: DOC_B_CONTENT,
        versionId: DOC_B_VERSION,
        contentHash: HASH_C,
        // Doc B's OWN approval, pinned to doc B's OWN current hash — if
        // doc A's HASH_B save-override leaked across the switch, this
        // would incorrectly compare HASH_C's pin against HASH_B and
        // render stale.
        markers: [approvalMarker(HASH_C)],
      });
    const routed = mswFetch(
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, docAGet),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () => docSaveResponse("V1", HASH_B)),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${OTHER_PATH}`, docBGet),
      http.put(`*/v1/workspaces/${WS.ws}/docs/${OTHER_PATH}`, () => docSaveResponse("VB1")),
      // The sign-off chip's history reads: the old prefix match answered each
      // with its document's GET handler, so they still are.
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, docAGet),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${OTHER_PATH}/history`, docBGet),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(DOC_PATH), doc(OTHER_PATH)], null)),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );
    const store = storeWith(routed);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Doc A: prose edit + blur force-saves; the daemon reports HASH_B — the
    // savedContentHash override is now active for doc A.
    await editParagraph(ORIGINAL_PARA, EDITED_PARA);
    await act(async () => {
      blurEditor();
    });
    await settle();

    await waitFor(() => {
      expect(signoffChipKind()).toBe("outdated");
    });

    // Switch to doc B via the tree — a genuine doc-open, not a re-read of A.
    await openDocument(OTHER_PATH);
    await waitForEditor();

    // Doc B's badge must be driven by doc B's own loaded contentHash (HASH_C
    // vs its own pin, HASH_C) — current, not stale. If savedContentHash had
    // leaked from doc A's override (HASH_B), this would wrongly render stale.
    await waitFor(() => {
      expect(signoffChipKind()).toBe("approved");
    });

    expectNoTokenAndNoGitInDom();
  });
});
