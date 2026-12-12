// @vitest-environment jsdom
//
// Regression: a section-deep-link's pendingFragment must only reveal
// against the WORKSPACE it was created for, not merely the matching relative
// path. Two distinct workspaces can share a relative doc path (e.g. two repos
// both have a "guide.md") — before this fix, `pendingFragment` carried only
// `{ path, fragment }`, so a still-pending fragment from a slow/superseded
// open() for one workspace could fire against a DIFFERENT workspace's
// same-path document that loads first.
//
// Driven directly against <DocumentView> (mirrors the AC3 in-prose-navigation
// test in document-view-lifecycle-save.test.tsx) rather than the full <App/>:
// this lets the test hold WS_A's read in flight (an unresolved deferred
// promise) while WS_B's same-path read resolves first, reproducing the exact
// race without DocumentView ever unmounting (a real cross-workspace link,
// e.g. inside a history/version preview, invokes DocLinkContext's onNavigate
// with an explicit `navWs` while staying mounted the same way).

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { DocumentView } from "../src/ui/document-view";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import { TOKEN, stubProvider, infoResponse, docReadResponse } from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const WS_A = "01WSDLGUARDAAAAAAAAAAAAAAA";
const WS_B = "01WSDLGUARDBBBBBBBBBBBBBBB";
const SHARED_PATH = "guide.md";

// Both workspaces have a heading that slugs to "target" — the collision the
// bug depends on — but with distinguishable body text.
const CONTENT_A = "# Guide\n\n## Target\n\nContent belonging to workspace A.\n";
const CONTENT_B = "# Guide\n\n## Target\n\nContent belonging to workspace B.\n";

afterEach(() => {
  cleanup();
});

describe("pendingFragment only reveals against the matching workspace", () => {
  it("does not reveal WS_B's heading when a stale WS_A fragment is still pending", async () => {
    const resolvers: { resolveA?: (r: Response) => void } = {};
    const deferredA = new Promise<Response>((resolve) => {
      resolvers.resolveA = resolve;
    });

    const inner = mswFetch(
      // Never resolves during this test — simulates a slow/superseded read.
      http.get(`*/v1/workspaces/${WS_A}/docs/${SHARED_PATH}`, () => deferredA),
      http.get(`*/v1/workspaces/${WS_B}/docs/${SHARED_PATH}`, () =>
        docReadResponse({ content: CONTENT_B, versionId: "V-B" })
      ),
      http.get("*/v1/info", () => infoResponse())
    );

    const connStore = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn: inner,
    });
    await connStore.connect();
    const connState = connStore.getState();
    if (connState.status !== "connected") throw new Error("test setup: connection did not settle");
    const { request } = connState;

    const docReadStore = createDocReadStore({ request });
    const docSaveStore = createDocSaveStore({ request });
    const docHistoryStore = createDocHistoryStore({ request });
    const markerOpStore = createMarkerOpStore({ request });
    const approvalOpStore = createApprovalOpStore({ request });

    render(
      <DocumentView
        docReadStore={docReadStore}
        docSaveStore={docSaveStore}
        docHistoryStore={docHistoryStore}
        markerOpStore={markerOpStore}
        approvalOpStore={approvalOpStore}
        signoffRequestOpStore={createSignoffRequestOpStore({ request })}
        request={request}
        // The fragment is stashed for WS_A's guide.md — the boot-deep-link
        // shape, carrying `ws` per the fix.
        initialFragment={{ ws: WS_A, path: SHARED_PATH, fragment: "target" }}
      />
    );

    // Kick off WS_A's open (stays "loading" forever — deferredA never
    // resolves in this test) then immediately supersede it with WS_B's
    // same-path open, exactly as a fast workspace switch during a slow
    // network read would.
    await act(async () => {
      void docReadStore.open(WS_A, SHARED_PATH);
    });
    await act(async () => {
      await docReadStore.open(WS_B, SHARED_PATH);
    });

    // WS_B's document renders...
    // (#1460 U4: on the PM surface; the hidden CM6 buffer holds the same text.)
    await waitFor(() => {
      expect(document.querySelector(".ProseMirror")?.textContent ?? "").toContain("Content belonging to workspace B.");
    });

    // ...but the still-pending WS_A fragment must NEVER reveal against it:
    // no highlight class anywhere, and the heading must not have stolen focus.
    expect(document.querySelector(".dm-section-highlight")).toBeNull();
    const heading = screen.getByRole("heading", { name: "Target" });
    expect(document.activeElement).not.toBe(heading);

    // Resolving WS_A's deferred read after the fact must not retroactively
    // reveal anything either — it's a stale generation, dropped by the
    // doc-read store's own stale-drop guard.
    resolvers.resolveA?.(
      new Response(
        JSON.stringify({
          content: CONTENT_A,
          markers: [],
          degradedCount: 0,
          duplicateIdCount: 0,
          versionId: "V-A",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(document.querySelector(".dm-section-highlight")).toBeNull();
  });
});
