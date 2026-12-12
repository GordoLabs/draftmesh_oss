// @vitest-environment jsdom
// Issue #1168: the close-right gate (Resolve / Answer only for someone the
// door lets close the thread) holds on the Orphaned comments section too —
// that AnnotationChip must be handed the viewer as `self`, like every other
// chip site in document-view.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentView } from "../src/ui/document-view";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import { http } from "msw";
import { docReadResponse, infoResponse, marker, stubProvider, TOKEN } from "./helpers";
import { mswFetch } from "./msw-fetch";

const ws = "ws-orphan-gate";
const path = "plan.md";
afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const orphanedAssigned = marker({
  id: "o-raj",
  orphaned: true,
  anchor: "text that a save removed",
  payload: { text: "Raj, please confirm the numbers." },
  author: "Maya",
  principalId: "p-maya",
  assignedTo: { name: "Raj Mehta", principalId: "p-raj", principalKind: "user" },
});

async function mount(viewerId: string, capability: string): Promise<void> {
  const fetchFn = mswFetch(
    http.get("*/v1/info", () => infoResponse()),
    http.get(`*/v1/workspaces/${ws}/docs/${path}`, () =>
      docReadResponse({ content: "# Plan\n\nThe numbers.\n", markers: [orphanedAssigned], capability })
    ),
  );
  const connection = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  await connection.connect();
  const connected = connection.getState();
  if (connected.status !== "connected") throw new Error("not connected");
  const request = connected.request;
  const read = createDocReadStore({ request });
  render(<DocumentView docReadStore={read} docSaveStore={createDocSaveStore({ request })}
    docHistoryStore={createDocHistoryStore({ request })} markerOpStore={createMarkerOpStore({ request })}
    approvalOpStore={createApprovalOpStore({ request })} signoffRequestOpStore={createSignoffRequestOpStore({ request })}
    request={request}
    currentPrincipal={{ principalId: viewerId, displayName: viewerId, email: null, principalKind: "user" }} />);
  await act(async () => { await read.open(ws, path); });
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    await act(async () => { fireEvent.click(toggle); });
  }
}

async function orphanedMenu(): Promise<HTMLElement> {
  const section = await screen.findByRole("region", { name: "Orphaned comments" });
  const card = section.querySelector("[data-dm-marker-id='o-raj']") as HTMLElement | null;
  expect(card).not.toBeNull();
  fireEvent.click(within(card!).getByRole("button", { name: "Thread actions" }));
  return screen.getByRole("menu", { name: "Thread actions" });
}

describe("Orphaned comments: the close-right gate (#1168)", () => {
  it("a non-party who holds the doc at comment sees no Resolve on an orphaned assigned thread", async () => {
    await mount("p-kenji", "comment");
    const menu = await orphanedMenu();
    expect(within(menu).queryByRole("menuitem", { name: /Resolve/ })).toBeNull();
  });

  // The assignee's own copy lands in "Needs you", so the party control here is
  // the thread's creator, who keeps the close right at the same capability.
  it("the thread's creator, at the same capability, still sees Resolve there", async () => {
    await mount("p-maya", "comment");
    const menu = await orphanedMenu();
    expect(within(menu).getByRole("menuitem", { name: /Resolve/ })).toBeTruthy();
  });
});
