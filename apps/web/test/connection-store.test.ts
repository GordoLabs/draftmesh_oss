// Connection state machine tests (node environment — the wire half of every
// scenario; the rendered-state half lives in app-states.test.tsx).

import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyError, isErrorEnvelope, syncMessage } from "@draftmesh/contracts";
import { createConnectionStore } from "../src/connection/connection-store";
import type { ConnectTelemetryEvent, Telemetry, TelemetryTags } from "../src/connection/telemetry";
import {
  TOKEN,
  stubProvider,
  infoResponse,
  unauthorizedResponse,
  installConsoleTokenSpy,
} from "./helpers";

function recordingTelemetry(): {
  telemetry: Telemetry;
  events: Array<{ event: ConnectTelemetryEvent; tags?: TelemetryTags }>;
} {
  const events: Array<{ event: ConnectTelemetryEvent; tags?: TelemetryTags }> = [];
  return {
    telemetry: {
      emit(event, tags) {
        events.push(tags === undefined ? { event } : { event, tags });
      },
    },
    events,
  };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
  vi.restoreAllMocks();
});

async function startStubDaemon(
  handler: http.RequestListener
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  const sockets = new Set<Socket>();
  server.on("connection", (s) => {
    sockets.add(s);
    s.once("close", () => sockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  cleanups.push(close);
  return { port, close };
}

describe("happy path", () => {
  it("attaches the bearer token, reaches connected, and exposes typed info — token never logged", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    let seenAuthorization: string | undefined;
    const { port } = await startStubDaemon((req, res) => {
      if (req.method === "GET" && req.url === "/v1/info") {
        seenAuthorization = req.headers["authorization"];
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ version: "0.1.0", engine: {}, apiVersion: "1", deviceId: "device-1" })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const { telemetry, events } = recordingTelemetry();
    const store = createConnectionStore({
      discovery: stubProvider({ port, token: TOKEN, pid: 4242, apiVersion: "1" }),
      telemetry,
    });

    await store.connect();

    // Real wire assertion: the daemon saw exactly `Bearer <token>`.
    expect(seenAuthorization).toBe(`Bearer ${TOKEN}`);

    const state = store.getState();
    expect(state.status).toBe("connected");
    if (state.status === "connected") {
      expect(state.info.apiVersion).toBe("1");
      expect(state.info.deviceId).toBe("device-1");
    }

    // Telemetry: attempt → connected with latency; no token in any tag.
    expect(events.map((e) => e.event)).toEqual(["web.connect.attempt", "web.connect.connected"]);
    const connectedTags = events[1]?.tags;
    expect(typeof connectedTags?.["latencyMs"]).toBe("number");
    expect(JSON.stringify(events)).not.toContain(TOKEN);

    // The token never reaches a console sink.
    assertNoToken();

    // The connection state itself never carries the token.
    expect(JSON.stringify(store.getState())).not.toContain(TOKEN);
  });

  it("surfaces a valid build commit and ignores a malformed optional stamp", async () => {
    const buildCommit = "0123456789abcdef0123456789abcdef01234567";
    for (const [wire, expected] of [[buildCommit, buildCommit], ["not-a-commit", undefined]] as const) {
      const store = createConnectionStore({
        discovery: stubProvider({ port: 8080, token: TOKEN, sameOrigin: true }),
        fetchFn: (async () => new Response(JSON.stringify({
          version: "0.1.0",
          engine: {},
          apiVersion: "1",
          deviceId: "device-1",
          buildCommit: wire,
        }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch,
      });

      await store.connect();
      const state = store.getState();
      expect(state.status).toBe("connected");
      if (state.status === "connected") expect(state.info.buildCommit).toBe(expected);
    }
  });
});

describe("same-origin mode (cloud host)", () => {
  it("uses relative URLs for /v1/info and requests, ignoring the discovery port", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/v1/info") {
        return new Response(
          JSON.stringify({ version: "0.1.0", engine: {}, apiVersion: "1", deviceId: "d1" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200 });
    });

    const store = createConnectionStore({
      discovery: stubProvider({ port: 8080, token: TOKEN, sameOrigin: true }),
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await store.connect();

    expect(store.getState().status).toBe("connected");
    expect(String(fetchFn.mock.calls[0]?.[0])).toBe("/v1/info");

    const state = store.getState();
    if (state.status === "connected") {
      await state.request("/v1/workspaces");
      expect(String(fetchFn.mock.calls[1]?.[0])).toBe("/v1/workspaces");
    }
  });
});

// Reaching `connected` records nothing in browser storage: there is no
// returning-visitor hint and no first-touch source any more. This file runs in
// node, so both Storages are stubbed.
describe("connected writes no browser storage", () => {
  function memoryStorage(): Storage & { data: Record<string, string> } {
    const data: Record<string, string> = {};
    return {
      data,
      get length() {
        return Object.keys(data).length;
      },
      clear: () => {
        for (const k of Object.keys(data)) delete data[k];
      },
      key: (i: number) => Object.keys(data)[i] ?? null,
      getItem: (k: string) => (k in data ? data[k]! : null),
      setItem: (k: string, v: string) => {
        data[k] = v;
      },
      removeItem: (k: string) => {
        delete data[k];
      },
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("connects without touching localStorage or sessionStorage", async () => {
    const session = memoryStorage();
    const local = memoryStorage();
    vi.stubGlobal("sessionStorage", session);
    vi.stubGlobal("localStorage", local);

    const store = createConnectionStore({
      discovery: stubProvider({ port: 8080, token: TOKEN, sameOrigin: true }),
      fetchFn: (async () =>
        new Response(JSON.stringify({ version: "0.1.0", engine: {}, apiVersion: "1", deviceId: "d1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch,
    });
    await store.connect();

    expect(store.getState().status).toBe("connected");
    expect(local.data).toEqual({});
    expect(session.data).toEqual({});
  });
});

describe("unreachable", () => {
  it("connection refused on a dead port → unreachable, retryable, no uncaught error", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { port, close } = await startStubDaemon(() => {});
    await close(); // the port is now dead — a stale discovery file

    const { telemetry, events } = recordingTelemetry();
    const store = createConnectionStore({
      discovery: stubProvider({ port, token: TOKEN }),
      telemetry,
    });

    await expect(store.connect()).resolves.toBeUndefined();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
    expect(events.map((e) => e.event)).toEqual([
      "web.connect.attempt",
      "web.connect.unreachable",
    ]);
    assertNoToken();
  });

  it("absent discovery (provider yields null) → unreachable; no request is sent", async () => {
    const fetchFn = vi.fn();
    const store = createConnectionStore({
      discovery: stubProvider(null),
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("a hung daemon times out → unreachable (retryable)", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { port } = await startStubDaemon(() => {
      // never respond
    });
    const store = createConnectionStore({
      discovery: stubProvider({ port, token: TOKEN }),
      timeoutMs: 50,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
    assertNoToken();
  });

  it("retry re-attempts the connection and can recover", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(infoResponse());
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });

    await store.connect();
    expect(store.getState().status).toBe("connected");
    expect(fetchFn).toHaveBeenCalledTimes(2);
    assertNoToken();
  });

  it("500 collapses to unreachable", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Internal server error", { status: 500 }));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
    assertNoToken();
  });

  it("a 200 with a malformed info body collapses to unreachable", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("garbage{", { status: 200 }));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
    assertNoToken();
  });

  it("stalled body (200 headers, body never completes) → unreachable via abort within timeout", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // The server writes the 200 header and the response headers, but never
    // writes the body and never calls res.end() — simulating a hung daemon.
    const { port } = await startStubDaemon((req, res) => {
      if (req.method === "GET" && req.url === "/v1/info") {
        res.writeHead(200, { "Content-Type": "application/json" });
        // Deliberately omit res.end() — the body stream never completes.
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const store = createConnectionStore({
      discovery: stubProvider({ port, token: TOKEN }),
      timeoutMs: 80,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
    assertNoToken();
  });
});

describe("unauthorized", () => {
  it("401 envelope → unauthorized state carrying the exact daemon-supplied message", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // Use a distinctive message so the test cannot pass by accident if the UI
    // falls back to re-deriving the string instead of using the envelope.
    const distinctMessage = "daemon-distinct-message-401-x9";
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(unauthorizedResponse(distinctMessage));
    const { telemetry, events } = recordingTelemetry();
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: "wrong-token" }),
      fetchFn,
      telemetry,
    });

    await store.connect();
    const state = store.getState();
    expect(state.status).toBe("unauthorized");
    if (state.status === "unauthorized") {
      // The exact message from the envelope — never a re-derived string.
      expect(state.envelope.message).toBe(distinctMessage);
      expect(state.envelope.code).toBe("unauthorized");
    }
    expect(events.map((e) => e.event)).toEqual([
      "web.connect.attempt",
      "web.connect.unauthorized",
    ]);
    assertNoToken();
  });

  it("401 with a non-envelope body falls back to the contracts-derived envelope", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Unauthorized", { status: 401 }));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: "wrong-token" }),
      fetchFn,
    });

    await store.connect();
    const state = store.getState();
    expect(state.status).toBe("unauthorized");
    if (state.status === "unauthorized") {
      expect(state.envelope.message).toBe(syncMessage(classifyError("unauthorized").action));
    }
    assertNoToken();
  });

  it("401 body with code 'server_error' falls back to the contracts-derived unauthorized envelope", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // A body that IS a valid envelope but not code "unauthorized" — the store
    // must not accept it; it falls back to the derived unauthorized envelope.
    const serverErrorPolicy = classifyError("server_error");
    const wrongCodeBody = JSON.stringify({
      code: "server_error",
      action: serverErrorPolicy.action,
      message: "server-side error message",
      retryable: serverErrorPolicy.retryable,
    });
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(wrongCodeBody, { status: 401, headers: { "Content-Type": "application/json" } })
      );
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: "wrong-token" }),
      fetchFn,
    });

    await store.connect();
    const state = store.getState();
    expect(state.status).toBe("unauthorized");
    if (state.status === "unauthorized") {
      // Must fall back — not render the server_error message verbatim.
      expect(state.envelope.message).toBe(syncMessage(classifyError("unauthorized").action));
      expect(state.envelope.code).toBe("unauthorized");
    }
    assertNoToken();
  });

  it("403 forbidden envelope → envelope-carrying state (not unreachable)", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    // Distinctive message — must NOT be re-derived from classifyError/syncMessage.
    // MUTATION CHECK: if the store re-derives the message at line ~190 instead of
    // using body.message verbatim, this assertion will fail.
    const distinctMessage = "daemon-distinct-message-403-z4";
    const policy = classifyError("forbidden");
    const forbiddenBody = JSON.stringify({
      code: "forbidden",
      action: policy.action,
      message: distinctMessage,
      retryable: policy.retryable,
    });
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(forbiddenBody, { status: 403, headers: { "Content-Type": "application/json" } })
      );
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    const state = store.getState();
    // A non-retryable envelope on a non-401 response routes to the
    // envelope-carrying unauthorized state, NOT unreachable.
    expect(state.status).toBe("unauthorized");
    if (state.status === "unauthorized") {
      expect(state.envelope.code).toBe("forbidden");
      // Verbatim daemon-echoed message — never re-derived.
      expect(state.envelope.message).toBe(distinctMessage);
    }
    assertNoToken();
  });
});

describe("version mismatch", () => {
  it("a daemon newer than the supported ceiling → version-mismatch, not connected", async () => {
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValue(infoResponse("99"));
    const { telemetry, events } = recordingTelemetry();
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
      telemetry,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "version-mismatch", daemonApiVersion: "99" });
    expect(events.map((e) => e.event)).toEqual([
      "web.connect.attempt",
      "web.connect.version_mismatch",
    ]);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });

  it("a daemon older than the supported floor → version-mismatch", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(infoResponse("0"));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "version-mismatch", daemonApiVersion: "0" });
  });

  it("boundary pin: the exact supported version connects", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(infoResponse("1"));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    expect(store.getState().status).toBe("connected");
  });
});

describe("malformed/partial discovery", () => {
  it.each([
    ["empty file", ""],
    ["non-JSON", "not-json{"],
    ["empty object", {}],
    ["port-only", { port: 4242 }],
  ])("%s → unreachable; no request leaves the client", async (_label, raw) => {
    const fetchFn = vi.fn();
    const store = createConnectionStore({
      discovery: stubProvider(raw),
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(store.connect()).resolves.toBeUndefined();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
    // Never `Authorization: Bearer undefined` — never any request at all.
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("a throwing discovery provider still collapses to unreachable", async () => {
    const store = createConnectionStore({
      discovery: { load: () => Promise.reject(new Error("boom")) },
      fetchFn: vi.fn() as unknown as typeof fetch,
    });
    await expect(store.connect()).resolves.toBeUndefined();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
  });
});

describe("parseDaemonInfo — malformed body paths", () => {
  it("missing version field → unreachable (not connected)", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ engine: {}, apiVersion: "1", deviceId: "device-1" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
  });

  it("array engine field → unreachable (not connected)", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ version: "0.1.0", engine: [1, 2], apiVersion: "1", deviceId: "device-1" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
  });

  it("primitive string engine field → unreachable (not connected)", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ version: "0.1.0", engine: "corrupt", apiVersion: "1", deviceId: "device-1" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
  });

  it("absent engine field → unreachable (engine is a required non-null object)", async () => {
    // DaemonInfo.engine: object is a required field. A response without it is
    // malformed — the store must not silently coerce undefined to {}.
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({ version: "0.1.0", apiVersion: "1", deviceId: "device-1" }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    await store.connect();
    expect(store.getState()).toEqual({ status: "unreachable", retryable: true });
  });
});

describe("telemetry reasons", () => {
  it("timeout abort emits reason 'timeout'", async () => {
    const { port } = await startStubDaemon(() => {
      // never respond
    });
    const { telemetry, events } = recordingTelemetry();
    const store = createConnectionStore({
      discovery: stubProvider({ port, token: TOKEN }),
      telemetry,
      timeoutMs: 50,
    });

    await store.connect();
    const unreachableEvent = events.find((e) => e.event === "web.connect.unreachable");
    expect(unreachableEvent?.tags?.["reason"]).toBe("timeout");
  });

  it("refused port emits reason 'network'", async () => {
    const { port, close } = await startStubDaemon(() => {});
    await close();

    const { telemetry, events } = recordingTelemetry();
    const store = createConnectionStore({
      discovery: stubProvider({ port, token: TOKEN }),
      telemetry,
    });

    await store.connect();
    const unreachableEvent = events.find((e) => e.event === "web.connect.unreachable");
    expect(unreachableEvent?.tags?.["reason"]).toBe("network");
  });
});

describe("throwing telemetry exporter", () => {
  it("a telemetry exporter that throws does not corrupt the state machine", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const throwingTelemetry: Telemetry = {
      emit() {
        throw new Error("telemetry exploded");
      },
    };
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(infoResponse());
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
      telemetry: throwingTelemetry,
    });

    // connect() must still resolve without rejecting.
    await expect(store.connect()).resolves.toBeUndefined();
    // The state machine must reach connected, uninfected by the telemetry throw.
    expect(store.getState().status).toBe("connected");
    assertNoToken();
  });
});

describe("retry dedupe (concurrent calls)", () => {
  it("an in-flight connect is shared — rapid retries cannot stack /v1/info calls", async () => {
    let release: (value: Response) => void = () => {};
    const gate = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const fetchFn = vi.fn<typeof fetch>().mockReturnValue(gate);
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
    });

    const first = store.connect();
    const second = store.connect();
    expect(second).toBe(first);

    release(infoResponse());
    await first;

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(store.getState().status).toBe("connected");

    // After settling, a new connect starts a fresh attempt.
    const third = store.connect();
    expect(third).not.toBe(first);
    await third;
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});

describe("unmount mid-connect", () => {
  it("never-resolving fetch, store abandoned mid-flight → no unhandled rejection", async () => {
    // The fetch never resolves. We call connect(), then simply never await it
    // and let the test end — this is the "unmount" scenario. The promise must
    // not produce an unhandled rejection, and nothing in the test infra should
    // emit an act() warning (no React rendering here; the store is headless).
    const fetchFn = vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>(() => {}));
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
      timeoutMs: 60000,
    });

    // Start connect but don't await — simulate the component unmounting before
    // the promise settles. Vitest's unhandled-rejection handler will catch any
    // rejection that escapes the store's internal `.catch`.
    const connectPromise = store.connect();

    // The promise is still in-flight. The store must be in "connecting" state.
    expect(store.getState().status).toBe("connecting");

    // We leave the promise un-awaited intentionally; cleanups array will not
    // cancel it. A stray unhandled rejection would fail the test suite.
    // Attach a no-op handler so the promise is marked as handled.
    connectPromise.then(
      () => {},
      () => {}
    );
  });
});

describe("late-abort-after-connected (timer cleanup on success)", () => {
  it("the success-path clearTimeout fires; abort is NOT called after a successful connect", async () => {
    // MUTATION CHECK: deleting the success-path clearTimeout must fail this test.
    // With clearTimeout in place, AbortController.abort() is never invoked after
    // connect() resolves successfully. Without it, abort fires ~timeoutMs after
    // the request started, which is detectable via a spy on AbortController.
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Spy on AbortController.prototype.abort to detect spurious post-connect aborts.
    const abortSpy = vi.spyOn(AbortController.prototype, "abort");

    const { port } = await startStubDaemon((req, res) => {
      if (req.method === "GET" && req.url === "/v1/info") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ version: "0.1.0", engine: {}, apiVersion: "1", deviceId: "device-1" })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const store = createConnectionStore({
      discovery: stubProvider({ port, token: TOKEN, pid: 99, apiVersion: "1" }),
      timeoutMs: 40,
    });

    await store.connect();
    expect(store.getState().status).toBe("connected");

    // Wait well past the timeout window so that a spurious abort would have
    // already fired. If clearTimeout was removed, abort() fires ~40ms after the
    // request started. The wait here gives it time to fire.
    await new Promise<void>((resolve) => setTimeout(resolve, 100));

    // AbortController.abort() must NOT have been called: the timer was cleared
    // before it fired. If clearTimeout is deleted from the success path, abort()
    // fires ~40ms post-request-start, and this assertion fails.
    expect(abortSpy).not.toHaveBeenCalled();

    expect(store.getState().status).toBe("connected");
    assertNoToken();
  });
});

describe("throwing subscriber", () => {
  it("a subscriber that throws on every notification does not break state or other subscribers", async () => {
    // Verifies the setState subscriber-isolation fix: a throwing subscriber must
    // not propagate out of doConnect and cause connect() to reject.
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);
    const { telemetry, events } = recordingTelemetry();
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(infoResponse());
    const store = createConnectionStore({
      discovery: stubProvider({ port: 4545, token: TOKEN }),
      fetchFn,
      telemetry,
    });

    // Record which notifications reach a healthy second subscriber.
    const secondCalls: string[] = [];
    store.subscribe(() => {
      secondCalls.push(store.getState().status);
    });

    // This subscriber throws on every call.
    store.subscribe(() => {
      throw new Error("subscriber exploded");
    });

    // A healthy subscriber registered AFTER the thrower. Set iteration is
    // insertion-ordered, so only per-listener isolation reaches this one — a
    // loop-level catch would starve every listener after the throw (e.g.
    // React's useSyncExternalStore listener, freezing the UI on "Connecting").
    const afterThrowerCalls: string[] = [];
    store.subscribe(() => {
      afterThrowerCalls.push(store.getState().status);
    });

    // connect() must resolve (never rejects per contract).
    await expect(store.connect()).resolves.toBeUndefined();

    // State machine reached connected.
    expect(store.getState().status).toBe("connected");

    // Telemetry was emitted (state machine ran to completion).
    expect(events.map((e) => e.event)).toContain("web.connect.connected");

    // Both healthy subscribers still ran — including the one AFTER the thrower.
    expect(secondCalls).toContain("connected");
    expect(afterThrowerCalls).toContain("connected");

    assertNoToken();
  });
});

describe("auth-gated discovery (DEPLOY-020)", () => {
  it("401 auth-gate sentinel from discovery -> auth-required, no /v1/info fetch", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const store = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 401 }),
      fetchFn,
    });

    await store.connect();

    expect(store.getState().status).toBe("auth-required");
    // Proves no Bearer request leaves the client for an auth-gated discovery.
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("403 auth-gate sentinel -> access-denied, no fetch", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const store = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 403 }),
      fetchFn,
    });

    await store.connect();

    expect(store.getState().status).toBe("access-denied");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("a 403 gate is always plain access-denied, whatever else it carries", async () => {
    const store = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 403, reason: "waitlist_required" }),
      fetchFn: vi.fn<typeof fetch>(),
    });
    await store.connect();
    expect(store.getState()).toEqual({ status: "access-denied" });
  });

  it("telemetry: auth_required / access_denied emitted with httpStatus", async () => {
    const { telemetry, events } = recordingTelemetry();
    const fetchFn = vi.fn<typeof fetch>();

    const requiredStore = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 401 }),
      fetchFn,
      telemetry,
    });
    await requiredStore.connect();
    expect(events).toContainEqual({
      event: "web.connect.auth_required",
      tags: { httpStatus: 401 },
    });

    const deniedStore = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 403 }),
      fetchFn,
      telemetry,
    });
    await deniedStore.connect();
    expect(events).toContainEqual({
      event: "web.connect.access_denied",
      tags: { httpStatus: 403 },
    });
  });

  it("null discovery still -> unreachable (local daemon-stopped path unchanged)", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const store = createConnectionStore({
      discovery: stubProvider(null),
      fetchFn,
    });

    await store.connect();

    const state = store.getState();
    expect(state.status).toBe("unreachable");
    expect(state).toMatchObject({ status: "unreachable", retryable: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("malformed sentinel-ish payload (kind present, bad status) -> unreachable, not auth-required", async () => {
    const fetchFn = vi.fn<typeof fetch>();
    const store = createConnectionStore({
      discovery: stubProvider({ kind: "dm-auth-gate", httpStatus: 500 }),
      fetchFn,
    });

    await store.connect();

    expect(store.getState().status).toBe("unreachable");
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
