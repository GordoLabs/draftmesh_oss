// @vitest-environment jsdom
//
// Reviewer status — the client half (issue #209 D2/D3): the row parser's
// tolerance and refusals, the fetch's silent degradation (501 / 404 / junk /
// transport), and the hook's refetch-on-revision behaviour with the previous
// page kept up while a refetch is in flight.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  fetchReviewerStatus,
  parseReviewerRow,
  parseReviewerStatusPage,
  reviewersPath,
  useReviewerStatus,
} from "../src/workspaces/reviewer-status";

afterEach(cleanup);

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: "p:01RAJ",
    kind: "person",
    name: "Raj",
    principalId: "01RAJ",
    email: "raj@example.com",
    reach: ["direct", { group: "Legal" }],
    capability: "comment",
    invitedAt: "2026-09-01T00:00:00.000Z",
    request: null,
    opened: null,
    commented: null,
    decided: null,
    status: "invited",
    resolvable: true,
    ...over,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("reviewersPath", () => {
  it("encodes each path segment separately so slashes survive", () => {
    expect(reviewersPath("ws 1", "a b/c#d.md")).toBe(
      "/v1/workspaces/ws%201/docs/a%20b/c%23d.md/reviewers"
    );
  });
});

describe("parseReviewerRow", () => {
  it("accepts a full row, including every sub-object", () => {
    const parsed = parseReviewerRow(
      row({
        request: { markerId: "r1", requestedAt: null, requestedBy: "Dana", open: true },
        opened: { firstAt: "2026-09-02T00:00:00.000Z", lastAt: "2026-09-03T00:00:00.000Z", count: 2 },
        commented: { count: 3, lastAt: null },
        decided: { decision: "approved", at: "2026-09-04T00:00:00.000Z", versionId: "v3", stale: true },
        status: "decided",
      })
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.reach).toEqual(["direct", { group: "Legal" }]);
    expect(parsed?.request?.open).toBe(true);
    expect(parsed?.opened?.count).toBe(2);
    expect(parsed?.commented?.lastAt).toBeNull();
    expect(parsed?.decided?.stale).toBe(true);
    expect(parsed?.resolvable).toBe(true);
  });

  it("refuses a row with an unknown status, kind, or a malformed sub-object", () => {
    expect(parseReviewerRow(row({ status: "lurking" }))).toBeNull();
    expect(parseReviewerRow(row({ kind: "robot" }))).toBeNull();
    expect(parseReviewerRow(row({ name: "" }))).toBeNull();
    expect(parseReviewerRow(row({ decided: { decision: "maybe" } }))).toBeNull();
    expect(parseReviewerRow(row({ opened: { firstAt: 1 } }))).toBeNull();
    expect(parseReviewerRow(row({ kind: "guest_link" }))).toBeNull();
  });

  it("drops an unrecognized reach entry rather than the row; resolvable defaults true", () => {
    const parsed = parseReviewerRow(row({ reach: ["direct", "teleport", { group: "" }], resolvable: undefined }));
    expect(parsed?.reach).toEqual(["direct"]);
    expect(parsed?.resolvable).toBe(true);
    expect(parseReviewerRow(row({ resolvable: false }))?.resolvable).toBe(false);
  });
});

describe("parseReviewerStatusPage", () => {
  it("keeps well-formed rows, drops malformed ones, requires the hash", () => {
    const page = parseReviewerStatusPage({
      reviewers: [row(), row({ status: "nope" })],
      contentHash: "sha256:x",
      versionId: "abc",
    });
    expect(page?.reviewers).toHaveLength(1);
    expect(page?.versionId).toBe("abc");
    expect(parseReviewerStatusPage({ reviewers: [], versionId: null })).toBeNull();
    expect(parseReviewerStatusPage({ reviewers: [], contentHash: "h", versionId: null })?.versionId).toBeNull();
  });
});

describe("parseReviewerStatusPage — accountKnown (#944 D5)", () => {
  it("carries an explicit accountKnown:false and nothing else", () => {
    const page = parseReviewerStatusPage({
      reviewers: [row({ accountKnown: false }), row({ accountKnown: true }), row()],
      contentHash: "h",
      versionId: "v",
    });
    expect(page?.reviewers[0]?.accountKnown).toBe(false);
    expect("accountKnown" in page!.reviewers[1]!).toBe(false);
    expect("accountKnown" in page!.reviewers[2]!).toBe(false);
  });
});

describe("fetchReviewerStatus", () => {
  it("returns the page on 200 and null on 501, 404, junk, or a transport failure", async () => {
    const ok = vi.fn(async () =>
      jsonResponse({ reviewers: [row()], contentHash: "h", versionId: "v" })
    );
    expect((await fetchReviewerStatus(ok, "ws", "a.md", new AbortController().signal))?.reviewers).toHaveLength(1);
    expect(ok).toHaveBeenCalledWith(reviewersPath("ws", "a.md"), expect.objectContaining({ cache: "no-store" }));

    const unavailable = vi.fn(async () => jsonResponse({ error: "feature_unavailable" }, 501));
    expect(await fetchReviewerStatus(unavailable, "ws", "a.md", new AbortController().signal)).toBeNull();
    const notFound = vi.fn(async () => jsonResponse({ error: "not_found" }, 404));
    expect(await fetchReviewerStatus(notFound, "ws", "a.md", new AbortController().signal)).toBeNull();
    const junk = vi.fn(async () => new Response("<html>", { status: 200 }));
    expect(await fetchReviewerStatus(junk, "ws", "a.md", new AbortController().signal)).toBeNull();
    const down = vi.fn(async () => {
      throw new TypeError("network down");
    });
    expect(await fetchReviewerStatus(down, "ws", "a.md", new AbortController().signal)).toBeNull();
  });
});

describe("useReviewerStatus", () => {
  it("loads, refetches when the revision changes, and keeps the previous page up meanwhile", async () => {
    let resolveSecond: ((r: Response) => void) | null = null;
    let calls = 0;
    const request = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ reviewers: [row()], contentHash: "h1", versionId: "v1" });
      }
      return new Promise<Response>((resolve) => {
        resolveSecond = resolve;
      });
    });
    const { result, rerender } = renderHook(
      (props: { revision: string }) =>
        useReviewerStatus({ request, ws: "ws", path: "a.md", revision: props.revision, enabled: true }),
      { initialProps: { revision: "v1:0" } }
    );
    await waitFor(() => expect(result.current.status).toBe("loaded"));

    rerender({ revision: "v2:0" });
    await waitFor(() => expect(result.current.status).toBe("loading"));
    // The previous page is still available while the refetch is in flight.
    expect(result.current.status === "loading" && result.current.previous?.reviewers).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecond?.(
        jsonResponse({ reviewers: [row(), row({ key: "p:2", name: "Priya" })], contentHash: "h2", versionId: "v2" })
      );
    });
    await waitFor(() => expect(result.current.status).toBe("loaded"));
    expect(result.current.status === "loaded" && result.current.page.reviewers).toHaveLength(2);
  });

  it("lands as unavailable on 501 and stays idle when disabled or without a document", async () => {
    const request = vi.fn(async () => jsonResponse({ error: "feature_unavailable" }, 501));
    const { result } = renderHook(() =>
      useReviewerStatus({ request, ws: "ws", path: "a.md", revision: "x", enabled: true })
    );
    await waitFor(() => expect(result.current.status).toBe("unavailable"));

    const disabled = renderHook(() =>
      useReviewerStatus({ request, ws: "ws", path: "a.md", revision: "x", enabled: false })
    );
    expect(disabled.result.current.status).toBe("idle");
    const noDoc = renderHook(() =>
      useReviewerStatus({ request, ws: null, path: null, revision: "x", enabled: true })
    );
    expect(noDoc.result.current.status).toBe("idle");
    expect(request).toHaveBeenCalledTimes(1);
  });
});
