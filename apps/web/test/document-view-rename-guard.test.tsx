// @vitest-environment jsdom
//
// The REAL DocumentView's guard for rename (issue #1734,
// specs/document-rename-design.md D5 and §5 invariant 4), with typed edits:
// `flush()` saves pending edits past the rename's hold and puts the hold back;
// a failed save resolves false; `markRenamed()` keeps the OLD path from ever
// being saved by this view, its leave-flush included; and that hold retires
// once the view holds another document, so renaming back saves again.

import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { http } from "msw";
import { DocumentView } from "../src/ui/document-view";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import type { DocumentDeleteGuard } from "../src/workspaces/doc-delete";
import { TOKEN, stubProvider, infoResponse, docReadResponse, docSaveResponse } from "./helpers";
import { mswFetch } from "./msw-fetch";
import { getCmView } from "./cm-test-utils";
import { ensureCodeView, forgetCodeView } from "./pm-test-utils";

const WS = "01WSRENAMEGUARD000000000";
const ORIGINAL = "# A\n\nBody.\n";
const EDITED = "# A\n\nBody, edited.\n";
const EDITED_AGAIN = "# A\n\nBody, edited again.\n";
/** Long enough for every autosave clock (debounce, cloud floor, max-wait). */
const PAST_EVERY_AUTOSAVE = 10 * 60_000;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  forgetCodeView(WS, ["a.md", "b.md"]);
});

interface Put {
  path: string;
  content?: string;
  baseVersionId?: string;
}

async function mount(putAnswer: () => Response = () => docSaveResponse("v8")) {
  const puts: Put[] = [];
  const inner = mswFetch(
    http.get(`*/v1/workspaces/${WS}/docs/a.md`, () => docReadResponse({ content: ORIGINAL, versionId: "v7" })),
    http.get(`*/v1/workspaces/${WS}/docs/b.md`, () => docReadResponse({ content: "# B\n", versionId: "v7" })),
    http.put(`*/v1/workspaces/${WS}/docs/a.md`, putAnswer),
    http.get("*/v1/info", () => infoResponse())
  );
  const fetchFn: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    if (req.method.toUpperCase() === "PUT") {
      const body = JSON.parse(await req.clone().text()) as { content?: string; baseVersionId?: string };
      puts.push({ path: new URL(req.url).pathname, ...body });
    }
    return inner(input, init);
  };
  const connStore = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  await connStore.connect();
  const conn = connStore.getState();
  if (conn.status !== "connected") throw new Error("test setup: connection did not settle");
  const { request } = conn;
  const docReadStore = createDocReadStore({ request });
  const guard: { current: DocumentDeleteGuard | null } = { current: null };
  const leave: { current: () => void } = { current: () => {} };
  render(
    <DocumentView
      docReadStore={docReadStore}
      docSaveStore={createDocSaveStore({ request })}
      docHistoryStore={createDocHistoryStore({ request })}
      markerOpStore={createMarkerOpStore({ request })}
      approvalOpStore={createApprovalOpStore({ request })}
      signoffRequestOpStore={createSignoffRequestOpStore({ request })}
      request={request}
      onRegisterDeleteGuard={(g) => {
        guard.current = g;
      }}
      onRegisterBeforeLeave={(fn) => {
        leave.current = fn;
      }}
    />
  );
  await open(docReadStore, "a.md");
  return { puts, guard, leave, docReadStore };
}

async function open(store: ReturnType<typeof createDocReadStore>, path: string): Promise<void> {
  await act(async () => {
    await store.open(WS, path);
  });
  await waitFor(() => {
    if (document.querySelector("[data-dm-overflow-trigger]") === null) throw new Error("document not open yet");
  }, { timeout: 10_000 });
}

async function type(text: string): Promise<void> {
  ensureCodeView();
  const view = getCmView();
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

const g = (guard: { current: DocumentDeleteGuard | null }): DocumentDeleteGuard => {
  if (guard.current === null) throw new Error("no guard registered");
  return guard.current;
};

describe("DocumentView's rename guard (real view, typed edits)", () => {
  it("flush saves the pending edit past the hold, resolves true, and the hold is back after", async () => {
    const { puts, guard } = await mount();
    await type(EDITED);
    act(() => g(guard).hold(true));
    let flushed: boolean | null = null;
    await act(async () => {
      flushed = await g(guard).flush!();
    });
    expect(flushed).toBe(true);
    expect(puts).toEqual([{ path: `/v1/workspaces/${WS}/docs/a.md`, content: EDITED, baseVersionId: "v7" }]);
    expect(g(guard).hasUnsaved()).toBe(false);

    // Still held: a further edit is not autosaved while the rename is pending.
    vi.useFakeTimers();
    await type(EDITED_AGAIN);
    await advance(PAST_EVERY_AUTOSAVE);
    expect(puts).toHaveLength(1);
  });

  it("a clean document flushes true and sends nothing", async () => {
    const { puts, guard } = await mount();
    act(() => g(guard).hold(true));
    let flushed: boolean | null = null;
    await act(async () => {
      flushed = await g(guard).flush!();
    });
    expect(flushed).toBe(true);
    expect(puts).toEqual([]);
  });

  it("a save that fails resolves false, and the hold is back", async () => {
    const { puts, guard } = await mount(() => Response.error());
    await type(EDITED);
    act(() => g(guard).hold(true));
    let flushed: boolean | null = null;
    await act(async () => {
      flushed = await g(guard).flush!();
    });
    expect(flushed).toBe(false);
    const sent = puts.length;
    expect(sent).toBeGreaterThanOrEqual(1);
    vi.useFakeTimers();
    await advance(PAST_EVERY_AUTOSAVE);
    expect(puts).toHaveLength(sent);
  });

  it("after markRenamed the old path is never saved, its leave-flush included; renaming back saves again", async () => {
    const { puts, guard, leave, docReadStore } = await mount();
    act(() => g(guard).hold(true));
    await act(async () => {
      await g(guard).flush!();
    });
    act(() => g(guard).markRenamed!());
    // An edit made after the rename landed, then the view leaves: nothing goes to a.md.
    await type(EDITED);
    act(() => leave.current());
    await act(async () => {
      window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    });
    vi.useFakeTimers();
    await advance(PAST_EVERY_AUTOSAVE);
    expect(puts).toEqual([]);
    vi.useRealTimers();

    // The view moves on, and later the document is renamed back to a.md.
    await open(docReadStore, "b.md");
    await open(docReadStore, "a.md");
    await type(EDITED_AGAIN);
    await act(async () => {
      fireEvent.keyDown(document, { key: "s", metaKey: true });
    });
    await waitFor(() =>
      expect(puts).toEqual([{ path: `/v1/workspaces/${WS}/docs/a.md`, content: EDITED_AGAIN, baseVersionId: "v7" }])
    );
  });
});
