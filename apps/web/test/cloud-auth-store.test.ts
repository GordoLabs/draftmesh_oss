// @vitest-environment jsdom
//
// Unit tests for cloud-auth-store.ts (AUTH-005).
//
// Covered:
//   1. load() 404 -> status "local" (server has no cloud auth configured).
//   2. load() 200 {signedIn:false} -> status "signed_out".
//   3. load() 200 {signedIn:true, user} -> status "signed_in" with user.
//   4. load() network error -> status "error"; never throws.
//   5. load() AbortError -> no state update; never throws.
//   6. signOut(): reads __Host-dm_csrf cookie, POST /auth/logout, clears to signed_out.
//   7. signOut() network rejection -> UI still clears to signed_out (fail-safe).
//   8. markSessionExpired() -> sessionExpired=true, status "signed_out".
//   9. Defensive parse: malformed 200 body -> status "error".

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCloudAuthStore } from "../src/workspaces/cloud-auth-store";

afterEach(() => {
  vi.restoreAllMocks();
  // Clear cookies set during tests.
  document.cookie = "dm_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * jsdom's cookie jar refuses a `__Host-` cookie on its http test origin (the
 * prefix demands Secure), so the browser's view of document.cookie is stubbed.
 * restoreAllMocks in afterEach puts the real getter back.
 */
function stubDocumentCookie(value: string): void {
  vi.spyOn(document, "cookie", "get").mockReturnValue(value);
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function meSignedInResponse(user: { id: string; email: string; name: string | null }): Response {
  return jsonResponse({ signedIn: true, user, organizationId: "org-1" }, 200);
}

function meSignedOutResponse(): Response {
  return jsonResponse({ signedIn: false }, 200);
}

function me404Response(): Response {
  return jsonResponse({ code: "not_found" }, 404);
}

// ---------------------------------------------------------------------------
// 1. load() 404 -> "local"
// ---------------------------------------------------------------------------

describe("load(): 404 -> status 'local'", () => {
  it("sets status to 'local' when /v1/auth/me returns 404", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(me404Response());
    const store = createCloudAuthStore();

    await store.load();

    expect(fetchSpy).toHaveBeenCalledWith(
      "/v1/auth/me",
      expect.objectContaining({ credentials: "include" })
    );
    const state = store.getState();
    expect(state.status).toBe("local");
    expect(state.sessionExpired).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. load() 200 {signedIn:false} -> "signed_out"
// ---------------------------------------------------------------------------

describe("load(): 200 signedIn:false -> status 'signed_out'", () => {
  it("sets status to 'signed_out' for a 200 not-signed-in response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(meSignedOutResponse());
    const store = createCloudAuthStore();

    await store.load();

    const state = store.getState();
    expect(state.status).toBe("signed_out");
  });
});

// ---------------------------------------------------------------------------
// 3. load() 200 {signedIn:true, user} -> "signed_in"
// ---------------------------------------------------------------------------

describe("load(): 200 signedIn:true -> status 'signed_in'", () => {
  it("sets status to 'signed_in' with the parsed user", async () => {
    const user = { id: "u-1", email: "alice@example.com", name: "Alice" };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(meSignedInResponse(user));
    const store = createCloudAuthStore();

    await store.load();

    const state = store.getState();
    expect(state.status).toBe("signed_in");
    if (state.status === "signed_in") {
      expect(state.user.id).toBe("u-1");
      expect(state.user.email).toBe("alice@example.com");
      expect(state.user.name).toBe("Alice");
    }
  });

  it("accepts a user with name:null", async () => {
    const user = { id: "u-2", email: "bob@example.com", name: null };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(meSignedInResponse(user));
    const store = createCloudAuthStore();

    await store.load();

    const state = store.getState();
    expect(state.status).toBe("signed_in");
    if (state.status === "signed_in") {
      expect(state.user.name).toBeNull();
    }
  });

  it("never sets status to 'error' for a valid signed-in body", async () => {
    const user = { id: "u-3", email: "carol@example.com", name: "Carol" };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(meSignedInResponse(user));
    const store = createCloudAuthStore();

    await store.load();

    expect(store.getState().status).not.toBe("error");
  });
});

// ---------------------------------------------------------------------------
// 4. load() network error -> "error"; never throws
// ---------------------------------------------------------------------------

describe("load(): network error -> status 'error'", () => {
  it("sets status to 'error' on a transport failure; does not throw", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("network failure"));
    const store = createCloudAuthStore();

    await expect(store.load()).resolves.toBeUndefined();

    expect(store.getState().status).toBe("error");
  });

  it("sets status to 'error' on malformed JSON body", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("{bad json", { status: 200 })
    );
    const store = createCloudAuthStore();

    await store.load();

    expect(store.getState().status).toBe("error");
  });
});

// ---------------------------------------------------------------------------
// 5. load() AbortError -> no state update
// ---------------------------------------------------------------------------

describe("load(): AbortError -> no state update", () => {
  it("does not update state when the request is aborted (unmount)", async () => {
    const controller = new AbortController();
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(abortErr);

    const store = createCloudAuthStore();
    // Record initial state (loading after construction, before any load)
    const initialStatus = store.getState().status;

    await store.load(controller.signal);

    // State must still be "loading" — AbortError is swallowed, not treated as error.
    expect(store.getState().status).toBe(initialStatus);
  });

  it("does not throw on AbortError", async () => {
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    vi.spyOn(globalThis, "fetch").mockRejectedValue(abortErr);
    const store = createCloudAuthStore();

    await expect(store.load()).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 6. signOut(): reads __Host-dm_csrf cookie, top-level form POST navigation to
//    /auth/logout (NOT fetch — the browser must follow the 302 into the
//    WorkOS logout endpoint to revoke the hosted SSO session), clears to
//    signed_out.
// ---------------------------------------------------------------------------

describe("signOut(): navigates via form POST with CSRF token, clears to signed_out", () => {
  async function signedInStore(
    submitLogoutFormFn?: (csrfToken: string) => void
  ): Promise<ReturnType<typeof createCloudAuthStore>> {
    const user = { id: "u-1", email: "alice@example.com", name: "Alice" };
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(meSignedInResponse(user));
    const store = createCloudAuthStore(undefined, submitLogoutFormFn);
    await store.load();
    expect(store.getState().status).toBe("signed_in");
    return store;
  }

  it("reads __Host-dm_csrf cookie and passes it to the logout form submit", async () => {
    const submitSpy = vi.fn();
    const store = await signedInStore(submitSpy);
    stubDocumentCookie("__Host-dm_csrf=test-token-abc");

    await store.signOut();

    expect(submitSpy).toHaveBeenCalledWith("test-token-abc");
  });

  // #1083: the pre-rename name is read for one release, the new name wins.
  it("falls back to the legacy dm_csrf cookie when __Host-dm_csrf is absent", async () => {
    const submitSpy = vi.fn();
    const store = await signedInStore(submitSpy);
    document.cookie = "dm_csrf=legacy-tok";

    await store.signOut();

    expect(submitSpy).toHaveBeenCalledWith("legacy-tok");
  });

  it("prefers __Host-dm_csrf over the legacy dm_csrf cookie", async () => {
    const submitSpy = vi.fn();
    const store = await signedInStore(submitSpy);
    stubDocumentCookie("dm_csrf=legacy-tok; __Host-dm_csrf=host-tok");

    await store.signOut();

    expect(submitSpy).toHaveBeenCalledWith("host-tok");
  });

  it("does NOT use fetch for logout (navigation is required for SSO revocation)", async () => {
    const store = await signedInStore(vi.fn());
    stubDocumentCookie("__Host-dm_csrf=tok");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await store.signOut();

    expect(fetchSpy).not.toHaveBeenCalledWith("/auth/logout", expect.anything());
  });

  it("clears status to 'signed_out' after triggering logout navigation", async () => {
    const store = await signedInStore(vi.fn());
    stubDocumentCookie("__Host-dm_csrf=tok");

    await store.signOut();

    expect(store.getState().status).toBe("signed_out");
  });

  it("logs a warning and still clears to signed_out when the navigation throws (fail-safe)", async () => {
    const store = await signedInStore(() => {
      throw new Error("no document");
    });
    stubDocumentCookie("__Host-dm_csrf=tok");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(store.signOut()).resolves.toBeUndefined();

    expect(store.getState().status).toBe("signed_out");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("sign_out_rejected"),
      expect.any(Error)
    );
  });

  it("default submit builds and submits a form POST to /auth/logout with the csrf field", async () => {
    const store = await signedInStore(); // no injection -> real form path
    stubDocumentCookie("__Host-dm_csrf=form-tok");
    const submitted: HTMLFormElement[] = [];
    const submitImpl = vi
      .spyOn(HTMLFormElement.prototype, "submit")
      .mockImplementation(function (this: HTMLFormElement) {
        submitted.push(this);
      });

    await store.signOut();

    expect(submitted).toHaveLength(1);
    const form = submitted[0]!;
    expect(form.method.toLowerCase()).toBe("post");
    expect(form.getAttribute("action")).toBe("/auth/logout");
    const input = form.querySelector<HTMLInputElement>('input[name="csrf"]');
    expect(input?.value).toBe("form-tok");
    submitImpl.mockRestore();
    form.remove();
  });
});

// ---------------------------------------------------------------------------
// 7. markSessionExpired()
// ---------------------------------------------------------------------------

describe("markSessionExpired()", () => {
  it("sets sessionExpired=true and status 'signed_out'", async () => {
    const user = { id: "u-1", email: "alice@example.com", name: "Alice" };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(meSignedInResponse(user));
    const store = createCloudAuthStore();
    await store.load();
    expect(store.getState().status).toBe("signed_in");

    store.markSessionExpired();

    const state = store.getState();
    expect(state.status).toBe("signed_out");
    expect(state.sessionExpired).toBe(true);
  });

  it("notifies subscribers when called", async () => {
    const user = { id: "u-1", email: "alice@example.com", name: "Alice" };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(meSignedInResponse(user));
    const store = createCloudAuthStore();
    await store.load();

    const listener = vi.fn();
    store.subscribe(listener);
    store.markSessionExpired();

    expect(listener).toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 8. Defensive parse: malformed 200 body -> "error"
// ---------------------------------------------------------------------------

describe("load(): defensive parse of malformed 200 bodies", () => {
  it("malformed signedIn:true body with missing user id -> 'error'", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ signedIn: true, user: { email: "x@example.com", name: "X" } }, 200)
    );
    const store = createCloudAuthStore();
    await store.load();
    expect(store.getState().status).toBe("error");
  });

  it("body with signedIn: 'yes' (invalid type) -> 'error'", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ signedIn: "yes" }, 200)
    );
    const store = createCloudAuthStore();
    await store.load();
    expect(store.getState().status).toBe("error");
  });

  it("null body -> 'error'", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse(null, 200)
    );
    const store = createCloudAuthStore();
    await store.load();
    expect(store.getState().status).toBe("error");
  });
});

describe("optional organization name", () => {
  it("carries a member-readable organization name from /auth/me", async () => {
    const store = createCloudAuthStore(async () => jsonResponse({ signedIn: true, user: { id: "u1", email: "u@example.com", name: "Uma" }, organizationId: "org_1", organizationName: "Acme" }, 200));
    await store.load();
    expect(store.getState()).toMatchObject({ status: "signed_in", organizationId: "org_1", organizationName: "Acme" });
  });

  it("refuses an invalid organization name rather than rendering it", async () => {
    const store = createCloudAuthStore(async () => jsonResponse({ signedIn: true, user: { id: "u1", email: "u@example.com", name: "Uma" }, organizationId: "org_1", organizationName: 7 }, 200));
    await store.load();
    expect(store.getState().status).toBe("error");
  });
});
