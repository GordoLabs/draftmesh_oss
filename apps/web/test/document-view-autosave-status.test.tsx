// @vitest-environment jsdom
//
// WEB-020: auto-save status indicator, failure/conflict UX, and the removal
// of the manual Save button in favor of a Cmd/Ctrl-S "save now" accelerator.
// Component integration tests over the real <App/> — mirrors the harness
// established by document-view-save.test.tsx / document-view-autosave.test.tsx
// (renderAndSettle → pickWorkspace → openDocument → interact → assert), with
// fake timers scoped tightly around debounce-dependent steps only (per the
// jsdom + fake-timer caveat documented in document-view-autosave.test.tsx).
//
// The Save button is gone (WEB-020) — every save in this file is driven via
// auto-save (advance timers), a Cmd/Ctrl-S keydown, or the lifecycle-save
// paths (blur/beforeunload) already covered elsewhere. No test here queries
// for a "Save" button as a trigger or "doc loaded" sentinel.
//
// Stage A (editor rebuild, Task 3.1): "typing" is simulated per SPIKE-ER-01
// by dispatching changes directly against the live `EditorView` (see
// test/cm-test-utils.ts) rather than driving a Code-surface textarea. The
// entire "richDirty" test surface (unflushed rich-surface DOM typing lagging
// the buffer) retires: CM6 has exactly one buffer and every keystroke is
// reflected in `dirty` synchronously via `EditorView.updateListener`, so
// there is no more "richDirty but buffer-dirty still false" state to test
// (the "412 under auto-save" describe block is parked for Task 3.2).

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
  payloadTooLargeResponse,
  staleResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { getCmView } from "./cm-test-utils";
import { ensureCodeView, findDocSurface } from "./pm-test-utils";
import { openWorkspacePicker } from "./shell-test-utils";
import { CLOUD_AUTOSAVE_FLOOR_MS } from "../src/ui/autosave-policy";

// ---------------------------------------------------------------------------
// Fixed workspace + document used across all tests
// ---------------------------------------------------------------------------

const WS = wsSummary({ ws: "01WSAUTOSTATUS00000000AA", path: "/Users/maya/autosave-status-docs" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nSome initial content.";
const DOC_VERSION_V0 = "V0";
const DOC_VERSION_V1 = "V1";
const EDITED_CONTENT = "# Plan\n\nEdited content.";
const EDITED_CONTENT_2 = "# Plan\n\nEdited content, again.";
const OVERSIZED_CONTENT = "# Plan\n\nway too much content for the daemon's limit.";
const SMALLER_CONTENT = "# Plan\n\nsmall.";
// Task 3.2: 412-under-auto-save fixture — the envelope message asserted
// verbatim, and the content the follow-up GET returns for the new base.
const STALE_MESSAGE = "This document changed since you loaded it";
const LATEST_CONTENT = "# Plan\n\nAgent edited this.";

function doc(path: string) {
  return { path, byteSize: 1024, modifiedAt: "2026-06-12T10:00:00.000Z" };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

/** Method-aware routes (GET + PUT share the same doc URL). */
function makeMethodRoutes(
  docPath: string,
  getHandler: () => Response | Promise<Response>,
  putHandler: () => Response | Promise<Response>
): ReturnType<typeof mswFetch> {
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${docPath}`, getHandler),
    http.put(`*/v1/workspaces/${WS.ws}/docs/${docPath}`, putHandler),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([doc(docPath)], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
}

// ---------------------------------------------------------------------------
// Render / drive helpers (mirrors document-view-autosave.test.tsx)
// ---------------------------------------------------------------------------

async function renderAndSettle(store: ConnectionStore): Promise<void> {
  await import("../src/ui/document-view");
  render(<App store={store} />);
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

/** Wait for the CM6 editor to mount for the currently-open document. */
async function waitForEditor(): Promise<void> {
  await findDocSurface();
}

/** Replace the whole CM6 buffer (SPIKE-ER-01: imperative dispatch stands in
 *  for typing under jsdom — see test/cm-test-utils.ts). */
async function typeIntoEditor(value: string): Promise<void> {
  ensureCodeView(); // #1461 U5.2: the CM6 buffer is live only in Code
  const view = getCmView();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  });
}

/** Fire a native blur on CM6's own contentDOM (see document-view-lifecycle-save.test.tsx). */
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

/** All current aria-live role="status" text contents (a doc can have several). */
function statusTexts(): string[] {
  return screen.getAllByRole("status").map((s) => s.textContent ?? "");
}

/**
 * #650: record EVERY value the save-status element holds, not just the one
 * it settles on. A mid-save flash lasts a single React commit and is gone by
 * the time a synchronous `statusTexts()` read runs, so the assertion has to
 * come from the DOM's own mutation history: each characterData record's
 * `oldValue` (React rewrites a lone text child's nodeValue in place) or each
 * childList record's removed text (React's `textContent` swap to/from "") is
 * the value the element held just before that commit. Records are delivered
 * in order and none are lost however late the callback runs, so the
 * reconstructed sequence is complete. `stop()` returns it with consecutive
 * duplicates collapsed, ending in the current text.
 */
function recordStatusLabels(el: HTMLElement): { stop: () => string[] } {
  const seen: string[] = [el.textContent ?? ""];
  const push = (v: string): void => {
    if (seen[seen.length - 1] !== v) seen.push(v);
  };
  const consume = (records: MutationRecord[]): void => {
    for (const r of records) {
      if (r.type === "characterData") {
        push(r.oldValue ?? "");
      } else if (r.target === el) {
        push(Array.from(r.removedNodes).map((n) => n.textContent ?? "").join(""));
      }
    }
  };
  const observer = new MutationObserver(consume);
  observer.observe(el, { characterData: true, characterDataOldValue: true, childList: true, subtree: true });
  return {
    stop: () => {
      consume(observer.takeRecords());
      observer.disconnect();
      push(el.textContent ?? "");
      return seen;
    },
  };
}

/** The save-status indicator itself — the role="status" span reading `label` right now. */
function saveStatusElement(label: string): HTMLElement {
  const el = screen.getAllByRole("status").find((s) => s.textContent === label);
  if (el === undefined) throw new Error(`no role="status" element reading "${label}"`);
  return el;
}

/** Capture PUT request bodies via a wrapping fetch spy (mirrors document-view-autosave.test.tsx). */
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

function expectNoTokenAndNoGitInDom(): void {
  const html = document.documentElement.outerHTML;
  expect(html).not.toContain(TOKEN);
  expect(document.body.textContent ?? "").not.toMatch(
    /\bcommit\b|\bbranch\b|\bmerge\b|\boid\b|\bsha\b/i
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// AC 4 (part): the manual Save button is gone
// ---------------------------------------------------------------------------

describe("WEB-020: no manual Save button", () => {
  it("a loaded, dirty document never renders a 'Save' button", async () => {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse(DOC_VERSION_V1)
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Never present, clean or dirty.
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    await typeIntoEditor(EDITED_CONTENT);
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 1: indicator reflects live state, in order (dirty → saving → saved)
// ---------------------------------------------------------------------------

describe("WEB-020: status indicator reflects dirty -> saving -> saved in order", () => {
  it("shows Edited immediately, then Saving..., then Saved", async () => {
    let resolvePut!: (r: Response) => void;
    const putPromise = new Promise<Response>((resolve) => {
      resolvePut = resolve;
    });
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => putPromise
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    // Before any edit: idle & clean & never-saved -> blank, never "Saved".
    expect(statusTexts().some((t) => t.includes("Saved"))).toBe(false);

    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);

    // 1) dirty, still inside the debounce window.
    expect(statusTexts().some((t) => t.includes("Edited"))).toBe(true);
    expect(statusTexts().some((t) => t === "Saved")).toBe(false);

    // 2) debounce elapses -> PUT issued, held in flight -> "Saving…"
    await advance(1500);
    expect(statusTexts().some((t) => t.includes("Saving"))).toBe(true);
    expect(statusTexts().some((t) => t === "Saved")).toBe(false);

    // 3) PUT resolves -> "Saved"
    await act(async () => {
      resolvePut(docSaveResponse(DOC_VERSION_V1));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(statusTexts().some((t) => t.includes("Saved"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// #650: the indicator goes Saving… → Saved with no "Edited" commit
// in between — unless the user really typed while the PUT was in flight.
// ---------------------------------------------------------------------------

describe("#650: no Edited flash between Saving… and Saved", () => {
  it("an autosave's label sequence is Edited → Saving… → Saved, never Edited after Saving…", async () => {
    let resolvePut!: (r: Response) => void;
    const putPromise = new Promise<Response>((resolve) => {
      resolvePut = resolve;
    });
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => putPromise
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);
    const recorder = recordStatusLabels(saveStatusElement("Edited"));

    // Debounce elapses -> PUT issued and held in flight.
    await advance(1500);
    // PUT resolves -> the store flips to "saved".
    await act(async () => {
      resolvePut(docSaveResponse(DOC_VERSION_V1));
      await vi.advanceTimersByTimeAsync(0);
    });

    // Before the fix this read [..., "Saving…", "Edited", "Saved"]:
    // the store's "saved" result committed one render ahead of `lastSaved`.
    expect(recorder.stop()).toEqual(["Edited", "Saving…", "Saved"]);

    expectNoTokenAndNoGitInDom();
  });

  it("keystrokes typed while the PUT is in flight still read Edited once it lands, and never Saved until they are saved too", async () => {
    let putCount = 0;
    let resolveFirstPut!: (r: Response) => void;
    const firstPut = new Promise<Response>((resolve) => {
      resolveFirstPut = resolve;
    });
    const { fetchFn, puts } = capturingFetch(
      makeMethodRoutes(
        DOC_PATH,
        () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
        () => {
          putCount += 1;
          return putCount === 1 ? firstPut : docSaveResponse("V2");
        }
      )
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);
    const recorder = recordStatusLabels(saveStatusElement("Edited"));

    await advance(1500);
    expect(statusTexts()).toContain("Saving…");

    // The user keeps typing while the first PUT is still in flight.
    await typeIntoEditor(EDITED_CONTENT_2);

    // The first PUT lands. It saved EDITED_CONTENT, not what is in the buffer
    // now — so the honest status is "Edited", never "Saved".
    await act(async () => {
      resolveFirstPut(docSaveResponse(DOC_VERSION_V1));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(statusTexts()).toContain("Edited");
    expect(getCmView().state.doc.toString()).toBe(EDITED_CONTENT_2);

    // The typing's own debounce then saves the rest, and only now is it Saved.
    await advance(CLOUD_AUTOSAVE_FLOOR_MS);
    expect(puts.map((p) => p.content)).toEqual([EDITED_CONTENT, EDITED_CONTENT_2]);
    expect(recorder.stop()).toEqual([
      "Edited",
      "Saving…",
      "Edited",
      "Saving…",
      "Saved",
    ]);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 2 (412 under auto-save) — Task 3.2 owns the conflict-reconcile UI.
// ---------------------------------------------------------------------------

describe("WEB-020: 412 under auto-save reconciles without ever claiming Saved", () => {
  it("stale banner renders the envelope verbatim + the auto-context framing line; V1 is loaded; buffer kept; no auto-save re-fires over V1", async () => {
    let getCount = 0;
    let putCount = 0;
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => {
        getCount += 1;
        if (getCount === 1) {
          return docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 });
        }
        // Follow-up GET after the 412 — the daemon's current (V1) version.
        return docReadResponse({ content: LATEST_CONTENT, versionId: DOC_VERSION_V1 });
      },
      () => {
        putCount += 1;
        return staleResponse(STALE_MESSAGE);
      }
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);
    await advance(1500);

    // The auto-save's PUT 412'd — exactly one PUT so far.
    expect(putCount).toBe(1);

    // jsdom + fake-timer caveat (see file header): waitFor's real-timer polling
    // is not fake-timer-aware, so assertions are read synchronously right after
    // act(vi.advanceTimersByTimeAsync) — that flush already settles the 412
    // effect chain (stale -> follow-up GET -> setLatest). An extra zero-ms
    // advance gives the chained promise a final microtask flush.
    await advance(0);

    // The envelope message renders verbatim.
    expect(document.body.textContent ?? "").toContain(STALE_MESSAGE);
    // The auto-context framing line (the ONLY non-verbatim copy this banner
    // adds). It explains that the save was ATTEMPTED without a Save button, and
    // — this is the regression — states that it did not land. A 412 is the
    // server refusing the write, so any wording here that claims a save
    // succeeded is false on its face.
    expect(document.body.textContent ?? "").toContain(
      "DraftMesh tried to save your changes automatically — they haven't been saved."
    );
    // The banner must never assert the save landed: that claim, above a 412,
    // is the exact false-claim bug this copy was rewritten to kill.
    expect(document.body.textContent ?? "").not.toContain("DraftMesh saved your changes");
    // Non-blocking role="status" — never role="alert" for a stale save.
    expect(
      screen.getAllByText(STALE_MESSAGE).some((el) => el.closest('[role="status"]') !== null)
    ).toBe(true);

    // The follow-up GET fetched V1 — "View latest" is now offered.
    expect(screen.queryByRole("button", { name: "View latest" })).not.toBeNull();

    // Buffer preserved — the edited bytes are still live in the CM6 buffer.
    expect(getCmView().state.doc.toString()).toBe(EDITED_CONTENT);

    // Indicator: never "Saved" while stale — reads "Conflict" per the
    // saveStatusLabel priority order (stale is checked ahead of dirty), the
    // Global Constraints' enumerated status vocabulary (never the pre-rebuild
    // "Catching up…" copy, never git terms).
    expect(statusTexts().some((t) => t.includes("Conflict"))).toBe(true);
    expect(statusTexts().some((t) => t === "Saved")).toBe(false);

    // Further typing (another edit signal) must NOT re-fire auto-save over
    // the stale base — triggerSave's explicit `stale` guard blocks it.
    await typeIntoEditor(EDITED_CONTENT + " more.");
    await advance(5000);
    expect(putCount).toBe(1); // still just the original 412'd attempt

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 3a: transport/timeout failure — retryable, indicator "Save failed",
// buffer preserved, "Try again" offered, and a subsequent edit re-attempts.
// ---------------------------------------------------------------------------

describe("WEB-020: transport failure under auto-save is retryable", () => {
  it("shows Save failed + Try again, buffer stays dirty, and a later edit auto-retries", async () => {
    let putCount = 0;
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        if (putCount === 1) throw new TypeError("network failure");
        return docSaveResponse(DOC_VERSION_V1);
      }
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);
    await advance(1500);

    expect(putCount).toBe(1);
    expect(statusTexts().some((t) => t.includes("Save failed"))).toBe(true);
    expect(statusTexts().some((t) => t === "Saved")).toBe(false);

    // Buffer preserved.
    expect(getCmView().state.doc.toString()).toBe(EDITED_CONTENT);

    // Retry affordance present (transport failures are always retryable).
    const tryAgainBtn = screen.getByRole("button", { name: "Try again" });
    expect(tryAgainBtn).toBeTruthy();

    // A subsequent edit (not the retry button) re-attempts automatically —
    // transport failures are never suppressed.
    await typeIntoEditor(EDITED_CONTENT_2);
    await advance(CLOUD_AUTOSAVE_FLOOR_MS);

    expect(putCount).toBe(2);
    expect(statusTexts().some((t) => t.includes("Saved"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 3b: 413 payload_too_large — named-limit message, and the retry-storm
// guard: repeated debounce windows over the SAME oversized content fire only
// ONE PUT; a genuine content change re-enables auto-save.
// ---------------------------------------------------------------------------

describe("WEB-020: 413 auto-save retry-storm guard", () => {
  it("shows the named-limit message and refuses to re-PUT the same oversized content across several debounce windows; a content change re-attempts", async () => {
    let putCount = 0;
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        if (putCount === 1) return payloadTooLargeResponse(5);
        return docSaveResponse(DOC_VERSION_V1);
      }
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    await typeIntoEditor(OVERSIZED_CONTENT);
    await advance(1500);

    // First auto-save attempt 413s.
    expect(putCount).toBe(1);
    expect(document.body.textContent ?? "").toContain("Document exceeds the size limit (5 MB)");
    expect(statusTexts().some((t) => t === "Saved")).toBe(false);

    // Several more debounce windows land back on the EXACT SAME oversized
    // bytes (each round-trips through a transient different value so the
    // edit signal fires and resets the debounce, but the content the daemon
    // would see is identical every time) — the guard must suppress all of them.
    for (let i = 0; i < 3; i++) {
      await typeIntoEditor(OVERSIZED_CONTENT + " ".repeat(i + 1));
      await typeIntoEditor(OVERSIZED_CONTENT);
      await advance(CLOUD_AUTOSAVE_FLOOR_MS);
    }
    expect(putCount).toBe(1); // still only the original attempt — no retry storm

    // A genuine content change (shrink under the limit) clears the
    // suppression and re-attempts.
    await typeIntoEditor(SMALLER_CONTENT);
    await advance(CLOUD_AUTOSAVE_FLOOR_MS);

    expect(putCount).toBe(2);
    expect(statusTexts().some((t) => t.includes("Saved"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 4: Cmd/Ctrl-S is the sole explicit save trigger — forces exactly one
// immediate save, cancels the pending debounce (no double PUT), and prevents
// the browser's native save dialog.
// ---------------------------------------------------------------------------

describe("WEB-020: Cmd/Ctrl-S save-now accelerator", () => {
  it("forces one immediate save mid-debounce, cancels the pending debounced save, and calls preventDefault", async () => {
    let putCount = 0;
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => {
        putCount += 1;
        return docSaveResponse(DOC_VERSION_V1);
      }
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);

    // Still inside the 1.5s debounce window — no PUT yet.
    expect(putCount).toBe(0);

    // Fire Cmd+S on a cancelable keydown and confirm the browser's native
    // save-page dialog is suppressed.
    let prevented = false;
    const kbEvent = new KeyboardEvent("keydown", {
      key: "s",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(kbEvent, "preventDefault", {
      value: () => {
        prevented = true;
      },
      writable: true,
    });

    await act(async () => {
      document.dispatchEvent(kbEvent);
    });

    expect(prevented).toBe(true);
    // The accelerator saved immediately — no need to wait out the debounce.
    expect(putCount).toBe(1);
    expect(statusTexts().some((t) => t.includes("Saving") || t.includes("Saved"))).toBe(true);

    // Advance well past the original 1.5s debounce (and the 10s max-wait) —
    // the pending debounced auto-save was cancelled by the accelerator, so
    // no second PUT ever fires for this single edit.
    await advance(10000);
    expect(putCount).toBe(1);
    expect(statusTexts().some((t) => t.includes("Saved"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });

  it("does not fire when no document is open, and never throws", async () => {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => docSaveResponse(DOC_VERSION_V1)
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    // No document opened.

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true })
      );
    });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// AC 5: never a false "Saved" — pending debounce, in-flight, and failed all
// read as something other than "Saved".
// ---------------------------------------------------------------------------

describe("WEB-020: the indicator never falsely reads Saved", () => {
  it("pending debounce and in-flight save both read as not-Saved", async () => {
    let resolvePut!: (r: Response) => void;
    const putPromise = new Promise<Response>((resolve) => {
      resolvePut = resolve;
    });
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => putPromise
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);
    // Pending debounce, not yet fired.
    expect(statusTexts().some((t) => t === "Saved")).toBe(false);

    await advance(1500);
    // In flight.
    expect(statusTexts().some((t) => t === "Saved")).toBe(false);
    expect(statusTexts().some((t) => t.includes("Saving"))).toBe(true);

    await act(async () => {
      resolvePut(docSaveResponse(DOC_VERSION_V1));
      await vi.advanceTimersByTimeAsync(0);
    });
    // Only now does it settle to Saved.
    expect(statusTexts().some((t) => t.includes("Saved"))).toBe(true);

    expectNoTokenAndNoGitInDom();
  });

  it("a failed save reads 'Save failed', never 'Saved'", async () => {
    const fetchFn = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => payloadTooLargeResponse(5)
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();
    await typeIntoEditor(OVERSIZED_CONTENT);
    await advance(1500);

    expect(statusTexts().some((t) => t.includes("Save failed"))).toBe(true);
    expect(statusTexts().some((t) => t === "Saved")).toBe(false);

    expectNoTokenAndNoGitInDom();
  });

  it("a beforeunload fired strictly while a save is in flight (status 'saving') is not skipped", async () => {
    let resolvePut!: (r: Response) => void;
    const putPromise = new Promise<Response>((resolve) => {
      resolvePut = resolve;
    });
    const inner = makeMethodRoutes(
      DOC_PATH,
      () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
      () => putPromise
    );
    const store = storeWith(inner);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    await typeIntoEditor(EDITED_CONTENT);

    // Debounce fires: the PUT is issued and held in flight (unresolved).
    await advance(1500);
    expect(statusTexts().some((t) => t.includes("Saving"))).toBe(true);

    // Fire beforeunload strictly while the PUT is still unresolved.
    const e = new Event("beforeunload", { cancelable: true });
    await act(async () => {
      window.dispatchEvent(e);
    });

    expect(e.defaultPrevented).toBe(true);

    // Let the still-pending PUT resolve so the test doesn't leave a dangling
    // unresolved promise / unhandled timer behind.
    await act(async () => {
      resolvePut(docSaveResponse(DOC_VERSION_V1));
      await vi.advanceTimersByTimeAsync(0);
    });

    expectNoTokenAndNoGitInDom();
  });
});

// ---------------------------------------------------------------------------
// Positive counterpart: a committed edit reaches a clean Saved status via blur
// ---------------------------------------------------------------------------

describe("WEB-020: a blur-forced save settles the indicator to Saved", () => {
  it("an edit force-saved via blur clears the buffer's dirty state and reaches 'Saved'", async () => {
    const { fetchFn, puts } = capturingFetch(
      makeMethodRoutes(
        DOC_PATH,
        () => docReadResponse({ content: DOC_CONTENT, versionId: DOC_VERSION_V0 }),
        () => docSaveResponse(DOC_VERSION_V1)
      )
    );
    const store = storeWith(fetchFn);

    await renderAndSettle(store);
    await pickWorkspace();
    await openDocument(DOC_PATH);
    await waitForEditor();

    vi.useFakeTimers();

    const EDIT_TEXT = "# Plan\n\nSome CM6-typed content.";
    await typeIntoEditor(EDIT_TEXT);

    // Before the flush: dirty is true, no PUT has fired yet.
    expect(statusTexts().some((t) => t.includes("Edited"))).toBe(true);
    expect(puts.length).toBe(0);

    // Blur the editor — this force-saves the just-typed content (WEB-019).
    await act(async () => {
      blurEditor();
      await vi.advanceTimersByTimeAsync(0);
    });

    // Exactly one PUT fired, carrying the edit.
    expect(puts.length).toBe(1);
    expect(puts[0]?.content).toBe(EDIT_TEXT);

    // The indicator reaches a clean "Saved" state, never "Edited".
    expect(statusTexts().some((t) => t === "Saved")).toBe(true);
    expect(statusTexts().some((t) => t.includes("Edited"))).toBe(false);

    expectNoTokenAndNoGitInDom();
  });
});
