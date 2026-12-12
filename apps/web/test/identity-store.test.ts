// Unit tests for identity-store.ts (IDENT-003).
//
// Covered:
//   1. load() parses a valid GET /v1/identity into ready state.
//   2. A malformed GET body -> error state w/ lastKnown null; no throw.
//   3. A 500 non-ok GET -> error state w/ lastKnown null; no throw.
//   6. load() AbortError -> state not updated (still loading); no throw.
//   8. lastKnown is preserved across a failed reload (error state carries prior principal).
//   9. load() TIMEOUT AbortError -> error state w/ lastKnown + warn logged (B3).

import { describe, it, expect, vi, afterEach } from "vitest";
import { createIdentityStore, principalIds } from "../src/workspaces/identity-store";
import type { DaemonRequest } from "../src/connection/connection-store";

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makePrincipal(overrides?: Partial<{
  principalId: string;
  displayName: string;
  email: string | null;
  principalKind: "user";
}>) {
  return {
    principalId: "p-abc123",
    displayName: "Alice",
    email: "alice@example.com",
    principalKind: "user" as const,
    ...overrides,
  };
}

function makeOkResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function makeErrorResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ---------------------------------------------------------------------------
// 1. load() parses a valid GET into ready state
// ---------------------------------------------------------------------------

describe("load() with valid GET response", () => {
  it("transitions to ready state with the parsed principal", async () => {
    const principal = makePrincipal();
    const mockRequest = vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse(principal));
    const store = createIdentityStore(mockRequest);

    // Initial state is "idle" — load() has not been called yet.
    expect(store.getState().kind).toBe("idle");

    await store.load();

    const state = store.getState();
    expect(state.kind).toBe("ready");
    if (state.kind === "ready") {
      expect(state.principal.principalId).toBe("p-abc123");
      expect(state.principal.displayName).toBe("Alice");
      expect(state.principal.email).toBe("alice@example.com");
      expect(state.principal.principalKind).toBe("user");
    }
  });

  it("calls GET /v1/identity", async () => {
    const mockRequest = vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse(makePrincipal()));
    const store = createIdentityStore(mockRequest);
    await store.load();
    expect(mockRequest).toHaveBeenCalledWith("/v1/identity", expect.objectContaining({ signal: expect.anything() }));
  });

  it("notifies subscribers on state change", async () => {
    const mockRequest = vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse(makePrincipal()));
    const store = createIdentityStore(mockRequest);
    const listener = vi.fn();
    const unsub = store.subscribe(listener);
    await store.load();
    expect(listener).toHaveBeenCalled();
    unsub();
  });
});

// ---------------------------------------------------------------------------
// 2. Malformed GET body -> error state w/ lastKnown null; no throw
// ---------------------------------------------------------------------------

describe("load() with aliases (#274)", () => {
  // The cloud host names one person by two ids — the WorkOS user id it stamps
  // with, and the principal row id its sign-off roster addresses by. The
  // second arrives as `aliases`; a local daemon and any older server send
  // none, and both must keep working unchanged.
  it("keeps the server's aliases, minus blanks, non-strings and the principal's own id", async () => {
    const mockRequest = vi
      .fn<DaemonRequest>()
      .mockResolvedValue(makeOkResponse({ ...makePrincipal(), aliases: ["01ROW", "", "p-abc123", 7] }));
    const store = createIdentityStore(mockRequest);
    await store.load();
    const state = store.getState();
    expect(state.kind).toBe("ready");
    if (state.kind === "ready") expect(state.principal.aliases).toEqual(["01ROW"]);
  });

  it("an absent, empty or malformed list is no aliases — never a failed identity", async () => {
    for (const body of [makePrincipal(), { ...makePrincipal(), aliases: [] }, { ...makePrincipal(), aliases: "01ROW" }]) {
      const store = createIdentityStore(vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse(body)));
      await store.load();
      const state = store.getState();
      expect(state.kind).toBe("ready");
      if (state.kind === "ready") expect(state.principal.aliases).toBeUndefined();
    }
  });

  it("principalIds is the stamp id alone without aliases, and the whole set with them", () => {
    expect(principalIds(makePrincipal())).toEqual({ principalId: "p-abc123" });
    expect(principalIds({ principalId: "p", aliases: [] })).toEqual({ principalId: "p" });
    expect(principalIds({ principalId: "p", aliases: ["01ROW"] })).toEqual({ principalId: "p", aliases: ["01ROW"] });
  });
});

describe("load() with the Ops console hint (#1036)", () => {
  // A cloud host with a configured console says `hostOperator: true` to its
  // operators and omits the key for everyone else. Only a literal `true` may
  // offer the door, and a stray value must never fail the identity.
  it("keeps a literal true", async () => {
    const store = createIdentityStore(
      vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse({ ...makePrincipal(), hostOperator: true }))
    );
    await store.load();
    const state = store.getState();
    expect(state.kind).toBe("ready");
    if (state.kind === "ready") expect(state.principal.hostOperator).toBe(true);
  });

  it("absent, false or any other value is no hint — never a failed identity", async () => {
    for (const hint of [undefined, false, "true", 1, {}, null]) {
      const body = hint === undefined ? makePrincipal() : { ...makePrincipal(), hostOperator: hint };
      const store = createIdentityStore(vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse(body)));
      await store.load();
      const state = store.getState();
      expect(state.kind).toBe("ready");
      if (state.kind === "ready") expect("hostOperator" in state.principal).toBe(false);
    }
  });
});

describe("load() with malformed body", () => {
  it("transitions to error state without throwing", async () => {
    const mockRequest = vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse({ bad: "data" }));
    const store = createIdentityStore(mockRequest);
    await expect(store.load()).resolves.toBeUndefined();

    const state = store.getState();
    expect(state.kind).toBe("error");
    if (state.kind === "error") {
      expect(state.lastKnown).toBeNull();
    }
  });

  it("missing principalId -> error state", async () => {
    const mockRequest = vi.fn<DaemonRequest>().mockResolvedValue(
      makeOkResponse({ displayName: "X", email: null, principalKind: "user" })
    );
    const store = createIdentityStore(mockRequest);
    await store.load();
    expect(store.getState().kind).toBe("error");
  });

  it("invalid principalKind -> error state", async () => {
    const mockRequest = vi.fn<DaemonRequest>().mockResolvedValue(
      makeOkResponse({ principalId: "p1", displayName: "X", email: null, principalKind: "admin" })
    );
    const store = createIdentityStore(mockRequest);
    await store.load();
    expect(store.getState().kind).toBe("error");
  });
});

// ---------------------------------------------------------------------------
// 3. Non-ok GET (500) -> error state w/ lastKnown null; no throw
// ---------------------------------------------------------------------------

describe("load() with non-ok response", () => {
  it("500 response -> error state; no throw", async () => {
    const mockRequest = vi.fn<DaemonRequest>().mockResolvedValue(
      makeErrorResponse(500, { message: "server error" })
    );
    const store = createIdentityStore(mockRequest);
    await expect(store.load()).resolves.toBeUndefined();

    const state = store.getState();
    expect(state.kind).toBe("error");
    if (state.kind === "error") {
      expect(state.lastKnown).toBeNull();
    }
  });

  it("transport throw -> error state; no throw from load()", async () => {
    const mockRequest = vi.fn<DaemonRequest>().mockRejectedValue(new TypeError("network failure"));
    const store = createIdentityStore(mockRequest);
    await expect(store.load()).resolves.toBeUndefined();
    expect(store.getState().kind).toBe("error");
  });
});

// ---------------------------------------------------------------------------
// 6. load() AbortError -> state not updated; no throw
// ---------------------------------------------------------------------------

describe("load() AbortError handling", () => {
  it("AbortError from request -> state stays loading; no throw", async () => {
    const abortError = Object.assign(new Error("Aborted"), { name: "AbortError" });
    const mockRequest = vi.fn<DaemonRequest>().mockRejectedValue(abortError);
    const store = createIdentityStore(mockRequest);

    await expect(store.load()).resolves.toBeUndefined();

    // State should NOT have been set to error (AbortError is swallowed cleanly)
    expect(store.getState().kind).toBe("loading");
  });

  it("DOMException AbortError from request -> state stays loading", async () => {
    // DOMException is the real type thrown by fetch abort
    const abortError = new DOMException("Aborted", "AbortError");
    const mockRequest = vi.fn<DaemonRequest>().mockRejectedValue(abortError);
    const store = createIdentityStore(mockRequest);

    await expect(store.load()).resolves.toBeUndefined();
    expect(store.getState().kind).toBe("loading");
  });
});

// ---------------------------------------------------------------------------
// 8. lastKnown preserved across failed reload
// ---------------------------------------------------------------------------

describe("error state carries lastKnown from prior ready state", () => {
  it("failed reload preserves prior principal as lastKnown", async () => {
    const initial = makePrincipal({ displayName: "Alice" });
    const mockRequest = vi.fn<DaemonRequest>()
      .mockResolvedValueOnce(makeOkResponse(initial))                     // first load -> ready
      .mockResolvedValueOnce(makeErrorResponse(500, { msg: "oops" }));    // second load -> error

    const store = createIdentityStore(mockRequest);
    await store.load();
    expect(store.getState().kind).toBe("ready");

    await store.load();
    const state = store.getState();
    expect(state.kind).toBe("error");
    if (state.kind === "error") {
      expect(state.lastKnown?.displayName).toBe("Alice");
    }
  });
});

// ---------------------------------------------------------------------------
// 9. load() TIMEOUT abort -> error state w/ lastKnown + warn logged (B3)
// ---------------------------------------------------------------------------

describe("load() timeout handling (B3)", () => {
  it("timeout AbortError -> error state with lastKnown; warn logged; no throw", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    let rejectRequest!: (err: unknown) => void;
    const pendingRequest = new Promise<Response>((_res, rej) => {
      rejectRequest = rej;
    });
    const mockRequest = vi.fn<DaemonRequest>().mockReturnValue(pendingRequest);
    const store = createIdentityStore(mockRequest);

    const loadPromise = store.load();

    // Advance clock to fire the 5-second timeout (sets timedOut=true, calls controller.abort())
    await vi.advanceTimersByTimeAsync(5000);

    // Simulate fetch rejecting with AbortError after the signal fires
    rejectRequest(Object.assign(new Error("Aborted"), { name: "AbortError" }));

    await loadPromise;
    vi.useRealTimers();

    expect(store.getState().kind).toBe("error");
    const s = store.getState();
    if (s.kind === "error") {
      expect(s.lastKnown).toBeNull(); // no prior principal — first load
    }
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("[web.identity.load_failed]")
    );
  });

  it("timeout AbortError after a prior load -> error state carries lastKnown", async () => {
    const initial = makePrincipal({ displayName: "Alice" });

    let rejectSecondRequest!: (err: unknown) => void;
    const pendingSecondRequest = new Promise<Response>((_res, rej) => {
      rejectSecondRequest = rej;
    });

    const mockRequest = vi.fn<DaemonRequest>()
      .mockResolvedValueOnce(makeOkResponse(initial))    // first load succeeds
      .mockReturnValueOnce(pendingSecondRequest);         // second load times out

    const store = createIdentityStore(mockRequest);
    await store.load();
    expect(store.getState().kind).toBe("ready");

    vi.useFakeTimers();
    const loadPromise = store.load();
    await vi.advanceTimersByTimeAsync(5000);
    rejectSecondRequest(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    await loadPromise;
    vi.useRealTimers();

    const state = store.getState();
    expect(state.kind).toBe("error");
    if (state.kind === "error") {
      expect(state.lastKnown?.displayName).toBe("Alice");
    }
  });
});

describe("self-serve deletion fields (#1709)", () => {
  const AT = "2026-12-16T10:00:00.000Z";

  it("SWITCH OFF: an identity without the hint parses to a principal without it", async () => {
    const store = createIdentityStore(vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse(makePrincipal())));
    await store.load();
    const state = store.getState();
    expect(state.kind).toBe("ready");
    if (state.kind !== "ready") return;
    expect("selfServeDeletion" in state.principal).toBe(false);
  });

  it("keeps only the literal true hint; a malformed one never costs the identity", async () => {
    for (const hint of [false, "true", 1, null, {}]) {
      const store = createIdentityStore(
        vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse({ ...makePrincipal(), selfServeDeletion: hint }))
      );
      await store.load();
      const state = store.getState();
      expect(state.kind).toBe("ready");
      if (state.kind !== "ready") continue;
      expect("selfServeDeletion" in state.principal).toBe(false);
    }
  });

  it("drops the account and organization deletion dates and held words, even well-formed", async () => {
    const store = createIdentityStore(
      vi.fn<DaemonRequest>().mockResolvedValue(
        makeOkResponse({
          ...makePrincipal(),
          selfServeDeletion: true,
          accountDeletionScheduledFor: AT,
          organizationDeletionScheduledFor: AT,
          accountDeletionHeld: true,
          organizationDeletionHeld: true,
        })
      )
    );
    await store.load();
    const state = store.getState();
    if (state.kind !== "ready") throw new Error("expected ready");
    expect(state.principal.selfServeDeletion).toBe(true);
    for (const key of ["accountDeletionScheduledFor", "organizationDeletionScheduledFor", "accountDeletionHeld", "organizationDeletionHeld"]) {
      expect(key in state.principal).toBe(false);
    }
  });

  it("refresh() re-reads quietly: ready stays ready while in flight, and the new fields land", async () => {
    let release: (value: Response) => void = () => {};
    const request = vi
      .fn<DaemonRequest>()
      .mockResolvedValueOnce(makeOkResponse({ ...makePrincipal(), selfServeDeletion: true }))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { release = resolve; }));
    const store = createIdentityStore(request);
    await store.load();
    const seen: string[] = [];
    store.subscribe(() => seen.push(store.getState().kind));
    const refreshing = store.refresh();
    // Never "loading": nothing that renders from the principal unmounts.
    expect(store.getState().kind).toBe("ready");
    release(makeOkResponse({ ...makePrincipal(), selfServeDeletion: true, displayName: "Renamed" }));
    await refreshing;
    const state = store.getState();
    if (state.kind !== "ready") throw new Error("expected ready");
    expect(state.principal.displayName).toBe("Renamed");
    expect(seen).toEqual(["ready"]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("a failed refresh() changes nothing: not a 500, not a malformed body, not an unreachable host", async () => {
    const first = { ...makePrincipal(), selfServeDeletion: true };
    for (const second of [
      () => Promise.resolve(makeErrorResponse(500, { code: "server_error" })),
      () => Promise.resolve(makeOkResponse({ nonsense: true })),
      () => Promise.reject(new TypeError("network")),
    ]) {
      const request = vi.fn<DaemonRequest>().mockResolvedValueOnce(makeOkResponse(first)).mockImplementationOnce(second);
      const store = createIdentityStore(request);
      await store.load();
      const before = store.getState();
      await store.refresh();
      expect(store.getState()).toBe(before);
    }
  });

  it("refresh() before any successful read is an ordinary load", async () => {
    const request = vi.fn<DaemonRequest>().mockResolvedValue(makeOkResponse(makePrincipal()));
    const store = createIdentityStore(request);
    await store.refresh();
    expect(store.getState().kind).toBe("ready");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("a refresh() that resolves after a later load() began is dropped, and the load wins", async () => {
    let releaseRefresh: (value: Response) => void = () => {};
    const request = vi
      .fn<DaemonRequest>()
      .mockResolvedValueOnce(makeOkResponse(makePrincipal()))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { releaseRefresh = resolve; }))
      .mockResolvedValueOnce(makeOkResponse(makePrincipal({ displayName: "Bob" })));
    const store = createIdentityStore(request);
    await store.load();
    const refreshing = store.refresh();
    await store.load();
    releaseRefresh(makeOkResponse(makePrincipal({ displayName: "Stale" })));
    await refreshing;
    const state = store.getState();
    if (state.kind !== "ready") throw new Error("expected ready");
    expect(state.principal.displayName).toBe("Bob");
  });
});
