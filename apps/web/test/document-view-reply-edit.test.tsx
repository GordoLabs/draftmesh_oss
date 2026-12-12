// @vitest-environment jsdom
//
// #1188 wiring: DocumentView hands the chips the own-reply Edit / Withdraw
// handlers, the orphaned section keeps Reply (decision 6), and a resolved,
// answered question's row in the "Resolved (N)" disclosure expands into the
// full chip in place so the reader can reply on it.
//
// Routes are declared per test (mswFetch). PATCH bodies are
// recorded by a wrapper filtered to the markers route; no test asserts a
// total call count.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError, syncMessage } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";
import { DocumentView } from "../src/ui/document-view";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import {
  docReadResponse,
  infoResponse,
  marker,
  markerPatchResponse,
  stubProvider,
  TOKEN,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";

const ws = "ws-reply-edit";
const path = "plan.md";
const CONTENT = "# Plan\n\nThe numbers.\n";
const MARKERS_PREFIX = `/v1/workspaces/${ws}/docs/${path}/markers/`;

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

interface Harness {
  /** PATCH bodies sent to the markers route, in order. */
  patches: Array<{ url: string; body: Record<string, unknown> }>;
}

/**
 * Mount DocumentView over a doc whose markers are `initial`. A PATCH to the
 * markers route answers `after` (and every later doc GET serves `after` in
 * place of the patched marker), which is how a test sees the adopt.
 */
async function mount(
  initial: Annotation[],
  after: Annotation | null,
  viewerId = "p-lee",
  /** When set, a PATCH finds the reply already removed elsewhere: the doc now
   *  serves `replyGone` and the PATCH answers 412 `reply_not_found`. */
  replyGone?: Annotation[]
): Promise<Harness> {
  let current = initial;
  const patches: Harness["patches"] = [];
  const routed = mswFetch(
    http.get("*/v1/info", () => infoResponse()),
    http.patch(`*${MARKERS_PREFIX}:id`, () => {
      if (replyGone !== undefined) {
        current = replyGone;
        return replyNotFoundResponse();
      }
      if (after === null) throw new Error("unexpected PATCH");
      current = current.map((m) => (m.id === after.id ? after : m));
      return markerPatchResponse(after, "V1");
    }),
    http.get(`*/v1/workspaces/${ws}/docs/${path}`, () =>
      docReadResponse({ content: CONTENT, markers: current, versionId: current === initial ? "V0" : "V1" })
    )
  );
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method === "PATCH" && url.pathname.startsWith(MARKERS_PREFIX) && typeof init?.body === "string") {
      patches.push({ url: url.pathname, body: JSON.parse(init.body) as Record<string, unknown> });
    }
    return (routed as unknown as typeof fetch)(input, init);
  }) as typeof fetch;
  const connection = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  await connection.connect();
  const connected = connection.getState();
  if (connected.status !== "connected") throw new Error("not connected");
  const request = connected.request;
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
      currentPrincipal={{ principalId: viewerId, displayName: viewerId, email: null, principalKind: "user" }}
    />
  );
  await act(async () => {
    await read.open(ws, path);
  });
  const toggle = await screen.findByRole("button", { name: /Comments, \d+ open/ });
  if (toggle.getAttribute("aria-expanded") !== "true") {
    await act(async () => {
      fireEvent.click(toggle);
    });
  }
  return { patches };
}

/** The engine's answer to an editReply / withdrawReply naming a reply the
 *  document no longer holds: a 412 envelope with detail `reply_not_found`. */
function replyNotFoundResponse(): Response {
  const policy = classifyError("precondition_failed");
  return new Response(
    JSON.stringify({
      code: "precondition_failed",
      action: policy.action,
      message: syncMessage(policy.action),
      retryable: policy.retryable,
      detail: "reply_not_found",
    }),
    { status: 412, headers: { "Content-Type": "application/json" } }
  );
}

function card(id: string): HTMLElement {
  const el = document.querySelector(`[data-dm-marker-id='${id}']`) as HTMLElement | null;
  if (el === null) throw new Error(`no card ${id}`);
  return el;
}

const ownReply = {
  id: "r-lee",
  author: "Lee",
  principalId: "p-lee",
  principalKind: "user" as const,
  text: "thanks!",
  timestamp: "2026-10-21T11:30:00.000Z",
};

describe("#1188 (a): an orphaned comment keeps Reply", () => {
  it("its chip has Reply, and sending PATCHes addReply", async () => {
    const orphaned = marker({
      id: "o-1",
      orphaned: true,
      anchor: "text that a save removed",
      author: "Maya",
      principalId: "p-maya",
      payload: { text: "Does this still hold?" },
    });
    const replied = { ...orphaned, replies: [{ ...ownReply, id: "r-new", text: "It does." }] };
    const h = await mount([orphaned], replied);

    const section = await screen.findByRole("region", { name: "Orphaned comments" });
    const chip = section.querySelector("[data-dm-marker-id='o-1']") as HTMLElement;
    expect(chip).not.toBeNull();
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Reply" }));
    });
    fireEvent.change(within(chip).getByRole("textbox", { name: "Reply text" }), {
      target: { value: "It does." },
    });
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Send" }));
    });

    await waitFor(() => expect(h.patches).toHaveLength(1));
    expect(h.patches[0]!.url).toBe(`${MARKERS_PREFIX}o-1`);
    expect(h.patches[0]!.body).toMatchObject({ baseVersionId: "V0", addReply: { text: "It does." } });
    expect(h.patches[0]!.body["status"]).toBeUndefined();
  });
});

describe("#1188 (b)/(c): own reply Edit and Withdraw in the panel", () => {
  const thread = marker({
    id: "c-1",
    spliceByteOffset: 8,
    author: "Maya",
    principalId: "p-maya",
    payload: { text: "Check the numbers." },
    replies: [ownReply],
  });

  it("Edit → Save PATCHes editReply and adopts the returned marker", async () => {
    const edited = { ...thread, replies: [{ ...ownReply, text: "thanks, Maya!" }] };
    const h = await mount([thread], edited);

    const chip = await waitFor(() => card("c-1"));
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Edit your reply" }));
    });
    fireEvent.change(within(chip).getByRole("textbox", { name: "Edit your reply" }), {
      target: { value: "thanks, Maya!" },
    });
    await act(async () => {
      fireEvent.click(chip.querySelector("[data-dm-reply-edit-save]") as HTMLElement);
    });

    await waitFor(() => expect(h.patches).toHaveLength(1));
    expect(h.patches[0]!.url).toBe(`${MARKERS_PREFIX}c-1`);
    expect(h.patches[0]!.body).toEqual({
      baseVersionId: "V0",
      editReply: { replyId: "r-lee", text: "thanks, Maya!" },
    });
    // Adopted: the card now reads the edited reply, and the composer closed.
    await waitFor(() => expect(card("c-1").textContent).toContain("thanks, Maya!"));
    expect(card("c-1").querySelector("[data-dm-reply-edit-save]")).toBeNull();
  });

  it("Withdraw → Withdraw PATCHes withdrawReply", async () => {
    const withdrawn = { ...thread, replies: [] };
    const h = await mount([thread], withdrawn);

    const chip = await waitFor(() => card("c-1"));
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Withdraw your reply" }));
    });
    const confirm = chip.querySelector("[data-dm-reply-withdraw-confirm='r-lee']") as HTMLElement;
    expect(confirm).not.toBeNull();
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "Withdraw" }));
    });

    await waitFor(() => expect(h.patches).toHaveLength(1));
    expect(h.patches[0]!.body).toEqual({ baseVersionId: "V0", withdrawReply: { replyId: "r-lee" } });
    await waitFor(() => expect(card("c-1").textContent).not.toContain("thanks!"));
  });

  it("an Edit on a reply already removed elsewhere says so, offers no futile retry, and drops the reply", async () => {
    await mount([thread], null, "p-lee", [{ ...thread, replies: [] }]);

    const chip = await waitFor(() => card("c-1"));
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Edit your reply" }));
    });
    fireEvent.change(within(chip).getByRole("textbox", { name: "Edit your reply" }), {
      target: { value: "thanks, Maya!" },
    });
    await act(async () => {
      fireEvent.click(chip.querySelector("[data-dm-reply-edit-save]") as HTMLElement);
    });

    await waitFor(() => expect(document.body.textContent).toContain("That reply was already removed"));
    // Not the stale "Catching up — Try again" banner: retrying can never succeed.
    expect(document.body.textContent).not.toContain("Catching up");
    // The refresh brought the document's current state: the reply and its
    // open edit are gone from the card.
    await waitFor(() => expect(card("c-1").textContent).not.toContain("thanks!"));
    expect(card("c-1").querySelector("[data-dm-reply-editing]")).toBeNull();
  });

  it("another person's reply offers neither control", async () => {
    await mount([thread], null, "p-someone-else");
    const chip = await waitFor(() => card("c-1"));
    expect(chip.querySelector("[data-dm-reply-edit]")).toBeNull();
    expect(chip.querySelector("[data-dm-reply-withdraw]")).toBeNull();
  });
});

describe("#1188 (d): the Resolved disclosure expands an answered question to reply", () => {
  it("Reply on the row shows the full chip with a composer; sending PATCHes addReply without status", async () => {
    const answer = {
      id: "r-ans",
      author: "Maya",
      principalId: "p-maya",
      principalKind: "user" as const,
      text: "EU first",
      timestamp: "2026-10-21T10:00:00.000Z",
    };
    const q = marker({
      type: "question",
      id: "q-1",
      status: "resolved",
      spliceByteOffset: 8,
      author: "Dana",
      principalId: "p-dana",
      payload: { prompt: "Which region first?" },
      replies: [answer],
    });
    const after = {
      ...q,
      replies: [{ ...ownReply, id: "r-more", text: "And the US after?" }, answer],
    };
    const h = await mount([q], after);

    const toggle = await waitFor(() => {
      const el = document.querySelector("[data-dm-resolved-toggle]") as HTMLElement | null;
      if (el === null) throw new Error("no disclosure");
      return el;
    });
    await act(async () => {
      fireEvent.click(toggle);
    });
    // The row, not yet a chip.
    expect(document.querySelector("[data-dm-resolved-row='q-1']")).not.toBeNull();
    expect(document.querySelector("[data-dm-marker-id='q-1']")).toBeNull();
    await act(async () => {
      fireEvent.click(document.querySelector("[data-dm-resolved-reply='q-1']") as HTMLElement);
    });

    // Expanded in place into the full chip.
    const chip = await waitFor(() => card("q-1"));
    expect(document.querySelector("[data-dm-resolved-row='q-1']")).toBeNull();
    // The row's Reply lands on an open composer — no second Reply click
    // (found in the real browser: the expanded chip used to show only
    // another Reply button).
    expect(within(chip).queryByRole("textbox", { name: "Reply text" })).not.toBeNull();
    fireEvent.change(within(chip).getByRole("textbox", { name: "Reply text" }), {
      target: { value: "And the US after?" },
    });
    await act(async () => {
      fireEvent.click(within(chip).getByRole("button", { name: "Send" }));
    });

    await waitFor(() => expect(h.patches).toHaveLength(1));
    expect(h.patches[0]!.url).toBe(`${MARKERS_PREFIX}q-1`);
    expect(h.patches[0]!.body).toMatchObject({ addReply: { text: "And the US after?" } });
    expect(h.patches[0]!.body["status"]).toBeUndefined();
  });

  it("an unanswered (dismissed) resolved question's row has no Reply", async () => {
    const dismissed = marker({
      type: "question",
      id: "q-2",
      status: "resolved",
      spliceByteOffset: 8,
      payload: { prompt: "Still needed?" },
      replies: [],
    });
    await mount([dismissed], null);
    const toggle = await waitFor(() => {
      const el = document.querySelector("[data-dm-resolved-toggle]") as HTMLElement | null;
      if (el === null) throw new Error("no disclosure");
      return el;
    });
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(document.querySelector("[data-dm-resolved-row='q-2']")).not.toBeNull();
    expect(document.querySelector("[data-dm-resolved-reply]")).toBeNull();
  });
});
