// @vitest-environment jsdom
//
// The dashboard / prototype landing (issue #257, D3 — prototype screen 5) and
// the map store's `facts` parse that feeds the whole landing.
//
//   - the entry page is index.html, else the SINGLE root .html; two candidates
//     with no index is ambiguous and yields null (the landing then falls back
//     to the ordinary map rather than guessing)
//   - the frame is full-bleed and only root-level .json documents count as data
//   - a prototype leads with its sign-off state, read once from the entry
//     document; a failed read says UNKNOWN, never "not signed off"
//   - the decision itself is not duplicated here — the card routes to the
//     document view, which owns the capability and staleness rules

import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageLanding, dataDocsOf, entryPageOf } from "../src/ui/page-landing";
import { parseMapResponse, parseWorkspaceMapFacts } from "../src/workspaces/workspace-map-store";
import type { MapDoc } from "../src/workspaces/workspace-map-store";

const WS = "01WSPAGEAAAAAAAAAAAAAAAAAA";

function doc(path: string): MapDoc {
  return { path, title: path, summary: "", summarySource: "none", headingCount: 0 };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const docs = [doc("index.html"), doc("data.json"), doc("notes/deep.json")];

afterEach(cleanup);

describe("entry page and data documents", () => {
  it("prefers index.html, accepts a lone root .html, and refuses to guess between two", () => {
    expect(entryPageOf(docs)).toBe("index.html");
    expect(entryPageOf([doc("cost-model.html"), doc("a.md")])).toBe("cost-model.html");
    expect(entryPageOf([doc("a.html"), doc("b.html")])).toBeNull();
    expect(entryPageOf([doc("pages/index.html")])).toBeNull();
  });

  it("counts only ROOT-level .json as data documents", () => {
    expect(dataDocsOf(docs).map((d) => d.path)).toEqual(["data.json"]);
  });
});

describe("PageLanding", () => {
  const request = vi.fn(async (path: string) =>
    path.includes("doc-frame-token") ? json({ url: "/doc-frame/tok" }) : json({ content: "", markers: [], versionId: "v1" })
  );

  // Issue #408: a prototype index page links to its sibling boards; the link
  // arrives as a validated `navigate` bridge message and opens through the
  // same door as the aside's own buttons. The landing has no heading surface
  // for the target, so a `section` is deliberately dropped here (the contract
  // says so) — the assertion below pins that. Wrong window → nothing.
  it("opens a document the entry page navigates to, and only from the frame itself", async () => {
    const onOpenDoc = vi.fn();
    render(
      <PageLanding
        ws={WS}
        kind="prototype"
        entryPath="index.html"
        docs={docs}
        request={request as never}
        onOpenDoc={onOpenDoc}
      />
    );
    const frame = document.querySelector("[data-dm-html-doc-frame] iframe") as HTMLIFrameElement;
    await waitFor(() => expect(frame.getAttribute("src")).toBe("/doc-frame/tok"));

    const post = async (data: unknown, source: Window | null) => {
      await act(async () => {
        window.dispatchEvent(new MessageEvent("message", { data, source, origin: "null" } as MessageEventInit));
      });
    };
    await post({ dm: "navigate", doc: "boards/checkout.html" }, window);
    await post({ dm: "navigate", doc: "../outside.html" }, frame.contentWindow);
    expect(onOpenDoc).not.toHaveBeenCalled();

    await post({ dm: "navigate", doc: "boards/checkout.html", section: "flow" }, frame.contentWindow);
    expect(onOpenDoc).toHaveBeenCalledTimes(1);
    expect(onOpenDoc).toHaveBeenCalledWith("boards/checkout.html");
  });

  it("renders the entry page full-bleed with its data documents beside it", async () => {
    render(
      <PageLanding
        ws={WS}
        kind="dashboard"
        entryPath="index.html"
        docs={docs}
        request={request as never}
        onOpenDoc={vi.fn()}
      />
    );
    const frame = document.querySelector("[data-dm-html-doc-frame]");
    expect(frame?.className).toContain("flex-1");
    expect(screen.getByRole("complementary", { name: "Data documents" })).toBeTruthy();
    expect(screen.getByText("data.json")).toBeTruthy();
    // A dashboard has no sign-off card — that is the prototype's lead.
    expect(document.querySelector("[data-dm-prototype-signoff]")).toBeNull();
  });

  it("says a dashboard with no data documents has none, without claiming it is wrong", () => {
    render(
      <PageLanding
        ws={WS}
        kind="dashboard"
        entryPath="index.html"
        docs={[doc("index.html")]}
        request={request as never}
        onOpenDoc={vi.fn()}
      />
    );
    expect(screen.getByText(/None yet/)).toBeTruthy();
  });
});

describe("PageLanding — a prototype's sign-off record", () => {
  function renderPrototype(reader: (path: string) => Promise<Response>) {
    return render(
      <PageLanding
        ws={WS}
        kind="prototype"
        entryPath="index.html"
        docs={[doc("index.html")]}
        request={((path: string) =>
          path.includes("doc-frame-token") ? json({ url: "/doc-frame/tok" }) : reader(path)) as never}
        onOpenDoc={vi.fn()}
      />
    );
  }

  it("reports a standing approval on the current text", async () => {
    renderPrototype(async () =>
      json({
        content: "<p>x</p>",
        versionId: "v1",
        contentHash: "sha256:same",
        markers: [
          {
            type: "approval",
            id: "c-1",
            author: "Sasha",
            principalId: "user-sasha",
            principalKind: "user",
            timestamp: "2026-09-12T10:00:00.000Z",
            status: "open",
            replies: [],
            spliceByteOffset: 0,
            payload: { decision: "approved", contentHash: "sha256:same", versionId: "v1" },
          },
        ],
      })
    );
    await waitFor(() =>
      expect(document.querySelector('[data-dm-prototype-signoff="approved"]')).toBeTruthy()
    );
    expect(screen.getByText("✓ Approved")).toBeTruthy();
  });

  // Issue #276 D3/I6: one standing decision per reviewer. The landing reads the
  // file, and files in the wild carry a reviewer's superseded decision beside
  // their current one — the collapse happens HERE, not only on write.
  const decision = (id: string, decision: string, timestamp: string): Record<string, unknown> => ({
    type: "approval",
    id,
    author: "Elena",
    principalId: "user-elena",
    principalKind: "user",
    timestamp,
    status: "open",
    replies: [],
    spliceByteOffset: 0,
    payload: { decision, contentHash: "sha256:same", versionId: "v1" },
  });

  it("reads one reviewer's LATER approval as their position, not the changes they had asked for", async () => {
    renderPrototype(async () =>
      json({
        content: "<p>x</p>",
        versionId: "v1",
        contentHash: "sha256:same",
        markers: [
          decision("c-old", "changes_requested", "2026-09-12T10:00:00.000Z"),
          decision("c-new", "approved", "2026-09-13T10:00:00.000Z"),
        ],
      })
    );
    await waitFor(() => expect(document.querySelector('[data-dm-prototype-signoff="approved"]')).toBeTruthy());
  });

  it("does NOT read a superseded approval as standing once the same reviewer asked for changes", async () => {
    renderPrototype(async () =>
      json({
        content: "<p>x</p>",
        versionId: "v1",
        contentHash: "sha256:same",
        markers: [
          decision("c-old", "approved", "2026-09-12T10:00:00.000Z"),
          decision("c-new", "changes_requested", "2026-09-13T10:00:00.000Z"),
        ],
      })
    );
    // The reassuring-direction lie (#211): before the collapse this card read
    // Elena's retired approval and said "✓ Approved" over her open objection.
    await waitFor(() => expect(screen.getByText("Not signed off")).toBeTruthy());
    expect(screen.queryByText("✓ Approved")).toBeNull();
  });

  // Issue #887 spec D10 ("an author must approve"): a Reviewer-seat approval
  // is recorded, but the prototype is not approved until an author approves.
  const stamped = (id: string, author: string, principalId: string, seat?: "reviewer"): Record<string, unknown> => ({
    type: "approval",
    id,
    author,
    principalId,
    principalKind: "user",
    timestamp: "2026-09-12T10:00:00.000Z",
    status: "open",
    replies: [],
    spliceByteOffset: 0,
    payload: {
      decision: "approved",
      contentHash: "sha256:same",
      versionId: "v1",
      ...(seat !== undefined ? { seat } : {}),
    },
  });

  it("reads a reviewer-only approval as Awaiting author, never Approved", async () => {
    renderPrototype(async () =>
      json({
        content: "<p>x</p>",
        versionId: "v1",
        contentHash: "sha256:same",
        markers: [stamped("c-raj", "Raj", "user-raj", "reviewer")],
      })
    );
    await waitFor(() =>
      expect(document.querySelector('[data-dm-prototype-signoff="awaiting_author"]')).toBeTruthy()
    );
    expect(screen.getByText("Awaiting author")).toBeTruthy();
    expect(screen.queryByText("✓ Approved")).toBeNull();
  });

  it("reads an author's approval beside a reviewer's as Approved", async () => {
    renderPrototype(async () =>
      json({
        content: "<p>x</p>",
        versionId: "v1",
        contentHash: "sha256:same",
        markers: [stamped("c-raj", "Raj", "user-raj", "reviewer"), stamped("c-sasha", "Sasha", "user-sasha")],
      })
    );
    await waitFor(() => expect(document.querySelector('[data-dm-prototype-signoff="approved"]')).toBeTruthy());
  });

  it("counts open sign-off requests as Pending", async () => {
    renderPrototype(async () =>
      json({
        content: "",
        versionId: "v1",
        contentHash: "sha256:a",
        markers: [
          {
            type: "approval_request",
            id: "c-2",
            author: "Claude",
            principalKind: "agent",
            timestamp: "2026-09-12T10:00:00.000Z",
            status: "open",
            replies: [],
            spliceByteOffset: 0,
            payload: { contentHash: "sha256:a", versionId: "v1" },
          },
        ],
      })
    );
    await waitFor(() => expect(screen.getByText("○ Pending")).toBeTruthy());
  });

  it("says UNKNOWN when the page can't be read — never 'not signed off'", async () => {
    renderPrototype(async () => json({ code: "not_found", message: "gone" }, 404));
    await waitFor(() =>
      expect(document.querySelector('[data-dm-prototype-signoff="unknown"]')).toBeTruthy()
    );
    expect(screen.getByText("Unknown")).toBeTruthy();
    expect(screen.queryByText("Not signed off")).toBeNull();
  });

  it("routes the decision to the document view rather than duplicating the controls", async () => {
    renderPrototype(async () => json({ content: "", markers: [], versionId: "v1", contentHash: "" }));
    await waitFor(() => expect(screen.getByText("Not signed off")).toBeTruthy());
    expect(screen.getAllByRole("button", { name: "Open index.html" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });
});

describe("workspace map facts parse", () => {
  const base = { scope: "", kind: "directory", depth: 1, format: "json", docCount: 1 };
  const directory = { path: "", docCount: 1, directoryCount: 0, docs: [], directories: [], expanded: true };

  it("carries kind, looksLike, links and the skill catalog off the wire", () => {
    const parsed = parseMapResponse({
      ...base,
      directory,
      facts: {
        kind: "skill",
        looksLike: "skill",
        links: [{ ws: "01P", relation: "part_of", direction: "parent", name: "Docs", kind: "project", consented: true, reachable: false, readOnly: true }],
        skill: { name: "draftmesh", description: "d", ok: true, problems: [] },
      },
    });
    expect(parsed?.facts?.kind).toBe("skill");
    expect(parsed?.facts?.links).toEqual([
      { ws: "01P", relation: "part_of", direction: "parent", name: "Docs", kind: "project", consented: true, reachable: false, readOnly: true },
    ]);
    expect(parsed?.facts?.skill?.name).toBe("draftmesh");
  });

  it("drops a malformed facts block rather than rejecting the whole map", () => {
    const parsed = parseMapResponse({ ...base, directory, facts: { kind: "wat", links: [] } });
    expect(parsed).not.toBeNull();
    expect(parsed?.facts).toBeUndefined();
  });

  it("carries no facts at all from a pre-#257 host", () => {
    expect(parseMapResponse({ ...base, directory })?.facts).toBeUndefined();
  });

  it("drops one malformed edge but keeps the rest", () => {
    const facts = parseWorkspaceMapFacts({
      kind: null,
      links: [{ ws: "01A", relation: "related", direction: "parent" }, { ws: "01B", relation: "part_of", direction: "child" }],
    });
    expect(facts?.links.map((l) => l.ws)).toEqual(["01B"]);
  });

  it("accepts only peer direction for a related edge", () => {
    const facts = parseWorkspaceMapFacts({
      kind: null,
      links: [
        { ws: "01A", relation: "related", direction: "peer", name: "Docs" },
        { ws: "01B", relation: "related", direction: "child" },
        { ws: "01C", relation: "part_of", direction: "peer" },
      ],
    });
    expect(facts?.links).toEqual([
      { ws: "01A", relation: "related", direction: "peer", name: "Docs" },
    ]);
  });
});
