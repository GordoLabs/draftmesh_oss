// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Annotation } from "@draftmesh/contracts";
import type { DaemonRequest } from "../src/connection/connection-store";
import { DocumentView } from "../src/ui/document-view";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import { getCmView } from "./cm-test-utils";
import { ensureCodeView, findDocSurface } from "./pm-test-utils";
import { docReadResponse, docSaveResponse, markerAddResponse, markerPatchResponse } from "./helpers";

const WS = "01WSSIGNOFFRECOVERY000AA";
const PATH = "plan.md";
const ORIGINAL = "# Plan\n\nOriginal prose.\n";
const UNSAVED = "# Plan\n\nUnsaved prose survives.\n";
const DANA = {
  principalId: "p-dana",
  displayName: "Dana",
  email: null,
  principalKind: "user" as const,
};
const RAJ = { name: "Raj Mehta", principalId: "p-raj", principalKind: "user" as const };

function requestMarker(requires?: Annotation["requires"]): Annotation {
  return {
    ...(requires !== undefined ? { requires } : {}),
    type: "approval_request",
    id: "r-old",
    author: "Dana",
    principalId: DANA.principalId,
    principalKind: "user",
    timestamp: "2026-10-13T12:00:00.000Z",
    status: "open",
    replies: [],
    payload: {
      versionId: "V0",
      contentHash: "hash-v0",
      note: "Check the launch section",
      dueDate: "2026-10-20",
    },
    spliceByteOffset: 0,
    assignedTo: { name: "Raj" },
  } as Annotation;
}

function participantMarker(): Annotation {
  return {
    type: "comment",
    id: "c-raj",
    author: "Dana",
    principalId: DANA.principalId,
    status: "resolved",
    replies: [],
    payload: { text: "Prior thread" },
    spliceByteOffset: 0,
    assignedTo: RAJ,
  } as Annotation;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function mountRecoveryHarness(opts: { requires?: Annotation["requires"] } = {}): Promise<{
  calls: Array<{ path: string; method: string; body: Record<string, unknown> }>;
}> {
  let content = ORIGINAL;
  let versionId = "V0";
  let saveAttempts = 0;
  let markers: Annotation[] = [requestMarker(opts.requires), participantMarker()];
  const calls: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
  const request = vi.fn(async (requestPath: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body === undefined
      ? {}
      : JSON.parse(String(init.body)) as Record<string, unknown>;
    if (requestPath === `/v1/workspaces/${WS}/docs/${PATH}` && method === "GET") {
      return docReadResponse({ content, versionId, contentHash: `hash-${versionId}`, markers });
    }
    if (requestPath === `/v1/workspaces/${WS}/docs/${PATH}` && method === "PUT") {
      calls.push({ path: requestPath, method, body });
      saveAttempts += 1;
      if (saveAttempts === 1) {
        return json({ code: "server_error", action: "retry", message: "offline", retryable: true }, 500);
      }
      content = String(body["content"]);
      versionId = "V-saved";
      return docSaveResponse(versionId, "hash-saved");
    }
    if (requestPath === `/v1/workspaces/${WS}/docs/${PATH}/markers` && method === "POST") {
      calls.push({ path: requestPath, method, body });
      versionId = "V-re-sent";
      return markerAddResponse({ ...requestMarker(), id: "r-new", assignedTo: RAJ }, versionId);
    }
    if (requestPath === `/v1/workspaces/${WS}/docs/${PATH}/markers/r-old` && method === "PATCH") {
      calls.push({ path: requestPath, method, body });
      versionId = method === "PATCH" && calls.some((call) => call.method === "POST")
        ? "V-re-send-finished"
        : "V-cancelled";
      markers = markers.filter((marker) => marker.id !== "r-old");
      return markerPatchResponse({ ...requestMarker(), status: "resolved" }, versionId);
    }
    return json({ code: "not_found", action: "none", message: "not found", retryable: false }, 404);
  }) as unknown as DaemonRequest;

  const read = createDocReadStore({ request });
  render(
    <DocumentView
      docReadStore={read}
      docSaveStore={createDocSaveStore({ request })}
      docHistoryStore={createDocHistoryStore({ request })}
      markerOpStore={createMarkerOpStore({ request })}
      approvalOpStore={createApprovalOpStore({ request })}
      signoffRequestOpStore={createSignoffRequestOpStore({ request })}
      request={request}
      currentPrincipal={DANA}
    />
  );
  await act(async () => { await read.open(WS, PATH); });
  await findDocSurface();
  fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
  ensureCodeView(); // #1461 U5.2: the CM6 buffer is live only in Code
  act(() => {
    const view = getCmView();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: UNSAVED } });
  });
  fireEvent.click(screen.getByRole("button", { name: "More actions" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /Ask for sign-off/ }));
  await screen.findByRole("region", { name: "Comments panel" });
  fireEvent.change(screen.getByLabelText("What should they look at?"), {
    target: { value: "Unrelated half-written ask" },
  });
  return { calls };
}

function expectDraftsRetained(): void {
  expect(getCmView().state.doc.toString()).toBe(UNSAVED);
  expect((screen.getByLabelText("What should they look at?") as HTMLInputElement).value).toBe(
    "Unrelated half-written ask"
  );
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("DocumentView — sign-off action recovery after a failed save (#950)", () => {
  it("keeps Cancel retryable and uses the successful save's settled version", async () => {
    const { calls } = await mountRecoveryHarness();
    const cancel = document.querySelector<HTMLButtonElement>("[data-dm-signoff-cancel='r-old']")!;
    fireEvent.click(document.querySelector("[data-dm-signoff-cancel='r-old']")!);
    fireEvent.click(screen.getByRole("group", { name: "Cancel this sign-off request" }).querySelector(
      "[data-dm-signoff-cancel-yes='r-old']"
    )!);

    await screen.findByText(/wasn't cancelled/);
    expectDraftsRetained();
    expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(0);
    expect(cancel.disabled).toBe(false);

    fireEvent.click(document.querySelector("[data-dm-signoff-cancel='r-old']")!);
    fireEvent.click(screen.getByRole("group", { name: "Cancel this sign-off request" }).querySelector(
      "[data-dm-signoff-cancel-yes='r-old']"
    )!);
    await waitFor(() => expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(1));
    expect(calls.filter((call) => call.method === "PATCH")[0]?.body).toEqual({
      baseVersionId: "V-saved",
      status: "resolved",
    });
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(2);
  });

  it("keeps Re-send retryable, preserves request fields, and uses the successful save's settled version", async () => {
    const { calls } = await mountRecoveryHarness();
    const resend = document.querySelector<HTMLButtonElement>("[data-dm-signoff-resend='r-old']")!;
    fireEvent.click(resend);

    await screen.findByText(/wasn't re-sent/);
    expectDraftsRetained();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
    expect(calls.filter((call) => call.method === "PATCH")).toHaveLength(0);
    expect(resend.disabled).toBe(false);

    fireEvent.click(resend);
    await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(1));
    const payload = calls.find((call) => call.method === "POST")?.body["payload"];
    expect(calls.find((call) => call.method === "POST")?.body["baseVersionId"]).toBe("V-saved");
    expect(payload).toEqual({ note: "Check the launch section", dueDate: "2026-10-20" });
    expect(calls.filter((call) => call.method === "PUT")).toHaveLength(2);
  });

  it("Re-send of a human-required request posts the replacement human-required", async () => {
    // The re-send cancels the original; a replacement without `requires`
    // would lift the requirement nobody chose to lift.
    const { calls } = await mountRecoveryHarness({ requires: "human" });
    const resend = document.querySelector<HTMLButtonElement>("[data-dm-signoff-resend='r-old']")!;
    fireEvent.click(resend);
    await screen.findByText(/wasn't re-sent/);
    fireEvent.click(resend);
    await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(1));
    expect(calls.find((call) => call.method === "POST")?.body["requires"]).toBe("human");
  });
});
