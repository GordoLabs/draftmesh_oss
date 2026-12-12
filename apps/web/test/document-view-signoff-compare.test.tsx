// @vitest-environment jsdom
//
// Issue #741 (specs/stale-signoff-member-compare-design.md D3/D6/D7): the
// "See changes since vN" compare, booted for real against a routed fetch.
//
// What only the whole document view can prove:
//   - the base is fetched at the decision's OWN `payload.versionId`, through
//     the same version route "View approved version" uses;
//   - the frozen right side's content, versionId and hash come from ONE fresh
//     document read — the decide after compare submits THAT read's versionId,
//     not anything assembled from component state;
//   - a pinned decide submits the pin's base and hash; and
//   - a document switch drops a late base response (the compare's own
//     generation counter), with no dialog and no failure line on the next doc.
//
// mswFetch matches exact paths and ignores the query, so `/history` is its own
// route and `GET …/docs/{path}?versionId=` is staged by query inside the
// document's GET resolver; every call count below is filtered by route rather
// than taken as a total.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { createConnectionStore, type ConnectionStore } from "../src/connection/connection-store";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  identityResponse,
  workspacesResponse,
  docsPageResponse,
  docReadResponse,
  historyPageResponse,
  wsSummary,
} from "./helpers";
import { http } from "msw";
import { mswFetch } from "./msw-fetch";
import type { Annotation } from "@draftmesh/contracts";
import { rememberMode } from "../src/ui/doc-mode-memory";

const WS = wsSummary({ ws: "01WSSIGNOFFCOMPARE00AAA", path: "/Users/rhea/compare" });
const DOC_PATH = "guide.md";
const OTHER_PATH = "other.md";
const DOC_CONTENT = "# Guide\n\nIntro prose, now edited.\n";
const FRESH_CONTENT = "# Guide\n\nIntro prose, freshly read.\n";
const BASE_CONTENT =
  '# Guide\n\n<!-- @draftmesh{"type":"comment","id":"c-old","author":"Raj","payload":{"text":"secret-comment"}} -->Intro prose.\n';
const RHEA = "p-rhea";
const CURRENT = "sha256:current";
const OLD = "sha256:old";

/** Rhea's OWN approval of V1, against content that has since moved. */
function myStaleApproval(): Annotation {
  return {
    type: "approval",
    id: "a-rhea",
    author: "Rhea",
    principalId: RHEA,
    principalKind: "user",
    timestamp: "2026-09-20T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: { decision: "approved", contentHash: OLD, versionId: "V1" },
    spliceByteOffset: 0,
  } as Annotation;
}

/** Dana asks Rhea to sign off — the ask card's own Review popover. */
function askForRhea(): Annotation {
  return {
    type: "approval_request",
    id: "r-dana",
    author: "Dana",
    principalId: "p-dana",
    principalKind: "user",
    timestamp: "2026-09-21T10:00:00.000Z",
    status: "open",
    replies: [],
    assignedTo: { name: "Rhea", principalId: RHEA },
    payload: { contentHash: CURRENT },
    spliceByteOffset: 0,
  } as Annotation;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface Harness {
  fetchFn: ReturnType<typeof mswFetch>;
  /** Resolves the next held base fetch; null when bases answer immediately. */
  releaseBase: (() => void) | null;
}

function harness(opts: { holdBase?: boolean; withAsk?: boolean } = {}): Harness {
  let docReads = 0;
  const h: Harness = { fetchFn: null as never, releaseBase: null };
  const baseResponse = (): Response => json({ encoding: "utf8", content: BASE_CONTENT });
  h.fetchFn = mswFetch(
    http.get("*/v1/admin/capabilities", () => json({ admin: false, role: "member" })),
    http.get("*/v1/identity", () => identityResponse({ principalId: RHEA, displayName: "Rhea" })),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/history`, () =>
      historyPageResponse(
        [
          { versionId: "V3", when: "2026-09-22T10:00:00.000Z", whatChanged: "edit", textChange: true },
          { versionId: "V2", when: "2026-09-21T10:00:00.000Z", whatChanged: "edit", textChange: true },
          { versionId: "V1", when: "2026-09-20T09:00:00.000Z", whatChanged: "create", textChange: true },
        ],
        null
      )
    ),
    http.post(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}/approvals`, () =>
      json({ versionId: "V4", contentHash: CURRENT })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${DOC_PATH}`, ({ request }) => {
      // `?versionId=` is the compare's base read.
      if (new URL(request.url).searchParams.has("versionId")) {
        if (opts.holdBase !== true) return baseResponse();
        return new Promise<Response>((resolve) => {
          h.releaseBase = () => resolve(baseResponse());
        });
      }
      docReads += 1;
      // The first read seeds the editor; every later one is a FRESH read —
      // distinct content and versionId, the same stripped hash — so the
      // frozen right side is provably this response and nothing else.
      return docReadResponse({
        content: docReads === 1 ? DOC_CONTENT : FRESH_CONTENT,
        markers: opts.withAsk === true ? [myStaleApproval(), askForRhea()] : [myStaleApproval()],
        versionId: docReads === 1 ? "V3" : "V3-fresh",
        contentHash: CURRENT,
      });
    }),
    http.get(`*/v1/workspaces/${WS.ws}/docs/${OTHER_PATH}`, () =>
      docReadResponse({ content: "# Other\n\nElsewhere.\n", markers: [], versionId: "V9", contentHash: "sha256:o" })
    ),
    http.get(`*/v1/workspaces/${WS.ws}/docs`, () =>
      docsPageResponse(
        [
          { path: DOC_PATH, byteSize: 128, modifiedAt: "2026-09-20T00:00:00.000Z" },
          { path: OTHER_PATH, byteSize: 64, modifiedAt: "2026-09-20T00:00:00.000Z" },
        ],
        null
      )
    ),
    http.get("*/v1/workspaces", () => workspacesResponse([WS])),
    http.get("*/v1/cloud/session", () => json({ host: "cloud" })),
    http.get("*/v1/info", () => infoResponse())
  );
  return h;
}

function storeWith(fetchFn: typeof fetch): ConnectionStore {
  return createConnectionStore({
    discovery: stubProvider({ port: 4545, token: TOKEN }),
    fetchFn,
  });
}

async function openDocument(h: Harness): Promise<void> {
  // The document view is a lazy chunk; load it before the clock starts.
  await import("../src/ui/document-view");
  rememberMode(WS.ws, DOC_PATH, "view");
  window.history.pushState(null, "", `/?openWs=${WS.ws}&doc=${DOC_PATH}`);
  const store = storeWith(h.fetchFn);
  render(<App store={store} />);
  await act(async () => {
    await store.connect();
  });
  await screen.findByRole("heading", { name: "Guide" }, { timeout: 5000 });
}

/** Calls whose URL contains `fragment`, by method — never a total (AGENTS.md). */
function callsTo(h: Harness, fragment: string, method = "GET"): string[] {
  return h.fetchFn.mock.calls
    .filter(([input, init]) => {
      const m = ((init as RequestInit | undefined)?.method ?? "GET").toUpperCase();
      return m === method && String(input).includes(fragment);
    })
    .map(([input]) => String(input));
}

async function openSeeChanges(): Promise<void> {
  const review = await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>("[data-dm-signoff-review]");
    if (el === null || !(el.textContent ?? "").includes("v3")) throw new Error("no numbered Review");
    return el;
  });
  fireEvent.click(review);
  const link = await waitFor(() => {
    const el = document.querySelector<HTMLButtonElement>("[data-dm-review-see-changes]");
    if (el === null) throw new Error("no See changes entry");
    return el;
  });
  expect(link.textContent).toBe("See changes since v1");
  fireEvent.click(link);
}

async function openComments(): Promise<void> {
  const toggle = await waitFor(() => {
    const el = document.querySelector('button[aria-label^="Comments,"]');
    if (el === null) throw new Error("no comments toggle");
    return el as HTMLButtonElement;
  });
  if (toggle.getAttribute("aria-pressed") !== "true") {
    await act(async () => {
      fireEvent.click(toggle);
    });
  }
}

function lastApprovalPost(h: Harness): Record<string, unknown> {
  const posts = h.fetchFn.mock.calls.filter(
    ([input, init]) => String(input).includes("/approvals") && (init as RequestInit)?.method === "POST"
  );
  const last = posts[posts.length - 1]!;
  return JSON.parse(String((last[1] as RequestInit).body)) as Record<string, unknown>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.pushState(null, "", "/");
});

describe("DocumentView: See changes since vN (#741)", () => {
  it("fetches the base at the decision's own versionId and freezes the right side from one read", async () => {
    const h = harness();
    await openDocument(h);
    const readsBefore = callsTo(h, `/docs/${DOC_PATH}`).filter(
      (u) => !u.includes("?versionId=") && !u.includes("/history") && !u.includes("/approvals")
    ).length;
    await openSeeChanges();
    const dlg = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-dm-version-compare]");
      if (el === null) throw new Error("no compare dialog");
      return el;
    });
    // Exact base: the decision's own pin, through the version route.
    expect(callsTo(h, "?versionId=")).toEqual([
      expect.stringContaining(`/docs/${DOC_PATH}?versionId=V1`),
    ]);
    // ONE fresh read for the right side.
    const readsAfter = callsTo(h, `/docs/${DOC_PATH}`).filter(
      (u) => !u.includes("?versionId=") && !u.includes("/history") && !u.includes("/approvals")
    ).length;
    expect(readsAfter - readsBefore).toBe(1);
    expect(within(dlg).getByRole("heading").textContent).toBe("Changes since your approval of v1");
    const right = [...dlg.querySelectorAll('[data-dm-compare-side="current"]')]
      .map((e) => e.textContent)
      .join("");
    expect(right).toContain("freshly");
    // Stripped with the hasher's own rule: the comment is not a change.
    expect(dlg.textContent).not.toContain("secret-comment");
    expect(dlg.textContent).not.toContain("Restore this version");
  });

  it("a pinned decide submits the frozen read's versionId and hash", async () => {
    const h = harness();
    await openDocument(h);
    await openSeeChanges();
    await waitFor(() => {
      if (document.querySelector("[data-dm-version-compare]") === null) throw new Error("no dialog");
    });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const approve = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>("[data-dm-approval-confirm-button]");
      if (el === null) throw new Error("popover did not reopen");
      return el;
    });
    await act(async () => {
      fireEvent.click(approve);
    });
    await waitFor(() => {
      expect(callsTo(h, "/approvals", "POST")).toHaveLength(1);
    });
    const post = h.fetchFn.mock.calls.find(
      ([input, init]) => String(input).includes("/approvals") && (init as RequestInit)?.method === "POST"
    )!;
    const body = JSON.parse(String((post[1] as RequestInit).body)) as Record<string, unknown>;
    expect(body["decision"]).toBe("approved");
    expect(body["baseVersionId"]).toBe("V3-fresh");
  });

  it("a document switch drops a late base response: no dialog, no failure", async () => {
    const h = harness({ holdBase: true });
    await openDocument(h);
    await openSeeChanges();
    await waitFor(() => {
      if (h.releaseBase === null) throw new Error("base not requested yet");
    });
    // Switch documents while the base is still in flight.
    const tree = screen.getByRole("tree");
    const leaf = within(tree)
      .getAllByRole("treeitem")
      .find((item) => (item.textContent ?? "").includes(OTHER_PATH));
    if (leaf === undefined) throw new Error("no other.md leaf");
    await act(async () => {
      fireEvent.click(leaf);
    });
    await screen.findByRole("heading", { name: "Other" }, { timeout: 5000 });
    await act(async () => {
      h.releaseBase!();
      await Promise.resolve();
    });
    expect(document.querySelector("[data-dm-version-compare]")).toBeNull();
    expect(document.querySelector("[data-dm-review-see-changes-failed]")).toBeNull();
    expect(screen.queryByText(/Could not load the version you approved/)).toBeNull();
  });
});

describe("DocumentView: both entry points share one target (#741)", () => {
  it("both components receive the same seeChangesTarget; a pinned decide from an ask card submits the pin", async () => {
    const h = harness({ withAsk: true });
    await openDocument(h);
    // The header: asked beats stale, and the asked arm still offers the compare.
    const review = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>("[data-dm-signoff-review]");
      if (el === null || !(el.textContent ?? "").includes("v3")) throw new Error("no numbered Review");
      return el;
    });
    fireEvent.click(review);
    expect(document.querySelector("[data-dm-review-popover]")?.getAttribute("data-dm-review-popover")).toBe("asked");
    const headerLabel = document.querySelector("[data-dm-review-see-changes]")?.textContent;
    expect(headerLabel).toBe("See changes since v1");
    fireEvent.click(review);

    // The ask card names the same base, by the same words.
    await openComments();
    const card = await waitFor(() => {
      const el = document.querySelector<HTMLElement>("[data-dm-signoff-ask-card]");
      if (el === null) throw new Error("no ask card");
      return el;
    });
    fireEvent.click(within(card).getByRole("button", { name: /^Review/ }));
    const cardLink = await waitFor(() => {
      const el = card.querySelector<HTMLButtonElement>("[data-dm-review-see-changes]");
      if (el === null) throw new Error("no card See changes");
      return el;
    });
    expect(cardLink.textContent).toBe(headerLabel);
    fireEvent.click(cardLink);
    await waitFor(() => {
      if (document.querySelector("[data-dm-version-compare]") === null) throw new Error("no dialog");
    });
    expect(callsTo(h, "?versionId=")).toEqual([expect.stringContaining("?versionId=V1")]);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const approve = await waitFor(() => {
      const el = card.querySelector<HTMLButtonElement>("[data-dm-approval-confirm-button]");
      if (el === null) throw new Error("card popover did not reopen");
      return el;
    });
    await act(async () => {
      fireEvent.click(approve);
    });
    await waitFor(() => {
      expect(callsTo(h, "/approvals", "POST")).toHaveLength(1);
    });
    expect(lastApprovalPost(h)["baseVersionId"]).toBe("V3-fresh");
  });

  it("View approved version uses the same version route at the decision's pin", async () => {
    const h = harness();
    await openDocument(h);
    const chip = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>("[data-dm-signoff-chip]");
      if (el === null) throw new Error("no chip");
      return el;
    });
    fireEvent.click(chip);
    const view = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>("[data-dm-approval-view-version]");
      if (el === null) throw new Error("no view version");
      return el;
    });
    // The record offers the compare on the viewer's own stale row, beside it.
    expect(document.querySelector("[data-dm-approval-see-changes]")?.textContent).toBe(
      "See changes since v1"
    );
    await act(async () => {
      fireEvent.click(view);
    });
    await waitFor(() => {
      expect(callsTo(h, "?versionId=")).toEqual([expect.stringContaining("?versionId=V1")]);
    });
  });
});
