import { describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { mswFetch } from "./msw-fetch";

const ORIGIN = "http://127.0.0.1:4545";
const WS = "ws-1";
const DOC = `${ORIGIN}/v1/workspaces/${WS}/docs/notes/plan.md`;

describe("mswFetch", () => {
  it("answers a declared exact path and counts calls on the vi.fn", async () => {
    const fetchFn = mswFetch(http.get(`*/v1/workspaces/${WS}/docs/notes/plan.md`, () => HttpResponse.json({ ok: 1 })));
    const res = await fetchFn(DOC);
    expect(await res.json()).toEqual({ ok: 1 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["GET", "/reviewers"],
    ["GET", "/questions"],
  ])("never lets the document's handler answer %s …%s (defaults to 501)", async (method, suffix) => {
    let docCalls = 0;
    const fetchFn = mswFetch(
      http.all(`*/v1/workspaces/${WS}/docs/notes/plan.md`, () => {
        docCalls += 1;
        return HttpResponse.json({ content: "doc" });
      })
    );
    const res = await fetchFn(`${DOC}${suffix}`, { method });
    expect(res.status).toBe(501);
    expect(docCalls).toBe(0);
  });

  it.each([
    ["GET", "/map"],
    ["GET", "/markers?status=open"],
    ["GET", "/markers?status=resolved&type=question"],
    ["GET", "/conflicts"],
    ["GET", "/mentionables"],
    ["POST", "/memory"],
    ["POST", "/memory/decide"],
    ["POST", "/import"],
    ["GET", "/export?format=zip"],
  ])("never lets the workspace listing answer %s …%s (defaults to 501)", async (method, suffix) => {
    let listCalls = 0;
    const fetchFn = mswFetch(
      http.all(`*/v1/workspaces`, () => {
        listCalls += 1;
        return HttpResponse.json({ workspaces: [] });
      })
    );
    const res = await fetchFn(`${ORIGIN}/v1/workspaces/${WS}${suffix}`, { method });
    expect(res.status).toBe(501);
    expect(listCalls).toBe(0);
  });

  it("leaves the listing and a document named like a workspace route to their own handlers", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces`, () => HttpResponse.json({ workspaces: [] })),
      http.get(`*/v1/workspaces/${WS}/docs/memory`, () => HttpResponse.json({ doc: "memory" }))
    );
    expect(await (await fetchFn(`${ORIGIN}/v1/workspaces`)).json()).toEqual({ workspaces: [] });
    expect(await (await fetchFn(`${ORIGIN}/v1/workspaces/${WS}/docs/memory`)).json()).toEqual({ doc: "memory" });
    expect((await fetchFn(`${ORIGIN}/v1/workspaces/${WS}/memory`, { method: "POST" })).status).toBe(501);
  });

  it.each([
    "/v1/cloud/session",
  ])("defaults %s to 501", async (path) => {
    const res = await mswFetch()(`${ORIGIN}${path}`);
    expect(res.status).toBe(501);
  });

  it("defaults the shell's mount probes", async () => {
    const fetchFn = mswFetch();
    expect((await fetchFn(`${ORIGIN}/v1/auth/me`)).status).toBe(404);
    expect((await fetchFn(`${ORIGIN}/v1/identity`)).status).toBe(200);
  });

  it("lets a declared handler win over a default", async () => {
    const fetchFn = mswFetch(http.get(`*/v1/workspaces/${WS}/map`, () => HttpResponse.json({ map: true })));
    const res = await fetchFn(`${ORIGIN}/v1/workspaces/${WS}/map`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ map: true });
  });

  it("splits one path by query: a resolver returning undefined falls through", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/docs/notes/plan.md`, ({ request }) => {
        if (new URL(request.url).searchParams.get("versionId") !== "V0") return undefined;
        return HttpResponse.json({ v: "old" });
      }),
      http.get(`*/v1/workspaces/${WS}/docs/notes/plan.md`, () => HttpResponse.json({ v: "tip" }))
    );
    expect(await (await fetchFn(`${DOC}?versionId=V0`)).json()).toEqual({ v: "old" });
    expect(await (await fetchFn(DOC)).json()).toEqual({ v: "tip" });
  });

  it("matches a doc path only as the app encodes it on the wire", async () => {
    const encoded = mswFetch(
      http.get(`*/v1/workspaces/${WS}/docs/${encodeURIComponent("my notes.md")}`, () => HttpResponse.json({ ok: 1 }))
    );
    const res = await encoded(`${ORIGIN}/v1/workspaces/${WS}/docs/${encodeURIComponent("my notes.md")}`);
    expect(res.status).toBe(200);
    // A decoded declaration misses: declare the path the way the request carries it.
    const decoded = mswFetch(http.get(`*/v1/workspaces/${WS}/docs/my notes.md`, () => HttpResponse.json({ ok: 1 })));
    await expect(decoded(`${ORIGIN}/v1/workspaces/${WS}/docs/my%20notes.md`)).rejects.toThrow(TypeError);
  });

  it("dispatches on method", async () => {
    const fetchFn = mswFetch(
      http.get(`*/v1/workspaces/${WS}/docs/notes/plan.md`, () => HttpResponse.json({ m: "get" })),
      http.put(`*/v1/workspaces/${WS}/docs/notes/plan.md`, () => HttpResponse.json({ m: "put" }))
    );
    expect(await (await fetchFn(DOC, { method: "PUT", body: "{}" })).json()).toEqual({ m: "put" });
    expect(await (await fetchFn(new Request(DOC))).json()).toEqual({ m: "get" });
  });

  it("rejects an unmatched request with a TypeError naming it", async () => {
    await expect(mswFetch()(`${ORIGIN}/v1/nowhere?x=1`, { method: "POST" })).rejects.toThrow(
      new TypeError("mswFetch: no handler for POST /v1/nowhere?x=1")
    );
  });
});
