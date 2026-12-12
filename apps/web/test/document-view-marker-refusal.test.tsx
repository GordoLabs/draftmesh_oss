// @vitest-environment jsdom
//
// Issue #445 (3): a refused write on one thread — Raj answering a question
// addressed to someone else — used to render as a generic "You don't have
// access to do that" banner at the top of the document, far from the card he
// clicked, with the server's reason (`not_addressee`) dropped. The refusal now
// speaks on the card, in the shared failure helper's words; the top banner is
// kept only for when that card is not on screen, and it carries the same
// reasoned sentence.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DocumentView } from "../src/ui/document-view";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { Annotation } from "@draftmesh/contracts";
import { docReadResponse } from "./helpers";
import { COMMENTS_VIEW_STORAGE_KEY } from "../src/workspaces/comments-view-pref";

const WS = "01WSREFUSAL000000000000AA";
const DOC = "plan.md";
const CONTENT = "# Plan\n\nWhich region ships first?\n";
const VERSION = "V0";

const QUESTION: Annotation = {
  type: "question",
  id: "q-1",
  author: "Dana",
  principalId: "p-dana",
  status: "open",
  replies: [],
  payload: { prompt: "Which region first?", options: ["EU", "US"] },
  spliceByteOffset: 8,
  assignedTo: { name: "Priya" },
} as Annotation;

const REFUSAL = {
  code: "forbidden",
  action: "forbidden",
  retryable: false,
  message: "You don't have access to do that",
  reason: "not_addressee",
  capability: "suggest",
  required: "edit",
};

// A question already closed: it has no card in the live panel (resolved
// threads are rows in the "Resolved" disclosure, not chips), so a refusal on
// it has nowhere to speak but the banner.
const RESOLVED_QUESTION: Annotation = {
  ...QUESTION,
  id: "q-2",
  status: "resolved",
  spliceByteOffset: 0,
} as Annotation;

function makeRequest(markers: Annotation[] = [QUESTION]): DaemonRequest {
  return vi.fn(async (path: string, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "PATCH" && path.includes("/markers/")) {
      return new Response(JSON.stringify(REFUSAL), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }
    return docReadResponse({ content: CONTENT, versionId: VERSION, markers, capability: "suggest" });
  }) as unknown as DaemonRequest;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// An addressed COMMENT (not a question): it is drawn nowhere but the list —
// or, in the in-place layout, the margin column — never in Needs deciding.
const ASSIGNED_COMMENT: Annotation = {
  type: "comment",
  id: "c-1",
  author: "Dana",
  principalId: "p-dana",
  status: "open",
  replies: [],
  payload: { text: "Priya, please confirm the region." },
  spliceByteOffset: 8,
  assignedTo: { name: "Priya", principalId: "p-priya" },
} as Annotation;

function stubInPlaceLayout(): void {
  const store = new Map<string, string>([[COMMENTS_VIEW_STORAGE_KEY, "inplace"]]);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    get length() {
      return store.size;
    },
    key: (index: number) => [...store.keys()][index] ?? null,
  });
}

describe("#445: a refused answer is explained on the card, with the server's reason", () => {
  it("renders the reason under the card when Comments is open, and in the banner otherwise", async () => {
    const request = makeRequest();
    const docReadStore = createDocReadStore({ request });
    const markerOpStore = createMarkerOpStore({ request });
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
    await act(async () => {
      await docReadStore.open(WS, DOC);
    });
    await act(async () => {
      await markerOpStore.submit(WS, DOC, { kind: "answer", markerId: "q-1", text: "EU" }, VERSION);
    });
    expect(markerOpStore.getState().status).toBe("failed");

    // Comments closed: the card is not on screen, so the banner speaks — but
    // with the REASON and the move, not the generic line alone.
    const banner = await waitFor(() => {
      const el = screen
        .queryAllByRole("alert")
        .find((a) => a.textContent?.includes("Your answer wasn't recorded."));
      expect(el).toBeDefined();
      return el!;
    });
    expect(banner.textContent).toContain("addressed to someone else");
    expect(banner.textContent).toContain("You can still reply");
    expect(banner.textContent).not.toContain("You don't have access to do that");

    // Open Comments: the refusal moves onto the card that was clicked, and the
    // top-of-document banner goes.
    const toggle = document.querySelector("[data-dm-comments-toggle]") as HTMLElement;
    expect(toggle).not.toBeNull();
    await act(async () => {
      fireEvent.click(toggle);
    });
    const inline = await waitFor(() => {
      const el = document.querySelector('[data-dm-chip-refusal="q-1"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(inline.textContent).toContain("Your answer wasn't recorded.");
    expect(inline.textContent).toContain("addressed to someone else");
    // An open question is drawn in Needs deciding AND in the list; each copy
    // of the card carries the line, so it sits beside whichever was clicked.
    // Nothing outside a card repeats it.
    const stillOnTop = screen
      .queryAllByRole("alert")
      .filter(
        (a) =>
          !a.hasAttribute("data-dm-chip-refusal") &&
          a.textContent?.includes("Your answer wasn't recorded.")
      );
    expect(stillOnTop).toHaveLength(0);
  });

  it("keeps the banner while Comments is open when no card for that thread is drawn", async () => {
    const request = makeRequest([QUESTION, RESOLVED_QUESTION]);
    const docReadStore = createDocReadStore({ request });
    const markerOpStore = createMarkerOpStore({ request });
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
    await act(async () => {
      await docReadStore.open(WS, DOC);
    });
    const toggle = document.querySelector("[data-dm-comments-toggle]") as HTMLElement;
    expect(toggle).not.toBeNull();
    await act(async () => {
      fireEvent.click(toggle);
    });
    await act(async () => {
      await markerOpStore.submit(WS, DOC, { kind: "reopen", markerId: "q-2" }, VERSION);
    });
    expect(markerOpStore.getState().status).toBe("failed");

    // The Comments panel is open, but the resolved thread has no chip in it:
    // suppressing the banner here would report the refusal nowhere at all.
    const banner = await waitFor(() => {
      const el = screen
        .queryAllByRole("alert")
        .find((a) => a.textContent?.includes("This wasn't reopened."));
      expect(el).toBeDefined();
      return el!;
    });
    expect(banner.hasAttribute("data-dm-chip-refusal")).toBe(false);
    expect(document.querySelector('[data-dm-chip-refusal="q-2"]')).toBeNull();
  });

  it("in the in-place layout, speaks on the margin chip that was clicked", async () => {
    stubInPlaceLayout();
    const request = makeRequest([ASSIGNED_COMMENT]);
    const docReadStore = createDocReadStore({ request });
    const markerOpStore = createMarkerOpStore({ request });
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
    await act(async () => {
      await docReadStore.open(WS, DOC);
    });
    const toggle = document.querySelector("[data-dm-comments-toggle]") as HTMLElement;
    await act(async () => {
      fireEvent.click(toggle);
    });
    // The margin column is up, and the list is not.
    await waitFor(() => {
      expect(document.querySelector(".dm-annotation-margin")).not.toBeNull();
    });
    await act(async () => {
      await markerOpStore.submit(WS, DOC, { kind: "resolve", markerId: "c-1" }, VERSION);
    });
    expect(markerOpStore.getState().status).toBe("failed");

    const inline = await waitFor(() => {
      const el = document.querySelector('[data-dm-chip-refusal="c-1"]');
      expect(el).not.toBeNull();
      return el as HTMLElement;
    });
    expect(inline.closest(".dm-annotation-margin")).not.toBeNull();
    expect(inline.textContent).toContain("This wasn't resolved.");
    const onTop = screen
      .queryAllByRole("alert")
      .filter((a) => !a.hasAttribute("data-dm-chip-refusal") && a.textContent?.includes("This wasn't resolved."));
    expect(onTop).toHaveLength(0);
  });
});
