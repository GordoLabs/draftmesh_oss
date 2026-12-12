// @vitest-environment jsdom
//
// Issue #206, the "don't make me open a panel to learn what I signed" half.
//
// The approval badge's `· vN` is the pinned version's ordinal in THIS
// document's history, and it is only computable from the COMPLETE history —
// which used to arrive solely because the reader expanded the Version history
// panel. These tests drive the real App with a document whose approval record
// pins a version, and assert the number appears with the panel never opened:
//
//   - one page:   the chip numbers the record from the single page
//   - two pages:  the auto-loader follows nextCursor to exhaustion
//   - no record:  a document without a sign-off marker fetches no history
//   - unbounded:  a history that never exhausts stops at the page cap and the
//                 badge honestly omits the number rather than guessing
//   - truncated:  the daemon says it stopped SEARCHING (searchTruncated) while
//                 still offering a cursor — the walk stops on the FIRST page,
//                 far short of the cap, because following that cursor could
//                 never promise to reach the end of the document's history
//
// The panel is deliberately never clicked in any of them.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  historyPageResponse,
  markerPatchResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";
import { findDocSurface } from "./pm-test-utils";

const WS = wsSummary({ ws: "01WSORD0000000000000000AA", path: "/Users/maya/notes" });
const DOC_PATH = "plan.md";
const DOC_CONTENT = "# Plan\n\nSome content.";
const HASH = "sha256:current";

// The document's own history, oldest last (the wire is newest-first).
const V3 = "Vthree-opaque";
const V2 = "Vtwo-opaque";
const V1 = "Vone-opaque";
const CURSOR = "srv-cursor-page1";

/** The doc read reports the workspace head; the marker carries its own pin. */
const READ_VERSION = "Vhead-opaque-touched-another-doc";

function approvalMarker(versionId: string): Annotation {
  return {
    type: "approval",
    id: "a-dana",
    author: "Dana Whitfield",
    principalId: "p-dana",
    principalKind: "user",
    timestamp: "2026-09-05T10:31:00.000Z",
    status: "open",
    replies: [],
    payload: { decision: "approved", contentHash: HASH, versionId },
    spliceByteOffset: 0,
  };
}

function commentMarker(): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "Maya",
    principalId: "p-maya",
    status: "open",
    replies: [],
    payload: { text: "a plain comment" },
    spliceByteOffset: 0,
    timestamp: "2026-09-05T09:00:00.000Z",
  };
}

function versionItem(versionId: string, when: string, whatChanged: string) {
  return { versionId, when, whatChanged, principal: "Maya", textChange: true };
}

/**
 * A history page the daemon stopped SEARCHING for — it still hands back a
 * cursor, but `searchTruncated` says following it cannot promise to reach the
 * end. `historyPageResponse` has no way to express that, so this builds the
 * wire body directly.
 */
function truncatedPageResponse(
  items: ReturnType<typeof versionItem>[],
  nextCursor: string
): Response {
  return new Response(
    JSON.stringify({ items, hasMore: true, nextCursor, searchTruncated: true }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function routes(opts: {
  markers: Annotation[];
  historyHandlers: (() => Response)[];
  onHistoryCall?: () => void;
}): ReturnType<typeof mswFetch> {
  let call = 0;
  return mswFetch(
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () => {
      opts.onHistoryCall?.();
      const handler =
        opts.historyHandlers[call] ?? opts.historyHandlers[opts.historyHandlers.length - 1]!;
      call += 1;
      return handler();
    }),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
      docReadResponse({
        content: DOC_CONTENT,
        markers: opts.markers,
        versionId: READ_VERSION,
        contentHash: HASH,
      })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () => docsPageResponse([{ path: DOC_PATH, byteSize: 1024, modifiedAt: "2026-09-05T10:00:00.000Z" }], null)),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/info", () => infoResponse())
  );
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function openDoc(fetchFn: typeof fetch): Promise<void> {
  await import("../src/ui/document-view");
  const store = storeWith(fetchFn);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  const lastSegment = WS.path.split("/").filter((s) => s.length > 0).pop()!;
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes(lastSegment));
    if (option === undefined) throw new Error("no workspace option");
    const btn = option.querySelector("button");
    if (btn === null) throw new Error("no option button");
    fireEvent.click(btn);
  });
  const tree = await screen.findByRole("tree");
  await waitFor(() => {
    clickDocLeaf(tree);
  });
  await findDocSurface();
}

/**
 * Click the document's own leaf in the tree. The leaf has NO is-selected
 * guard (`document-tree.tsx`'s treeitem `onClick` always calls `onOpen`), so
 * this is also how a reader re-opens the document already on screen — the
 * path the re-open regression below exercises.
 */
function clickDocLeaf(tree: HTMLElement): void {
  const leaf = within(tree)
    .getAllByRole("treeitem")
    .find((item) => item.hasAttribute("aria-selected") && (item.textContent ?? "").includes(DOC_PATH));
  if (leaf === undefined) throw new Error("no leaf treeitem");
  fireEvent.click(leaf);
}

/**
 * The header's sign-off chip. Epic #406 Phase 0+1 replaced the old inline
 * approval badge with one constant-height chip, and `signoffChipLabel` bakes
 * the ordinal straight into its words ("Approved · v2"). The per-decision
 * record — who decided, on which version, with what note, still carrying
 * `[data-dm-approval-badge]` / `[data-dm-approval-version]` — moved behind a
 * click on that chip.
 *
 * The invariant this file buys is unchanged: the NUMBER is computable without
 * the Version history panel. Where it is now *printed* is the only thing that
 * moved, so the assertions below read it off the chip and, where the old case
 * also named the decider, off the record the chip opens.
 */
function chip(): HTMLElement {
  const el = document.querySelector("[data-dm-signoff-chip]");
  if (el === null) throw new Error("sign-off chip not rendered");
  return el as HTMLElement;
}

/** The `· vN` the chip prints, or null when it honestly omits the number. */
function chipVersion(): string | null {
  const m = /\u00b7 v\d+/.exec(chip().textContent ?? "");
  return m === null ? null : m[0];
}

/**
 * Open the sign-off RECORD (not the version history panel — that one stays
 * shut in every case here) and hand back its single decision row.
 */
function openRecord(): HTMLElement {
  fireEvent.click(chip());
  const el = document.querySelector("[data-dm-approval-badge]");
  if (el === null) throw new Error("sign-off record row not rendered");
  return el as HTMLElement;
}

/** The panel must never be expanded in this file — assert it isn't. */
function expectPanelClosed(): void {
  expect(screen.queryByRole("list", { name: "Version history" })).toBeNull();
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("issue #206: the sign-off chip numbers itself without the history panel", () => {
  it("shows `· vN` for a record pinned to the document's own version, panel never opened", async () => {
    const fetchFn = routes({
      markers: [approvalMarker(V2)],
      historyHandlers: [
        () =>
          historyPageResponse(
            [
              versionItem(V3, "Today 11:00 AM", "Edited plan.md"),
              versionItem(V2, "Today 10:31 AM", "Approved plan.md"),
              versionItem(V1, "Yesterday 9:00 AM", "Added plan.md"),
            ],
            null
          ),
      ],
    });
    await openDoc(fetchFn);

    await waitFor(() => {
      // V2 is the middle of three versions counted from the oldest.
      expect(chipVersion()).toBe("· v2");
    });
    // The record behind the chip carries the same number, next to the name of
    // whoever decided — the half of the old badge that moved rather than went.
    const row = openRecord();
    expect(row.querySelector("[data-dm-approval-version]")?.textContent).toBe("· v2");
    expect(row.textContent).toContain("Approved by Dana Whitfield");
    expectPanelClosed();
  });

  it("numbers the chip AGAIN after the same document is re-opened", async () => {
    // Round-two regression. `loadDoc` resets the history store on EVERY open,
    // including a re-open of the document already on screen (the tree leaf has
    // no is-selected guard), which drops the store back to `idle`. DocumentView
    // is mounted without a key, so its auto-load bookkeeping survives that —
    // and a latch that only re-armed on a CHANGE of document left the badge
    // permanently un-numbered for the rest of the session, sending the reader
    // back to the panel this whole feature exists to avoid.
    let historyCalls = 0;
    const fetchFn = routes({
      markers: [approvalMarker(V2)],
      historyHandlers: [
        () =>
          historyPageResponse(
            [
              versionItem(V3, "Today 11:00 AM", "Edited plan.md"),
              versionItem(V2, "Today 10:31 AM", "Approved plan.md"),
              versionItem(V1, "Yesterday 9:00 AM", "Added plan.md"),
            ],
            null
          ),
      ],
      onHistoryCall: () => {
        historyCalls += 1;
      },
    });
    await openDoc(fetchFn);

    await waitFor(() => {
      expect(chipVersion()).toBe("· v2");
    });
    expect(historyCalls).toBe(1);

    // Re-open the SAME ws + path, exactly as a reader clicking the already
    // selected leaf does.
    const tree = await screen.findByRole("tree");
    await act(async () => {
      clickDocLeaf(tree);
    });
    await findDocSurface();

    // The history really was fetched a second time (the store was reset, so
    // nothing could be reused) AND the ordinal came back.
    await waitFor(() => {
      expect(historyCalls).toBe(2);
    });
    await waitFor(() => {
      expect(chipVersion()).toBe("· v2");
    });
    // Several real turns to prove the re-arm fires ONCE — a re-arm that keyed
    // off `idle` alone would issue a second page-1 fetch on the same re-open.
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(historyCalls).toBe(2);
    expectPanelClosed();
  });

  it("follows nextCursor to exhaustion so the ordinal counts the WHOLE history", async () => {
    // The pinned version is on page 2. A single page is not enough to number
    // it — the list is newest-first, so counting from the oldest needs the end.
    const fetchFn = routes({
      markers: [approvalMarker(V1)],
      historyHandlers: [
        () => historyPageResponse([versionItem(V3, "Today 11:00 AM", "Edited plan.md")], CURSOR),
        () =>
          historyPageResponse(
            [
              versionItem(V2, "Today 10:31 AM", "Approved plan.md"),
              versionItem(V1, "Yesterday 9:00 AM", "Added plan.md"),
            ],
            null
          ),
      ],
    });
    await openDoc(fetchFn);

    await waitFor(() => {
      // V1 is the OLDEST of the three across both pages.
      expect(chipVersion()).toBe("· v1");
    });
    expectPanelClosed();

    // The second page really was fetched with the server's own cursor —
    // never a client-synthesized one.
    const urls = (fetchFn.mock.calls as unknown[][])
      .map((c) => String(c[0] instanceof Request ? (c[0] as Request).url : c[0]))
      .filter((u) => u.includes("/history"));
    expect(urls).toHaveLength(2);
    expect(urls[0]).not.toContain("cursor=");
    expect(urls[1]).toContain(`cursor=${encodeURIComponent(CURSOR)}`);
  });

  it("fetches no history at all for a document with no sign-off record", async () => {
    let historyCalls = 0;
    const fetchFn = routes({
      markers: [commentMarker()],
      historyHandlers: [() => historyPageResponse([versionItem(V1, "Yesterday", "Added plan.md")], null)],
      onHistoryCall: () => {
        historyCalls += 1;
      },
    });
    await openDoc(fetchFn);

    // Give every effect several turns to fire before concluding none did.
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    // The document really did load WITH its marker — the fixture is live, the
    // history fetch simply was not warranted by a plain comment.
    await screen.findByRole("button", { name: /Comments, 1 open/ });
    expect(document.querySelector("[data-dm-signoff-chip]")).toBeNull();
    expect(document.querySelector("[data-dm-approval-badge]")).toBeNull();
    expect(historyCalls).toBe(0);
    expectPanelClosed();
  });

  it("stops at the page cap on a history that never exhausts, and omits the number rather than guessing", async () => {
    let historyCalls = 0;
    // Every page reports another cursor: the walk could go on forever.
    const fetchFn = routes({
      markers: [approvalMarker(V1)],
      historyHandlers: [
        () => historyPageResponse([versionItem(V3, "Today", "Edited plan.md")], CURSOR),
      ],
      onHistoryCall: () => {
        historyCalls += 1;
      },
    });
    await openDoc(fetchFn);

    await waitFor(() => {
      expect(historyCalls).toBe(5);
    });
    // waitFor returns the instant the count reaches 5, so give the store
    // several real turns — enough for another request/json round-trip to land
    // — before claiming the walk actually STOPPED there. A single microtask
    // flush would pass even with an off-by-one cap.
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(historyCalls).toBe(5);
    // Never complete ⇒ no ordinal. The chip still reports the standing — it
    // just does not invent a number it cannot honestly compute, and the record
    // behind it still names the decider.
    expect(chipVersion()).toBeNull();
    expect(chip().textContent).toBe("Approved");
    const row = openRecord();
    expect(row.querySelector("[data-dm-approval-version]")).toBeNull();
    expect(row.textContent).toContain("Approved by Dana Whitfield");
    expectPanelClosed();
  });

  it("#596: a page the Free history window cut short numbers the chip by the host, never from the window", async () => {
    // V1 is older than the window and withheld; the page ends with a null
    // cursor. The host numbers V3 as 3; counting [V3, V2] would say "v1" for
    // V2, so a chip pinned to V2 must read "· v2" (host) — and with no host
    // number it must read nothing at all.
    const windowed = (numbered: boolean) => () =>
      new Response(
        JSON.stringify({
          items: [
            { ...versionItem(V3, "Today 11:00 AM", "Edited plan.md"), ...(numbered ? { versionOrdinal: 3 } : {}) },
            { ...versionItem(V2, "Today 10:31 AM", "Edited plan.md"), ...(numbered ? { versionOrdinal: 2 } : {}) },
          ],
          hasMore: false,
          nextCursor: null,
          historyWindowStart: "2026-08-14T00:00:00.000Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    await openDoc(routes({ markers: [approvalMarker(V2)], historyHandlers: [windowed(true)] }));
    await waitFor(() => {
      expect(chipVersion()).toBe("· v2");
    });
    cleanup();

    await openDoc(routes({ markers: [approvalMarker(V2)], historyHandlers: [windowed(false)] }));
    await waitFor(() => chip());
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(chipVersion()).toBeNull();
  });

  it("stops on a searchTruncated page even though a cursor is offered, well short of the cap", async () => {
    let historyCalls = 0;
    // BOTH halves matter: a cursor is present, so the `nextCursor === null`
    // exhaustion clause does NOT fire, and the five-page cap is nowhere near
    // reached. The only thing that can stop this walk is searchTruncated —
    // which is exactly the branch under test. The page even CONTAINS the
    // pinned version, so a walk that ignored truncation and numbered anyway
    // would produce a confident, wrong "· v1".
    const fetchFn = routes({
      markers: [approvalMarker(V1)],
      historyHandlers: [
        () => truncatedPageResponse([versionItem(V1, "Today", "Edited plan.md")], CURSOR),
      ],
      onHistoryCall: () => {
        historyCalls += 1;
      },
    });
    await openDoc(fetchFn);

    // The chip is on screen — the record loaded, the fixture is live.
    await waitFor(() => chip());
    // Several real turns, not one microtask flush: a second request would need
    // a full fetch/json round-trip to land, and this must prove none does.
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(historyCalls).toBe(1);
    // Truncated ⇒ the end of the history was never reached ⇒ no honest ordinal.
    expect(chipVersion()).toBeNull();
    expect(chip().textContent).toBe("Approved");
    const row = openRecord();
    expect(row.querySelector("[data-dm-approval-version]")).toBeNull();
    expect(row.textContent).toContain("Approved by Dana Whitfield");
    expectPanelClosed();
  });
});

// ---------------------------------------------------------------------------
// Epic #406: the cached history must not fall BEHIND the document on screen.
//
// Every marker write captures a new version, and the doc read reloads with the
// new (workspace-global) id. `currentVersionOrdinal` answers that id's ordinal
// by falling back to the document's NEWEST capture whenever the read's id is
// not in this document's history — which is honest only while the cached
// history is at least as new as the read. A history fetched BEFORE the write's
// capture has the previous version as its newest entry, so the fallback names
// the version one behind: "the document is now on v1" over bytes that are v2.
//
// The auto-history effect's bookkeeping key therefore carries the read's
// versionId (`${ws}::${path}::${versionId}`), so a version ADVANCE re-arms the
// load and a fresh page-1 fetch replaces the stale list.
// ---------------------------------------------------------------------------

/** An open ask, pinned to the version it was made on. */
function requestMarker(versionId: string): Annotation {
  return {
    type: "approval_request",
    id: "r-1",
    author: "Dana Whitfield",
    principalId: "p-dana",
    principalKind: "user",
    timestamp: "2026-09-05T10:31:00.000Z",
    status: "open",
    replies: [],
    payload: { contentHash: HASH, versionId },
    spliceByteOffset: 0,
    assignedTo: { name: "Maya", principalId: "p-maya" },
  };
}

/** The ask card's quote line — the one surface that prints the ordinal of the
 *  version ON SCREEN next to the ordinal the ask was made on. */
function askVersionLine(): string {
  const el = document.querySelector("[data-dm-signoff-ask-card] [data-dm-signoff-request-version]");
  if (el === null) throw new Error("sign-off ask card not rendered");
  return el.textContent ?? "";
}

describe("epic #406: a marker write advances the version, so the cached history is re-fetched", () => {
  it("re-fetches page 1 when the read's versionId advances; the annotation leaves the ask card's number where it was (#740)", async () => {
    let historyCalls = 0;
    // The daemon's own view, flipped by the resolve: before the PATCH the
    // newest capture is V1 (the ask), after it V2 (the resolve's own commit).
    // Staged off the write, never off a GET counter — how many doc reads
    // precede the PATCH is not part of this contract.
    let patched = false;
    const ask = requestMarker(V1);
    const c1 = commentMarker();
    const c1Resolved: Annotation = { ...commentMarker(), status: "resolved" };

    const fetchFn = mswFetch(
      http.patch(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/markers/${encodeURIComponent("c-1")}`, () => {
        patched = true;
        return markerPatchResponse(c1Resolved, V2);
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () => {
        historyCalls += 1;
        // Complete on every call (nextCursor null) — the ordinal is
        // computable both times, so anything that moves is the CONTENT of
        // the list, never its completeness.
        return historyPageResponse(
          patched
            ? [
                // A marker-only write: an annotation on the same text (#740 D1).
                { ...versionItem(V2, "Today 11:05 AM", "Resolved a comment on plan.md"), textChange: false },
                versionItem(V1, "Today 10:31 AM", "Asked for sign-off on plan.md"),
              ]
            : [versionItem(V1, "Today 10:31 AM", "Asked for sign-off on plan.md")],
          null
        );
      }),
      http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, () =>
        docReadResponse({
          content: DOC_CONTENT,
          markers: patched ? [ask, c1Resolved] : [ask, c1],
          versionId: patched ? V2 : V1,
          contentHash: HASH,
        })
      ),
      http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
        docsPageResponse(
          [{ path: DOC_PATH, byteSize: 1024, modifiedAt: "2026-09-05T10:00:00.000Z" }],
          null
        )
      ),
      http.get("*/v1/workspaces", () => workspacesResponse([WS])),
      http.get("*/v1/info", () => infoResponse())
    );

    await openDoc(fetchFn);

    // ONE auto-load for the document as first read: the ask pins a version, so
    // the history is warranted, and a single complete page answers it.
    await waitFor(() => {
      expect(historyCalls).toBe(1);
    });
    for (let i = 0; i < 5; i++) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
    expect(historyCalls).toBe(1);

    // The ask card lives in the Comments panel (the count includes the ask).
    const toggle = await screen.findByRole("button", { name: /Comments, 2 open/ });
    await act(async () => {
      fireEvent.click(toggle);
    });
    // V1 is both the ask's pin and the newest capture: one version, one number.
    expect(askVersionLine()).toBe("Asked on v1 — the text hasn't changed since.");

    // Resolve the comment from its own chip's "⋯" — a marker write, which
    // captures V2 and re-reads the document at it.
    const commentChip = document.querySelector("[data-dm-marker-id='c-1']") as HTMLElement;
    await act(async () => {
      fireEvent.click(within(commentChip).getByRole("button", { name: "Thread actions" }));
    });
    await act(async () => {
      fireEvent.click(within(commentChip).getByRole("menuitem", { name: "Resolve" }));
    });
    await waitFor(() => {
      expect(patched).toBe(true);
    });

    // THE REGRESSION: the advance re-arms the auto-load, so the list on hand
    // contains V2 — and the card says the document has moved past the ask.
    // Keyed on ws+path alone, the cached V1-newest list stands, the fallback
    // numbers the read's V2 as v1, and the card claims the ask is still the
    // current version.
    // The re-read really landed, at V2: the resolved thread left the count,
    // and it arrives in the same response that carries the new versionId.
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Comments, 1 open/ })).not.toBeNull();
    });
    await waitFor(() => {
      expect(historyCalls).toBe(2);
    });
    // Issue #432, #740 D1: the resolve wrote a version but changed no text
    // (the read's contentHash is unchanged, and the host flags the version as
    // an annotation), so the re-fetched list numbers the document v1 still.
    // The card reads exactly as it did: the comment did not move the number.
    await waitFor(() => {
      expect(askVersionLine()).toBe("Asked on v1 — the text hasn't changed since.");
    });
    expect(document.body.textContent ?? "").not.toMatch(/\bv2\b/);
    expectPanelClosed();
  });
});
