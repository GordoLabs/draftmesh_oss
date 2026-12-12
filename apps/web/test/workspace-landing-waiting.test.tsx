// @vitest-environment jsdom
//
// The desktop landing's per-document open count, through the REAL shell
// (epic #406 Phase 2).
//
// WHY A SECOND TEST FOR A RULE THAT ALREADY HAS ONE. `workspace-map-view`'s
// "prints the DOCUMENT's open count, not the count of what names me" hands
// `inboxSources` to `WorkspaceMapView` directly, so it proves the COMPONENT.
// It cannot see the seam that actually broke: the shell owns the sweep, and
// `connection-screens.tsx` has to pass those raw rows down through `ShellBody`
// to the landing. A `docActivityFromInbox` called with the partitioned items
// alone is a perfectly green component and a landing that prints nothing —
// which is exactly what a verifier found in the running app while every unit
// test in this directory was passing.
//
// So this mounts `<App/>`, answers the real sweep route, and reads the number
// off the rendered row. The eight markers are authored by, and assigned to,
// somebody who is NOT the signed-in identity, which pins both halves at once:
//
//   * "8 open" is a fact about the DOCUMENT — the same number the document
//     header prints — so addressing must not filter it; and
//   * "Waiting on you" is a fact about the VIEWER, so eight markers that
//     address someone else must leave that section absent.
//
// A landing that answered these from one input gets exactly one of them right.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  docsPageResponse,
  identityResponse,
  infoResponse,
  marker,
  stubProvider,
  workspacesResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import { openWorkspacePicker } from "./shell-test-utils";
import { WorkspaceMapView } from "../src/ui/workspace-map-view";
import { createWorkspaceMapStore } from "../src/workspaces/workspace-map-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { InboxItem } from "../src/inbox/inbox-partition";

afterEach(cleanup);

const WS = "01WSLANDINGWAITING0000000";
const DOC = "docs/overview.md";
// A local-host folder with no cloud binding: SOLO under #1167 D6.
const SUMMARY = wsSummary({ ws: WS, path: "/Users/maya/notes" });
// The same folder bound to the cloud — somebody else can be in it.
const SHARED_SUMMARY = wsSummary({ ws: WS, path: "/Users/maya/notes", cloudWorkspaceId: "cw-notes" });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * A minimal non-empty root map. `docCount` must be > 0 or the view short-
 * circuits to its "No documents yet" success state and never mounts
 * "Recently edited" at all — the landing's sections hang off the map's
 * shape, but their ROWS come from the workspace's own document listing.
 */
function rootMap(): unknown {
  return {
    scope: "",
    kind: "directory",
    depth: 1,
    format: "json",
    docCount: 1,
    directory: {
      path: "",
      docCount: 1,
      directoryCount: 0,
      docs: [
        {
          path: DOC,
          title: "Product overview",
          summary: "Positioning and the locked decisions.",
          summarySource: "lead",
          headingCount: 2,
        },
      ],
      directories: [],
      expanded: true,
    },
  };
}

/**
 * Eight open comment threads on one document, none of them this viewer's
 * business: Dana wrote them and Dana is the assignee.
 *
 * They cross the wire, so each must satisfy `parseAnnotation` — which REQUIRES
 * `spliceByteOffset`. The `marker()` fixture carries it; a hand-rolled
 * envelope without one parses to null and the sweep sees an empty workspace,
 * which would make this test pass for the wrong reason.
 */
const EIGHT_OPEN = Array.from({ length: 8 }, (_unused, i) =>
  marker({
    id: `m-dana-${i}`,
    author: "Dana Whitfield",
    principalId: "p-dana",
    assignedTo: { name: "Dana Whitfield", principalId: "p-dana" },
    spliceByteOffset: i * 10,
    timestamp: new Date(Date.now() - (i + 1) * 60_000).toISOString(),
  })
);

function routes(
  sweepMarkers: readonly unknown[] = EIGHT_OPEN,
  over: {
    summary?: ReturnType<typeof wsSummary>;
    viewer?: { principalId: string; displayName: string };
    /** #1167 D3: the resolved-question sweep's markers; undeclared when absent. */
    answered?: readonly unknown[];
  } = {}
): {
  fetchFn: typeof fetch;
  sweeps: () => number;
} {
  let sweeps = 0;
  const fetchFn = mswFetch(
    // One path, two sweeps: stage by query. `status=open` is the real sweep;
    // the resolved-question sweep (#1167 D3) answers only when the test
    // declares it, else it falls through to the default 501.
    http.get(`*/v1/workspaces/${WS}/markers`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      if (params.get("status") === "open") {
        sweeps += 1;
        return json({ items: sweepMarkers.map((m) => ({ docPath: DOC, marker: m })) });
      }
      if (over.answered !== undefined && params.get("status") === "resolved" && params.get("type") === "question") {
        return json({ items: (over.answered ?? []).map((m) => ({ docPath: DOC, marker: m })) });
      }
      return undefined;
    }),
    http.get(`*/v1/workspaces/${WS}/map`, () => json(rootMap())),
    http.get(`*/v1/workspaces/${WS}/docs`, () =>
      docsPageResponse(
        [
          {
            path: DOC,
            byteSize: 1500,
            // Every row dated, so the recents basis is "modified" and the
            // section is honestly headed "Recently edited".
            modifiedAt: new Date(Date.now() - 3600_000).toISOString(),
          },
        ],
        null
      )
    ),
    // Maya, not Dana: nothing in the sweep addresses the person on screen.
    http.get("*/v1/identity", () =>
      identityResponse(over.viewer ?? { principalId: "p-maya", displayName: "Maya" })
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([over.summary ?? SUMMARY])),
    http.get("*/v1/info", () => infoResponse())
  );
  return { fetchFn, sweeps: () => sweeps };
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
}

async function pickWorkspace(): Promise<void> {
  const listbox = await openWorkspacePicker();
  await waitFor(() => {
    const option = within(listbox)
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes("notes"));
    if (!option) throw new Error("no workspace option");
    const btn = option.querySelector("button");
    if (!btn) throw new Error("no option button");
    fireEvent.click(btn);
  });
}

describe("the desktop landing, through the shell: the sweep reaches the open count (#406 Phase 2)", () => {
  it("prints the document's 8 open threads and no Waiting on you, none of them being the viewer's", async () => {
    const { fetchFn, sweeps } = routes();
    const store = storeWith(fetchFn);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await pickWorkspace();

    // The landing is up and the sweep ran because a workspace was SELECTED.
    expect(await screen.findByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
    await waitFor(() => expect(sweeps()).toBeGreaterThan(0));

    // The ROW, not the region: this is the element the missing prop blanks.
    const row = await waitFor(() => {
      const found = document.querySelector(`[data-dm-recent-doc="${DOC}"]`);
      if (found === null) throw new Error("no recent row");
      return found as HTMLElement;
    });
    await waitFor(() => expect(row.textContent ?? "").toMatch(/8 open/));

    // …and it is inside the recents section, where the landing promises it.
    const recents = screen.getByRole("region", { name: "Recently edited" });
    expect(within(recents).getByText(/8 open/)).toBeTruthy();

    // The section that IS about this viewer stays away: eight markers, all of
    // them Dana's, address nobody on this screen.
    expect(screen.queryByRole("region", { name: "Waiting on you" })).toBeNull();
    // Same fact from the header's badge, which counts the same partition.
    expect(screen.queryByTestId("header-workspace-waiting")).toBeNull();
    expect(screen.queryByTestId("header-notifications-badge")).toBeNull();
    // Issue #469: nor did Maya start any of them, so nothing waits on others.
    expect(screen.queryByRole("region", { name: "Waiting on others" })).toBeNull();
  });
});

describe("the desktop landing: Waiting on others (#469)", () => {
  it("lists the viewer's own open sign-off ask, with its due date, from the same sweep", async () => {
    // Maya (the signed-in viewer) asked Dana to sign off, due on a day well in
    // the past — so the row reads overdue whatever today is.
    const ask = marker({
      id: "ask-maya",
      type: "approval_request",
      author: "Maya",
      principalId: "p-maya",
      assignedTo: { name: "Dana Whitfield", principalId: "p-dana" },
      payload: { contentHash: "sha256:x", dueDate: "2026-01-15" },
      spliceByteOffset: 0,
      timestamp: new Date(Date.now() - 60_000).toISOString(),
    });
    // Cloud-bound, so somebody else is there to wait on: "Waiting on others".
    const { fetchFn, sweeps } = routes([ask], { summary: SHARED_SUMMARY });
    const store = storeWith(fetchFn);
    render(<App store={store} />);
    await act(async () => {
      await store.connect();
    });
    await pickWorkspace();
    expect(await screen.findByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
    await waitFor(() => expect(sweeps()).toBeGreaterThan(0));

    const section = await screen.findByRole("region", { name: "Waiting on others" });
    expect(within(section).getByText("Waiting on others · 1")).toBeTruthy();
    expect(within(section).getByText("· Waiting on Dana Whitfield to sign off")).toBeTruthy();
    expect(within(section).getByText("Overdue · was due Thu, Jan 15")).toBeTruthy();
    // Maya asked it; it is not waiting on her.
    expect(screen.queryByRole("region", { name: "Waiting on you" })).toBeNull();
  });
});

async function mountLanding(fetchFn: typeof fetch): Promise<void> {
  const store = storeWith(fetchFn);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await pickWorkspace();
  expect(await screen.findByRole("heading", { level: 1, name: "notes" })).toBeTruthy();
}

describe("the desktop landing: no solo workspace on the hosted app (#1167)", () => {
  it("leaves the same suggestion out of Waiting on you on a cloud-bound workspace", async () => {
    const agentSuggestion = marker({
      id: "s-agent",
      type: "suggestion",
      author: "Caliper",
      principalId: "agent-caliper",
      principalKind: "agent",
      payload: { op: "replace", from: "old", to: "new" } as never,
      spliceByteOffset: 0,
      timestamp: new Date(Date.now() - 60_000).toISOString(),
    });
    const { fetchFn, sweeps } = routes([agentSuggestion], {
      viewer: { principalId: "p-theo", displayName: "Theo" },
      summary: SHARED_SUMMARY,
    });
    await mountLanding(fetchFn);
    await waitFor(() => expect(sweeps()).toBeGreaterThan(0));
    await waitFor(() =>
      expect(document.querySelector(`[data-dm-recent-doc="${DOC}"]`)).not.toBeNull()
    );
    expect(screen.queryByRole("region", { name: "Waiting on you" })).toBeNull();
    expect(screen.queryByTestId("header-notifications-badge")).toBeNull();
  });
});

// #773 invariant 3: "Waiting on you" is visible from BOTH root views. The
// Workspace map view renders the same section from the same props, so the
// same row is there and its action makes the same opener call.
describe("the Workspace map view keeps Waiting on you (#773)", () => {
  it("Waiting on you stays visible in the Workspace map view", async () => {
    const MAPWS = "01WSLANDINGWAITINGMAP0000";
    const now = Date.UTC(2026, 8, 22, 12, 0, 0);
    const fetchFn = mswFetch(http.get(`*/v1/workspaces/${MAPWS}/map`, () => json(rootMap())));
    const request: DaemonRequest = (path, init) =>
      fetchFn(`http://127.0.0.1:4545${path}`, {
        method: init?.method,
        body: init?.body,
        headers: init?.headers,
        signal: init?.signal,
      });
    const store = createWorkspaceMapStore({ request });
    const summary = { ...wsSummary({ ws: MAPWS, path: "/Users/maya/notes" }), links: [] };
    const item: InboxItem = {
      id: "w-overview",
      lane: "approval",
      docPath: DOC,
      marker: marker({ id: "m-w-overview", author: "Dana Whitfield" }),
      reason: "signoff-requested",
      at: now - 30 * 60_000,
    };
    const onOpenWaitingItem = vi.fn();
    render(
      <WorkspaceMapView
        store={store}
        ws={MAPWS}
        workspaceName="notes"
        onOpenDoc={vi.fn()}
        summary={summary}
        visibleWorkspaces={[summary]}
        now={now}
        docsList={[{ path: DOC, modifiedAt: new Date(now - 3600_000).toISOString() }]}
        inboxItems={[item]}
        onOpenWaitingItem={onOpenWaitingItem}
      />
    );
    await screen.findByRole("heading", { level: 1, name: "notes" });

    // On the landing: the row, and its opener call.
    const onLanding = screen.getByRole("region", { name: "Waiting on you" });
    const landingRow = onLanding.querySelector(`[data-dm-waiting-row="${DOC}"]`) as HTMLElement | null;
    expect(landingRow).not.toBeNull();
    fireEvent.click(landingRow!.querySelector("[data-dm-waiting-action]") as HTMLElement);
    expect(onOpenWaitingItem).toHaveBeenCalledTimes(1);
    expect(onOpenWaitingItem).toHaveBeenLastCalledWith(item);

    // In the Workspace map view: the SAME row, the SAME call.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Workspace map" }));
    });
    expect(screen.getByRole("region", { name: "Workspace map" })).toBeTruthy();
    const inView = screen.getByRole("region", { name: "Waiting on you" });
    const viewRow = inView.querySelector(`[data-dm-waiting-row="${DOC}"]`) as HTMLElement | null;
    expect(viewRow).not.toBeNull();
    expect(viewRow!.textContent).toBe(landingRow!.textContent);
    fireEvent.click(viewRow!.querySelector("[data-dm-waiting-action]") as HTMLElement);
    expect(onOpenWaitingItem).toHaveBeenCalledTimes(2);
    expect(onOpenWaitingItem).toHaveBeenLastCalledWith(item);
  });
});
