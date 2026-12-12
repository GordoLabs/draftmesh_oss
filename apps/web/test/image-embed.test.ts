// @vitest-environment node
// Issue #478 (spec phone-image-upload-design D5/D6): embedImage — the phone's
// call to the daemon's embed-image verb. Pure module tests, no DOM.

import { describe, expect, it } from "vitest";
import type { DaemonRequest } from "../src/connection/connection-store";
import { embedImage, embedImagePath, rebaseEmbedAnchor } from "../src/workspaces/image-embed";

const WS = "01WSEMBED0000000000000000";
const DOC = "notes/trip report.md";

interface Call {
  path: string;
  method: string | undefined;
  body: unknown;
}

function stub(respond: () => Response | Promise<Response>): { request: DaemonRequest; calls: Call[] } {
  const calls: Call[] = [];
  const request: DaemonRequest = async (path, init) => {
    calls.push({
      path,
      method: init?.method,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return respond();
  };
  return { request, calls };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const BASE_ARGS = { ws: WS, docPath: DOC, src: "images/img_1234.jpg", alt: "img_1234", baseVersionId: "V-1" };

describe("embedImage", () => {
  it("POSTs the parts to the doc's embed-image route and returns the new version on 200", async () => {
    const { request, calls } = stub(() => json(200, { versionId: "V-2" }));
    const result = await embedImage({ request, ...BASE_ARGS });
    expect(result).toEqual({ ok: true, versionId: "V-2" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.path).toBe(embedImagePath(WS, DOC));
    expect(calls[0]!.path.endsWith("/embed-image")).toBe(true);
    expect(calls[0]!.path).toContain(`/v1/workspaces/${WS}/docs/`);
    // No `after` key at all for the end-of-document entry.
    expect(calls[0]!.body).toEqual({ baseVersionId: "V-1", src: "images/img_1234.jpg", alt: "img_1234" });
  });

  it("sends `after` as the anchor hint's quote and offset", async () => {
    const { request, calls } = stub(() => json(200, { versionId: "V-2" }));
    await embedImage({ request, ...BASE_ARGS, after: { quote: "the lake", spliceByteOffset: 42 } });
    expect(calls[0]!.body).toEqual({
      baseVersionId: "V-1",
      src: "images/img_1234.jpg",
      alt: "img_1234",
      after: { quote: "the lake", spliceByteOffset: 42 },
    });
  });

  it("returns a 412 envelope as ok:false with its status, code and message", async () => {
    const { request } = stub(() =>
      json(412, { code: "precondition_failed", message: "The document changed since you read it." })
    );
    expect(await embedImage({ request, ...BASE_ARGS })).toEqual({
      ok: false,
      status: 412,
      code: "precondition_failed",
      message: "The document changed since you read it.",
    });
  });

  it("keeps a code this client's contracts may not know yet (409 anchor_not_found)", async () => {
    const { request } = stub(() =>
      json(409, { code: "anchor_not_found", message: "The selected passage could not be found." })
    );
    expect(await embedImage({ request, ...BASE_ARGS })).toEqual({
      ok: false,
      status: 409,
      code: "anchor_not_found",
      message: "The selected passage could not be found.",
    });
  });

  it("prefers the envelope's detail on a 403", async () => {
    const { request } = stub(() =>
      json(403, { code: "forbidden", message: "Forbidden", detail: "You need edit access to add a photo." })
    );
    expect(await embedImage({ request, ...BASE_ARGS })).toEqual({
      ok: false,
      status: 403,
      code: "forbidden",
      message: "You need edit access to add a photo.",
    });
  });

  it("never throws on a network error — status 0", async () => {
    const request: DaemonRequest = async () => {
      throw new TypeError("Failed to fetch");
    };
    const result = await embedImage({ request, ...BASE_ARGS });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.status).toBe(0);
    expect(result.message).toMatch(/reach DraftMesh/);
  });

  it("treats a 200 without a versionId, or a non-JSON error, as unexpected", async () => {
    const empty = await embedImage({ request: stub(() => json(200, {})).request, ...BASE_ARGS });
    expect(empty).toEqual({ ok: false, status: 200, message: "DraftMesh returned an unexpected response." });
    const html = await embedImage({
      request: stub(() => new Response("<html>bad gateway</html>", { status: 502 })).request,
      ...BASE_ARGS,
    });
    expect(html).toEqual({ ok: false, status: 502, message: "DraftMesh returned an unexpected response." });
  });
});

describe("rebaseEmbedAnchor — the anchor re-derived against fresh content (F1)", () => {
  const QUOTE = "Same words.";

  it("keeps the anchor when the quote is still exactly at its offset and is the only copy", () => {
    const fresh = "Other words.\n\nSame words.\n";
    const anchor = { quote: QUOTE, spliceByteOffset: fresh.indexOf(QUOTE) };
    expect(rebaseEmbedAnchor(anchor, fresh)).toBe(anchor);
  });

  it("refuses (null) a repeated passage even when a copy is still at its offset — the content changed", () => {
    const fresh = "Same words.\n\nMiddle.\n\nSame words.\n";
    expect(rebaseEmbedAnchor({ quote: QUOTE, spliceByteOffset: fresh.lastIndexOf(QUOTE) }, fresh)).toBeNull();
  });

  it("moves the offset to the quote's one occurrence when it moved", () => {
    const fresh = "A new first paragraph.\n\nSame words.\n";
    expect(rebaseEmbedAnchor({ quote: QUOTE, spliceByteOffset: 0 }, fresh)).toEqual({
      quote: QUOTE,
      spliceByteOffset: fresh.indexOf(QUOTE),
    });
  });

  it("refuses (null) when the quote moved and now occurs more than once", () => {
    const fresh = "Intro.\n\nSame words.\n\nMiddle.\n\nSame words.\n";
    expect(rebaseEmbedAnchor({ quote: QUOTE, spliceByteOffset: 0 }, fresh)).toBeNull();
  });

  it("refuses (null) when the quote is gone", () => {
    expect(rebaseEmbedAnchor({ quote: QUOTE, spliceByteOffset: 0 }, "Rewritten entirely.\n")).toBeNull();
  });

  // Verify r2: a comment marker stores its passage verbatim in its envelope, so
  // a raw count saw every commented passage as repeated and refused it.
  const COMMENTED = "The rollout starts Monday.";
  const marker =
    `<!-- @draftmesh{"type":"comment","id":"c-1","author":"Raj","timestamp":"2026-09-24T00:00:00.000Z",` +
    `"anchor":"${COMMENTED}","status":"open","text":"Which Monday?"} -->`;

  it("moves a commented passage to its one prose copy — the marker's copy of the quote does not count", () => {
    const fresh = `A new intro line.\n\nIntro.\n\n${marker}\n${COMMENTED}\n`;
    expect(rebaseEmbedAnchor({ quote: COMMENTED, spliceByteOffset: 10 }, fresh)).toEqual({
      quote: COMMENTED,
      spliceByteOffset: fresh.lastIndexOf(COMMENTED),
    });
  });

  it("never keeps an offset that now lands inside a marker envelope", () => {
    const fresh = `${marker}\n${COMMENTED}\n`;
    const inEnvelope = fresh.indexOf(COMMENTED);
    expect(inEnvelope).toBeLessThan(marker.length);
    expect(rebaseEmbedAnchor({ quote: COMMENTED, spliceByteOffset: inEnvelope }, fresh)).toEqual({
      quote: COMMENTED,
      spliceByteOffset: fresh.lastIndexOf(COMMENTED),
    });
  });

  it("after an edit, refuses a repeated passage even when another copy now sits at the old offset", () => {
    // Base "abcd\nfoo\n\nfoo\n", the user on the SECOND foo (offset 10). An edit
    // above grows the text so the FIRST foo now starts at 10.
    const fresh = "abcdefghi\nfoo\n\nfoo\n";
    expect(fresh.startsWith("foo", 10)).toBe(true);
    expect(rebaseEmbedAnchor({ quote: "foo", spliceByteOffset: 10 }, fresh)).toBeNull();
  });

  it("still refuses two prose copies of a commented passage", () => {
    const fresh = `Intro.\n\n${marker}\n${COMMENTED}\n\n${COMMENTED}\n`;
    expect(rebaseEmbedAnchor({ quote: COMMENTED, spliceByteOffset: 0 }, fresh)).toBeNull();
  });
});
