import { describe, expect, it, vi } from "vitest";
import type { DaemonRequest } from "../src/connection/connection-store";
import { instanceCall } from "../src/settings/instance-errors";

function respond(status: number, body: unknown): DaemonRequest {
  return vi.fn(async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

const parseMembers = (b: unknown) =>
  b !== null && typeof b === "object" && Array.isArray((b as { members?: unknown }).members)
    ? ((b as { members: unknown[] }).members)
    : null;

describe("instanceCall", () => {
  it("parses a 2xx answer and forwards path and init", async () => {
    const request = respond(200, { members: [1, 2] });
    const init = { method: "PATCH", body: "{}", headers: { "Content-Type": "application/json" } };
    const r = await instanceCall(request, "/v1/instance/members", init, "Load members", parseMembers);
    expect(r).toEqual({ ok: true, value: [1, 2] });
    expect(request).toHaveBeenCalledWith("/v1/instance/members", init);
  });

  it("detail beats message", async () => {
    const request = respond(403, {
      code: "forbidden",
      action: "fail",
      message: "Not allowed.",
      retryable: false,
      detail: "You cannot change your own role or disable yourself.",
    });
    const r = await instanceCall(request, "/x", undefined, "Change role", parseMembers);
    expect(r).toEqual({
      ok: false,
      status: 403,
      code: "forbidden",
      text: "You cannot change your own role or disable yourself.",
    });
  });

  it("message is used when detail is absent, empty or structured", async () => {
    for (const detail of [undefined, "", { kind: "x" }]) {
      const request = respond(409, { code: "already_exists", message: "Already there.", detail });
      const r = await instanceCall(request, "/x", undefined, "Create agent", parseMembers);
      expect(r).toEqual({ ok: false, status: 409, code: "already_exists", text: "Already there." });
    }
  });

  it("a non-envelope 500 gives '<what> failed (500).'", async () => {
    const r1 = await instanceCall(respond(500, "<html>oops</html>"), "/x", undefined, "X", parseMembers);
    expect(r1).toEqual({ ok: false, status: 500, code: null, text: "X failed (500)." });
    const r2 = await instanceCall(respond(500, { error: "nope" }), "/x", undefined, "X", parseMembers);
    expect(r2).toEqual({ ok: false, status: 500, code: null, text: "X failed (500)." });
  });

  it("a throw (network error or abort) gives status 0", async () => {
    const request: DaemonRequest = vi.fn(async () => {
      throw new DOMException("aborted", "AbortError");
    });
    const r = await instanceCall(request, "/x", undefined, "X", parseMembers);
    expect(r).toEqual({ ok: false, status: 0, code: null, text: "Couldn't reach DraftMesh." });
  });

  it("a parse that returns null (or throws) gives the unexpected-answer text", async () => {
    const r = await instanceCall(respond(200, { other: true }), "/x", undefined, "Load members", parseMembers);
    expect(r).toEqual({ ok: false, status: 200, code: null, text: "Load members failed: unexpected answer." });
    const r2 = await instanceCall(respond(200, "not json"), "/x", undefined, "Load members", () => {
      throw new Error("boom");
    });
    expect(r2).toEqual({ ok: false, status: 200, code: null, text: "Load members failed: unexpected answer." });
  });
});
