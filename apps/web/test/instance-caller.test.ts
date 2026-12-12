// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { CloudAuthState, CloudAuthStore } from "../src/workspaces/cloud-auth-store";
import {
  authModeOf,
  isOwner,
  loadInstanceCaller,
  reloadInstanceCaller,
  useInstanceCaller,
} from "../src/settings/instance-caller";

afterEach(() => {
  cleanup();
});

type Member = { id: string; email: string | null; displayName: string; role: string; disabled: boolean; createdAt: number };
const member = (over: Partial<Member>): Member => ({
  id: "m1",
  email: "a@example.com",
  displayName: "Ada",
  role: "owner",
  disabled: false,
  createdAt: 1,
  ...over,
});

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function fakeRequest(opts: { principalId?: string; identityStatus?: number; members?: Member[] | (() => Member[]) }) {
  return vi.fn<DaemonRequest>(async (path) => {
    if (path === "/v1/identity") {
      if ((opts.identityStatus ?? 200) !== 200) return json(opts.identityStatus!, { code: "server_error", message: "x" });
      return json(200, { principalId: opts.principalId ?? "m1", displayName: "Ada", email: null, principalKind: "user" });
    }
    if (path === "/v1/instance/members") {
      const rows = typeof opts.members === "function" ? opts.members() : (opts.members ?? []);
      return json(200, { members: rows });
    }
    return json(404, { code: "not_found", message: "no" });
  });
}

function fakeStore(initial: CloudAuthState): CloudAuthStore & { set(s: CloudAuthState): void } {
  let state = initial;
  const subs = new Set<() => void>();
  return {
    getState: () => state,
    subscribe: (fn) => {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    load: async () => {},
    signOut: async () => {},
    markSessionExpired: () => {},
    set(s) {
      state = s;
      for (const fn of subs) fn();
    },
  };
}

describe("loadInstanceCaller", () => {
  it("a matching owner row gives ready/owner", async () => {
    const request = fakeRequest({ members: [member({ id: "other", role: "editor" }), member({})] });
    const c = await loadInstanceCaller(request, "none");
    expect(c).toEqual({ status: "ready", memberId: "m1", role: "owner", displayName: "Ada", authMode: "none" });
    expect(isOwner(c)).toBe(true);
    expect(request).toHaveBeenCalledWith("/v1/identity", undefined);
    expect(request).toHaveBeenCalledWith("/v1/instance/members", undefined);
  });

  it("a null auth mode reads as session on a ready caller", async () => {
    const c = await loadInstanceCaller(fakeRequest({ members: [member({ role: "editor" })] }), null);
    expect(c).toEqual({ status: "ready", memberId: "m1", role: "editor", displayName: "Ada", authMode: "session" });
    expect(isOwner(c)).toBe(false);
  });

  it("no matching row gives unknown", async () => {
    const c = await loadInstanceCaller(fakeRequest({ members: [member({ id: "other" })] }), "session");
    expect(c).toEqual({ status: "unknown", authMode: "session" });
    expect(isOwner(c)).toBe(false);
  });

  it("a disabled row gives unknown", async () => {
    const c = await loadInstanceCaller(fakeRequest({ members: [member({ disabled: true })] }), "none");
    expect(c).toEqual({ status: "unknown", authMode: "none" });
  });

  it("identity 500 gives unknown", async () => {
    const c = await loadInstanceCaller(fakeRequest({ identityStatus: 500, members: [member({})] }), null);
    expect(c).toEqual({ status: "unknown", authMode: null });
  });

  it("a network failure gives unknown and never rejects", async () => {
    const request: DaemonRequest = async () => {
      throw new TypeError("Failed to fetch");
    };
    await expect(loadInstanceCaller(request, "none")).resolves.toEqual({ status: "unknown", authMode: "none" });
  });

  it("isOwner is false while loading", () => {
    expect(isOwner({ status: "loading" })).toBe(false);
  });
});

describe("authModeOf", () => {
  it("maps all five statuses", () => {
    expect(authModeOf({ status: "local", sessionExpired: false })).toBe("none");
    expect(authModeOf({ status: "signed_out", sessionExpired: false })).toBe("session");
    expect(
      authModeOf({
        status: "signed_in",
        sessionExpired: false,
        user: { id: "u", email: "a@example.com", name: "Ada" },
        organizationId: "inst",
      } as CloudAuthState),
    ).toBe("session");
    expect(authModeOf({ status: "loading", sessionExpired: false })).toBeNull();
    expect(authModeOf({ status: "error", sessionExpired: false })).toBeNull();
  });
});

describe("useInstanceCaller", () => {
  it("loads, then reloads after reloadInstanceCaller()", async () => {
    let role = "owner";
    const request = fakeRequest({ members: () => [member({ role })] });
    const store = fakeStore({ status: "local", sessionExpired: false });
    const { result } = renderHook(() => useInstanceCaller(request, store));
    expect(result.current).toEqual({ status: "loading" });
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", role: "owner", authMode: "none" }));
    const calls = request.mock.calls.length;

    role = "editor";
    act(() => reloadInstanceCaller());
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", role: "editor" }));
    expect(request.mock.calls.length).toBeGreaterThan(calls);
  });

  it("reruns when the auth mode changes", async () => {
    const request = fakeRequest({ members: [member({})] });
    const store = fakeStore({ status: "loading", sessionExpired: false });
    const { result } = renderHook(() => useInstanceCaller(request, store));
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", authMode: "session" }));
    act(() => store.set({ status: "local", sessionExpired: false }));
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", authMode: "none" }));
  });

  it("discards a stale result", async () => {
    let releaseSlow: (() => void) | undefined;
    const slow = vi.fn<DaemonRequest>(
      (path) =>
        new Promise<Response>((resolve) => {
          const body =
            path === "/v1/identity"
              ? { principalId: "m1", displayName: "Ada", email: null, principalKind: "user" }
              : { members: [member({ role: "owner" })] };
          const prev = releaseSlow;
          releaseSlow = () => {
            prev?.();
            resolve(json(200, body));
          };
        }),
    );
    const fast = fakeRequest({ members: [member({ role: "commenter" })] });
    const store = fakeStore({ status: "local", sessionExpired: false });
    const { result, rerender } = renderHook(({ req }) => useInstanceCaller(req, store), {
      initialProps: { req: slow as DaemonRequest },
    });
    rerender({ req: fast });
    await waitFor(() => expect(result.current).toMatchObject({ status: "ready", role: "commenter" }));
    await act(async () => {
      releaseSlow?.();
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(result.current).toMatchObject({ status: "ready", role: "commenter" });
  });
});
