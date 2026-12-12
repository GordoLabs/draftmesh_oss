// @vitest-environment jsdom
//
// Backlog e0ad732ea2de — cross-doc banner Retry mis-wiring (data-integrity).
//
// The marker-op store is shell-wide and its state survives a doc switch on
// every route that does not call `reset()`. Before the fix, a failed op from
// doc A kept rendering its failure banner after doc B was opened, and that
// banner's Retry closure was bound to the CURRENT render's ws/path/base — so
// clicking it POSTed A's marker into B: a marker written to the WRONG
// document.
//
// These tests drive <DocumentView> directly (the AC3 pattern from
// document-view-lifecycle-save.test.tsx) and deliberately switch documents
// WITHOUT resetting the marker-op store — reproducing the un-reset route
// rather than the shell's ordinary `loadDoc`, which does reset. The assertion
// that matters is the wire one: no POST may ever reach doc B's markers URL.

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentView } from "../src/ui/document-view";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore, type MarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import { docReadResponse, markerAddResponse, marker } from "./helpers";

const WS = "01WSCROSSDOC0000000000AA";
const DOC_A = "plan.md";
const DOC_B = "other.md";
const CONTENT_A = "# Plan\n\nParagraph in A.\n";
const CONTENT_B = "# Other\n\nParagraph in B.\n";
const VERSION_A = "VA0";
const VERSION_B = "VB0";

const OP = {
  kind: "add",
  anchor: { quote: "Paragraph in A.", spliceByteOffset: 24 },
  text: "A comment that belongs to doc A",
} as const;

function markersUrl(path: string): string {
  return `/v1/workspaces/${WS}/docs/${encodeURIComponent(path)}/markers`;
}

/**
 * Recording request fn. Doc GETs succeed for both docs; every marker POST is
 * recorded and — unless `postOk` is set — fails at the transport layer, which
 * is what puts the op into `failed`/`unreachable`, the only state whose
 * banner carries a Retry.
 */
function makeRequest(opts: { postOk?: boolean } = {}): {
  request: DaemonRequest;
  posts: string[];
} {
  const posts: string[] = [];
  const request = vi.fn(async (path: string, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST" && path.includes("/markers")) {
      posts.push(path);
      if (opts.postOk !== true) throw new TypeError("network down");
      return markerAddResponse(marker(), "V1");
    }
    if (path.includes(encodeURIComponent(DOC_B))) {
      return docReadResponse({ content: CONTENT_B, versionId: VERSION_B });
    }
    return docReadResponse({ content: CONTENT_A, versionId: VERSION_A });
  });
  return { request: request as unknown as DaemonRequest, posts };
}

function renderView(request: DaemonRequest, markerOpStore: MarkerOpStore) {
  const docReadStore = createDocReadStore({ request });
  render(
    <DocumentView
      docReadStore={docReadStore}
      docSaveStore={createDocSaveStore({ request })}
      docHistoryStore={createDocHistoryStore({ request })}
      markerOpStore={markerOpStore}
      approvalOpStore={createApprovalOpStore({ request })}
      signoffRequestOpStore={createSignoffRequestOpStore({ request })}
      request={request}
    />
  );
  return docReadStore;
}

/** The marker-op failure banner is the only `role="alert"` carrying this copy. */
function failureBanner(): HTMLElement | null {
  return screen
    .queryAllByRole("alert")
    .find((el) => el.textContent?.includes("Can't reach DraftMesh right now.")) ?? null;
}

afterEach(cleanup);

describe("e0ad732ea2de: marker-op failure banner is scoped to its own document", () => {
  it("does not render doc A's failed-op banner after doc B is opened without a store reset", async () => {
    const { request, posts } = makeRequest();
    const markerOpStore = createMarkerOpStore({ request });
    const docReadStore = renderView(request, markerOpStore);

    await act(async () => {
      await docReadStore.open(WS, DOC_A);
    });
    await act(async () => {
      await markerOpStore.submit(WS, DOC_A, OP, VERSION_A);
    });

    // Precondition: on its OWN doc the banner (and its Retry) is present.
    await waitFor(() => expect(failureBanner()).not.toBeNull());
    expect(markerOpStore.getState().status).toBe("failed");
    expect(posts).toEqual([markersUrl(DOC_A)]);

    // Doc switch with NO markerOpStore.reset() — the un-reset route.
    await act(async () => {
      await docReadStore.open(WS, DOC_B);
    });

    expect(failureBanner()).toBeNull();
    // The op is scoped out of the view, not discarded from the store.
    expect(markerOpStore.getState().status).toBe("failed");
  });

  it("never POSTs doc A's op to doc B — no retry affordance exists on doc B", async () => {
    const { request, posts } = makeRequest();
    const markerOpStore = createMarkerOpStore({ request });
    const docReadStore = renderView(request, markerOpStore);

    await act(async () => {
      await docReadStore.open(WS, DOC_A);
    });
    await act(async () => {
      await markerOpStore.submit(WS, DOC_A, OP, VERSION_A);
    });
    await waitFor(() => expect(failureBanner()).not.toBeNull());

    await act(async () => {
      await docReadStore.open(WS, DOC_B);
    });

    // Discriminating on both counts: pre-fix the banner rendered here, and
    // clicking it wrote A's marker into B. If any Retry is somehow reachable,
    // click it — the wire assertion below must hold either way.
    const strandedRetry = screen
      .queryAllByRole("button", { name: "Try again" })
      .filter((b) => b.closest('[role="alert"]') !== null);
    expect(strandedRetry).toHaveLength(0);
    for (const button of strandedRetry) {
      await act(async () => {
        button.click();
      });
    }

    expect(posts).toEqual([markersUrl(DOC_A)]);
    expect(posts).not.toContain(markersUrl(DOC_B));
  });

  it("restores the banner — and retries against doc A — when doc A is reopened", async () => {
    const { request, posts } = makeRequest();
    const markerOpStore = createMarkerOpStore({ request });
    const docReadStore = renderView(request, markerOpStore);

    await act(async () => {
      await docReadStore.open(WS, DOC_A);
    });
    await act(async () => {
      await markerOpStore.submit(WS, DOC_A, OP, VERSION_A);
    });
    await waitFor(() => expect(failureBanner()).not.toBeNull());

    await act(async () => {
      await docReadStore.open(WS, DOC_B);
    });
    expect(failureBanner()).toBeNull();

    await act(async () => {
      await docReadStore.open(WS, DOC_A);
    });

    // The retained op comes back with its recovery affordance intact — the
    // binding invariant: scoping hides, it never discards.
    await waitFor(() => expect(failureBanner()).not.toBeNull());
    const retry = screen
      .queryAllByRole("button", { name: "Try again" })
      .find((b) => b.closest('[role="alert"]') !== null);
    expect(retry).toBeDefined();

    await act(async () => {
      retry!.click();
    });

    await waitFor(() => expect(posts).toHaveLength(2));
    expect(posts).toEqual([markersUrl(DOC_A), markersUrl(DOC_A)]);
  });
});
