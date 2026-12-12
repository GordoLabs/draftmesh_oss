// A /v1 401 on a connected session routes through one place in the
// connection store: re-run discovery once (single-flight), retry with a fresh
// token, else show sign-in when the session gate says so — never a loop.

import { describe, expect, it, vi } from "vitest";
import { createConnectionStore } from "../src/connection/connection-store";
import type { DiscoveryProvider } from "../src/connection/discovery";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { docReadResponse, infoResponse } from "./helpers";

const OLD = "token-old";
const NEW = "token-new";

function payload(token: string) {
  return { port: 1, token, sameOrigin: true };
}

function bearer(init: RequestInit | undefined): string {
  return ((init?.headers ?? {}) as Record<string, string>)["authorization"] ?? "";
}

function json(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** Discovery answers each queued payload in turn, then repeats the last. */
function sequenceDiscovery(...answers: unknown[]): DiscoveryProvider & { load: ReturnType<typeof vi.fn> } {
  const queue = [...answers];
  return {
    load: vi.fn(async () => (queue.length > 1 ? queue.shift() : queue[0])),
  };
}

/** The server accepts only `accepted` as the bearer on /v1 routes. */
function server(accepted: () => string) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/info")) return infoResponse();
    return bearer(init) === `Bearer ${accepted()}` ? json(200, { ok: true }) : json(401, { code: "unauthorized" });
  });
}

async function connected(discovery: DiscoveryProvider, fetchFn: typeof fetch) {
  const store = createConnectionStore({ discovery, fetchFn });
  await store.connect();
  const state = store.getState();
  if (state.status !== "connected") throw new Error(`expected connected, got ${state.status}`);
  return { store, request: state.request };
}

describe("connection store — /v1 401 recovery", () => {
  it("re-discovers once for concurrent 401s and retries every call with the fresh token", async () => {
    let live = OLD;
    const discovery = sequenceDiscovery(payload(OLD), payload(NEW));
    const fetchFn = server(() => live);
    const { store, request } = await connected(discovery, fetchFn);
    expect(discovery.load).toHaveBeenCalledTimes(1);

    live = NEW; // the server restarted with a new internal token
    const results = await Promise.all([request("/v1/workspaces"), request("/v1/identity"), request("/v1/a")]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(discovery.load).toHaveBeenCalledTimes(2);
    expect(store.getState().status).toBe("connected");

    // Later calls carry the swapped token straight away.
    fetchFn.mockClear();
    expect((await request("/v1/workspaces")).status).toBe(200);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(bearer(fetchFn.mock.calls[0]![1])).toBe(`Bearer ${NEW}`);
  });

  it("a 401 that lands after another call already swapped the token retries without re-running discovery", async () => {
    let live = OLD;
    const discovery = sequenceDiscovery(payload(OLD), payload(NEW));
    const fetchFn = server(() => live);
    const { request } = await connected(discovery, fetchFn);
    live = NEW;
    // Hold one call's response until after the first recovery completes.
    let releaseSlow!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    const real = fetchFn.getMockImplementation()!;
    fetchFn.mockImplementationOnce(async (input, init) => {
      const res = json(401, { code: "unauthorized" });
      void input; void init;
      await gate;
      return res;
    });
    const slow = request("/v1/slow");
    fetchFn.mockImplementation(real);
    expect((await request("/v1/fast")).status).toBe(200);
    releaseSlow();
    expect((await slow).status).toBe(200);
    expect(discovery.load).toHaveBeenCalledTimes(2);
  });

  it("moves to auth-required (session expired) when re-discovery hits the session gate's 401, without retrying", async () => {
    const discovery = sequenceDiscovery(payload(OLD), { kind: "dm-auth-gate", httpStatus: 401 });
    const fetchFn = server(() => "nobody");
    const { store, request } = await connected(discovery, fetchFn);
    fetchFn.mockClear();
    const res = await request("/v1/workspaces");
    expect(res.status).toBe(401);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(store.getState()).toEqual({ status: "auth-required", sessionExpired: true });
  });

  it("moves to access-denied when re-discovery is refused with 403", async () => {
    const discovery = sequenceDiscovery(payload(OLD), { kind: "dm-auth-gate", httpStatus: 403 });
    const { store, request } = await connected(discovery, server(() => "nobody"));
    await request("/v1/workspaces");
    expect(store.getState().status).toBe("access-denied");
  });

  it("returns the 401 untouched when discovery hands back the same token (the route's own refusal)", async () => {
    const discovery = sequenceDiscovery(payload(OLD));
    const fetchFn = server(() => "nobody");
    const { store, request } = await connected(discovery, fetchFn);
    fetchFn.mockClear();
    expect((await request("/v1/workspaces")).status).toBe(401);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(store.getState().status).toBe("connected");
  });

  it("keeps the state when discovery is unreachable", async () => {
    const discovery = sequenceDiscovery(payload(OLD), null);
    const { store, request } = await connected(discovery, server(() => "nobody"));
    expect((await request("/v1/workspaces")).status).toBe(401);
    expect(store.getState().status).toBe("connected");
  });

  it("never loops: a retry that 401s again is returned without a second discovery run", async () => {
    let n = 0;
    const discovery = sequenceDiscovery(payload(OLD), payload(NEW), payload(`t${++n}`));
    const fetchFn = server(() => "never-accepted");
    const { request } = await connected(discovery, fetchFn);
    fetchFn.mockClear();
    expect((await request("/v1/workspaces")).status).toBe(401);
    expect(discovery.load).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("ignores 401s from /v1/auth/me and from non-/v1 paths", async () => {
    const discovery = sequenceDiscovery(payload(OLD), payload(NEW));
    const fetchFn = server(() => "nobody");
    const { request } = await connected(discovery, fetchFn);
    await request("/v1/auth/me");
    await request("/__draftmesh/other");
    expect(discovery.load).toHaveBeenCalledTimes(1);
  });

  it("a capability from a superseded connect never moves the current state", async () => {
    const discovery = sequenceDiscovery(payload(OLD), payload(OLD), { kind: "dm-auth-gate", httpStatus: 401 });
    const fetchFn = server(() => OLD);
    const { store, request: stale } = await connected(discovery, fetchFn);
    await store.connect(); // a reconnect mints a new session
    expect(store.getState().status).toBe("connected");
    fetchFn.mockImplementation(async () => json(401, { code: "unauthorized" }));
    await stale("/v1/workspaces");
    expect(store.getState().status).toBe("connected");
  });
});

describe("doc read recheck — a surviving 401 is not lost access", () => {
  it("answers unavailable and keeps the loaded document (the live socket's onopen reconcile)", async () => {
    const request = vi.fn(async () => docReadResponse({ content: "saved", versionId: "V1" }))
      .mockResolvedValueOnce(docReadResponse({ content: "saved", versionId: "V1" }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: "unauthorized" }), { status: 401 }));
    const store = createDocReadStore({ request });
    await store.open("ws", "plan.md");
    let lost = false;
    store.registerAccessLossHandler?.(() => { lost = true; });
    expect(await store.recheckAuthorization?.("ws", "plan.md")).toBe("unavailable");
    expect(lost).toBe(false);
    expect(store.getState().status).toBe("loaded");
  });
});
