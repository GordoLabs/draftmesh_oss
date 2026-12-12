// @vitest-environment jsdom
//
// The sandboxed HTML doc-frame component and its message guard.
//
// Two invariants dominate this file:
//   • `sandbox` is exactly "allow-scripts". Adding `allow-same-origin` would
//     hand a workspace document's own scripts the host origin — the daemon
//     token, the DOM, everything. It is the single most consequential attribute
//     in the app.
//   • the frame is a SNAPSHOT. Marker writes splice invisible HTML comments;
//     reloading on those would destroy whatever state the document's scripts
//     hold, so only a doc switch, an explicit Refresh, or a new `request`
//     capability may change `src` — and every re-mint must notify the parent,
//     whose per-frame bookkeeping would otherwise describe a frame that no
//     longer exists.

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef } from "react";
import { HtmlDocFrame, htmlRenderEquivalent, parseDocFrameEvent } from "../src/ui/html-doc-frame";
import type { DaemonRequest } from "../src/connection/connection-store";

afterEach(cleanup);

function mintResponse(token: string): Response {
  return new Response(JSON.stringify({ token, url: `/doc-frame/${token}` }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** A request stub that mints a distinct token per call, recording every call. */
function mintingRequest(
  prefix = "tok"
): { request: DaemonRequest; calls: { path: string; body: unknown }[] } {
  const calls: { path: string; body: unknown }[] = [];
  const request: DaemonRequest = async (path, init) => {
    calls.push({ path, body: init?.body != null ? JSON.parse(init.body) : null });
    return mintResponse(`${prefix}-${calls.length}`);
  };
  return { request, calls };
}

function frameEl(): HTMLIFrameElement {
  const el = document.querySelector("[data-dm-html-doc-frame] iframe");
  expect(el).not.toBeNull();
  return el as HTMLIFrameElement;
}

function renderFrame(
  over: Partial<Parameters<typeof HtmlDocFrame>[0]> & { request: DaemonRequest }
) {
  const ref = createRef<HTMLIFrameElement | null>() as { current: HTMLIFrameElement | null };
  return render(
    <HtmlDocFrame
      ws="01WSFRAME"
      path="page.html"
      frameRef={ref}
      stale={false}
      onRefresh={() => {}}
      {...over}
    />
  );
}

describe("HtmlDocFrame", () => {
  it("mints a single-use token on mount and loads the returned url", async () => {
    const { request, calls } = mintingRequest();
    renderFrame({ request });

    await waitFor(() => {
      expect(frameEl().getAttribute("src")).toBe("/doc-frame/tok-1");
    });
    expect(calls).toEqual([
      { path: "/v1/workspaces/01WSFRAME/doc-frame-token", body: { path: "page.html" } },
    ]);
  });

  it("sandboxes the frame with allow-scripts ONLY — never allow-same-origin", async () => {
    const { request } = mintingRequest();
    renderFrame({ request });

    await waitFor(() => {
      expect(frameEl().getAttribute("src")).not.toBeNull();
    });
    // Exact-match, not `.includes("allow-scripts")`: the point is what is
    // ABSENT, and a substring assertion would pass for the catastrophic value.
    expect(frameEl().getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("re-mints a fresh token when Refresh is pressed (tokens are single-use)", async () => {
    const { request, calls } = mintingRequest();
    const onRefresh = vi.fn();
    renderFrame({ request, onRefresh });

    await waitFor(() => expect(frameEl().getAttribute("src")).toBe("/doc-frame/tok-1"));

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    });

    await waitFor(() => expect(frameEl().getAttribute("src")).toBe("/doc-frame/tok-2"));
    expect(calls).toHaveLength(2);
    // The parent must get the chance to re-baseline its staleness bookkeeping.
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("mints a new token when the document changes", async () => {
    const { request, calls } = mintingRequest();
    const onRefresh = vi.fn();
    const { rerender } = renderFrame({ request, onRefresh });
    await waitFor(() => expect(frameEl().getAttribute("src")).toBe("/doc-frame/tok-1"));

    await act(async () => {
      rerender(
        <HtmlDocFrame
          ws="01WSFRAME"
          path="other.html"
          request={request}
          frameRef={{ current: null }}
          stale={false}
          onRefresh={onRefresh}
        />
      );
    });

    await waitFor(() => expect(frameEl().getAttribute("src")).toBe("/doc-frame/tok-2"));
    expect(calls[1]).toEqual({
      path: "/v1/workspaces/01WSFRAME/doc-frame-token",
      body: { path: "other.html" },
    });
    // Every re-mint notifies — the old frame's bookkeeping is dead either way.
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  // Regression (found reviewing #132, pre-existing): a `request` identity
  // change re-ran the mint effect and reloaded the frame, but only the
  // Refresh/Retry click path told the parent — its per-frame bookkeeping
  // (staleness baseline, live selection) survived into the successor frame,
  // describing one that no longer existed. Today's call sites never actually
  // swap `request` under a mounted frame (a reconnect remounts the subtree),
  // so this pins the component's own contract: EVERY re-mint notifies, and
  // call sites stay free to change how connections recover.
  it("notifies the parent when a request identity change re-mints the frame", async () => {
    const first = mintingRequest("first");
    const onRefresh = vi.fn();
    const { rerender } = renderFrame({ request: first.request, onRefresh });
    await waitFor(() => expect(frameEl().getAttribute("src")).toBe("/doc-frame/first-1"));
    // The initial mount is not a re-mint — nothing to reset yet.
    expect(onRefresh).not.toHaveBeenCalled();

    const second = mintingRequest("second");
    await act(async () => {
      rerender(
        <HtmlDocFrame
          ws="01WSFRAME"
          path="page.html"
          request={second.request}
          frameRef={{ current: null }}
          stale={false}
          onRefresh={onRefresh}
        />
      );
    });

    await waitFor(() => expect(frameEl().getAttribute("src")).toBe("/doc-frame/second-1"));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it("does NOT change src when only the stale flag flips (adoption must not reload)", async () => {
    const { request, calls } = mintingRequest();
    const onRefresh = vi.fn();
    const { rerender } = renderFrame({ request, onRefresh });
    await waitFor(() => expect(frameEl().getAttribute("src")).toBe("/doc-frame/tok-1"));

    await act(async () => {
      rerender(
        <HtmlDocFrame
          ws="01WSFRAME"
          path="page.html"
          request={request}
          frameRef={{ current: null }}
          stale
          // A deliberately NEW callback identity: the parent rebuilds
          // `onRefresh` on every content change, so if its identity were a
          // mint-effect dep this rerender would reload the frame.
          onRefresh={() => onRefresh()}
        />
      );
    });

    expect(frameEl().getAttribute("src")).toBe("/doc-frame/tok-1");
    expect(calls).toHaveLength(1);
    expect(onRefresh).not.toHaveBeenCalled();
    expect(screen.getByText(/Rendered view may be stale/)).toBeTruthy();
  });

  it("shows an inline error with a Retry that re-mints, when the mint fails", async () => {
    let attempt = 0;
    const request: DaemonRequest = async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(
          JSON.stringify({
            code: "not_found",
            action: "not_found",
            message: "Document not found",
            retryable: false,
          }),
          { status: 404, headers: { "content-type": "application/json" } }
        );
      }
      return mintResponse("tok-after-retry");
    };
    renderFrame({ request });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent ?? "").toContain("Document not found");
    // No frame is loaded while the error stands in.
    expect(document.querySelector("[data-dm-html-doc-frame] iframe")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    });

    await waitFor(() => expect(frameEl().getAttribute("src")).toBe("/doc-frame/tok-after-retry"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refuses a mint body whose url is not a /doc-frame/ path", async () => {
    const request: DaemonRequest = async () =>
      new Response(JSON.stringify({ token: "t", url: "https://evil.example/steal" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    renderFrame({ request });

    expect((await screen.findByRole("alert")).textContent ?? "").toContain("Couldn't load");
  });
});

// ---------------------------------------------------------------------------
// Message guard
// ---------------------------------------------------------------------------

describe("parseDocFrameEvent", () => {
  const expected = { name: "the-frame-window" } as unknown as Window;
  const other = { name: "some-other-window" } as unknown as Window;
  const selection = {
    dm: "selection",
    text: "ship by Q3",
    before: "we ",
    after: " ok",
    rect: { top: 1, left: 2, width: 3, height: 4 },
  };

  it("accepts a well-formed selection from the frame's own contentWindow", () => {
    expect(parseDocFrameEvent({ data: selection, source: expected }, expected)).toEqual(selection);
  });

  it("accepts selection-cleared", () => {
    expect(
      parseDocFrameEvent({ data: { dm: "selection-cleared" }, source: expected }, expected)
    ).toEqual({ dm: "selection-cleared" });
  });

  it("rejects a message from any other window", () => {
    expect(parseDocFrameEvent({ data: selection, source: other }, expected)).toBeNull();
  });

  it("rejects everything when there is no frame to compare against", () => {
    expect(parseDocFrameEvent({ data: selection, source: expected }, null)).toBeNull();
  });

  it("accepts regardless of origin — the frame's origin is ALWAYS opaque", () => {
    // The guard this pins is the one an origin check would break: a sandboxed
    // frame posts with origin "null", so filtering on origin drops every real
    // message and commenting silently never works.
    const evt = { data: selection, source: expected, origin: "null" };
    expect(parseDocFrameEvent(evt as unknown as MessageEvent, expected)).toEqual(selection);
  });

  it("rejects malformed payloads", () => {
    for (const data of [
      null,
      "selection",
      { dm: "nope" },
      { ...selection, text: 42 },
      { ...selection, rect: null },
      { ...selection, rect: { top: 1, left: 2, width: 3 } },
    ]) {
      expect(parseDocFrameEvent({ data, source: expected }, expected)).toBeNull();
    }
  });

  // The framed document's own scripts can post whatever they like — the frame
  // IS the expected source, so the window check cannot discriminate. Bound the
  // fields at the trust boundary instead.
  it("truncates an oversize selection text rather than dropping the message", () => {
    const data = { ...selection, text: "x".repeat(10_050) };
    const parsed = parseDocFrameEvent({ data, source: expected }, expected);

    // A genuinely huge selection is a real thing a user can make — the comment
    // must still be possible, just with a bounded quote.
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({ dm: "selection" });
    expect((parsed as { text: string }).text.length).toBe(10_000);
  });

  it("rejects fabricated oversize before/after context outright", () => {
    // The bridge sends at most 64 chars of each; 256+ is not a big selection.
    expect(
      parseDocFrameEvent({ data: { ...selection, before: "b".repeat(257) }, source: expected }, expected)
    ).toBeNull();
    expect(
      parseDocFrameEvent({ data: { ...selection, after: "a".repeat(257) }, source: expected }, expected)
    ).toBeNull();
    // …and the boundary itself still passes.
    expect(
      parseDocFrameEvent({ data: { ...selection, before: "b".repeat(256) }, source: expected }, expected)
    ).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Rendered equivalence
// ---------------------------------------------------------------------------

// Issue #408. A `navigate` message is the one bridge message acted on
// directly (it opens a document the viewer could open from the tree anyway),
// so its path is what the trust boundary has to hold: safe, listable, and never
// a URL. There is no workspace field — the host binds the path to the frame's
// own workspace, so "another workspace" is unreachable by construction.
describe("parseDocFrameEvent — navigate", () => {
  const expected = { name: "the-frame-window" } as unknown as Window;
  const other = { name: "some-other-window" } as unknown as Window;
  const parse = (data: unknown, source: Window = expected) =>
    parseDocFrameEvent({ data, source }, expected);

  it("accepts a workspace-relative document path, with or without a section", () => {
    expect(parse({ dm: "navigate", doc: "design/boards/checkout.html" })).toEqual({
      dm: "navigate",
      doc: "design/boards/checkout.html",
    });
    expect(parse({ dm: "navigate", doc: "specs/plan.md", section: "goals" })).toEqual({
      dm: "navigate",
      doc: "specs/plan.md",
      section: "goals",
    });
    // An empty section is "no section", not a malformed message.
    expect(parse({ dm: "navigate", doc: "a.json", section: "" })).toEqual({
      dm: "navigate",
      doc: "a.json",
    });
  });

  it("drops a path that climbs, is absolute, or is a URL", () => {
    for (const doc of [
      "../elsewhere/x.html",
      "design/../../x.html",
      "/etc/passwd.md",
      "\\\\share/x.md",
      "C:\\x.md",
      "https://evil.example/x.html",
      "//evil.example/x.html",
      "javascript:alert(1)",
      "a\u0000b.md",
      ".git/config.md",
    ]) {
      expect(parse({ dm: "navigate", doc })).toBeNull();
    }
  });

  // Issue #1494: a document stored under a name git reads as `.git` behind
  // an invisible code point predates the rule that refuses it, and still
  // opens; a link to it navigates. The plain spellings never do.
  it("navigates to a document stored under a name #1494 refuses, never a plain .git one (#1494)", () => {
    expect(parse({ dm: "navigate", doc: "\u200C.git/notes.md" })).toEqual({
      dm: "navigate",
      doc: "\u200C.git/notes.md",
    });
    for (const doc of [".git/notes.md", "git~1/notes.md", "GIT~1/notes.md"]) {
      expect(parse({ dm: "navigate", doc }), doc).toBeNull();
    }
  });

  it("drops a path the app would not list as a document", () => {
    for (const doc of ["shots/a.png", "notes.txt", "archive.zip", "folder/", "board"]) {
      expect(parse({ dm: "navigate", doc })).toBeNull();
    }
  });

  it("drops malformed and oversize payloads whole", () => {
    expect(parse({ dm: "navigate" })).toBeNull();
    expect(parse({ dm: "navigate", doc: "" })).toBeNull();
    expect(parse({ dm: "navigate", doc: 42 })).toBeNull();
    expect(parse({ dm: "navigate", doc: `${"a/".repeat(300)}x.md` })).toBeNull();
    expect(parse({ dm: "navigate", doc: "a.md", section: 7 })).toBeNull();
    expect(parse({ dm: "navigate", doc: "a.md", section: "s".repeat(300) })).toBeNull();
  });

  it("rejects a navigate from any other window", () => {
    expect(parse({ dm: "navigate", doc: "a.md" }, other)).toBeNull();
  });
});

describe("htmlRenderEquivalent", () => {
  it("treats a doc that only gained a marker comment as unchanged", () => {
    const before = "<p>ship by Q3</p>\n";
    const after = '<p>ship by Q3</p>\n<!-- @draftmesh{"id":"c1","type":"comment"} -->\n';
    expect(htmlRenderEquivalent(before)).toBe(htmlRenderEquivalent(after).replace(/\n$/, ""));
  });

  it("keeps a real source edit visible, and never strips an author's own comment", () => {
    expect(htmlRenderEquivalent("<p>a</p>")).not.toBe(htmlRenderEquivalent("<p>b</p>"));
    expect(htmlRenderEquivalent("<!-- authored note -->x")).toBe("<!-- authored note -->x");
    // A `<!--` inside a script string must not eat the rest of the document.
    const withScript = '<script>var s = "<!--";</script><p>tail</p>';
    expect(htmlRenderEquivalent(withScript)).toBe(withScript);
  });
});
