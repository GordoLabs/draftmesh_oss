// Cloud auth store (AUTH-005).
//
// Probes GET /v1/auth/me to determine whether this is a cloud surface (200)
// or a local-only surface (404). Manages cloud sign-out via a top-level form
// POST navigation to /auth/logout with a CSRF token (from the non-HttpOnly
// __Host-dm_csrf cookie) as a form field, so the browser follows the 302 into the
// WorkOS logout endpoint and the hosted SSO session is actually revoked.
//
// Honesty invariants:
//   1. NEVER throws from load() or signOut(). Failures -> "error" / "signed_out".
//   2. 404 from GET /v1/auth/me -> status "local" (no cloud auth on server).
//   3. AbortError from load() -> no state change (unmount-safe).
//   4. signOut() network failure still clears UI to "signed_out" (fail toward signed_out).
//   5. Defensive JSON parsing — malformed body -> "error".
//   6. No raw tokens in state; user fields are display-only hints, never trusted.

import { clearEditRecovery } from "./edit-recovery";

export interface CloudUser {
  id: string;
  email: string;
  name: string | null;
}

export type CloudAuthState =
  | { status: "loading"; sessionExpired: boolean }
  | { status: "local"; sessionExpired: boolean }
  | { status: "signed_out"; sessionExpired: boolean }
  | {
      status: "signed_in";
      user: CloudUser;
      /**
       * The organization this SESSION is scoped to, or null for a PERSONAL
       * (org-less) session — the state a user is in between signing up and
       * being granted an organization (MT-007, ADR-020 §1).
       *
       * A property of the session, not of the user: the same person can hold
       * a personal session while already owning an org (fulfillment cannot
       * rewrite a sealed cookie — epic README decision 2a), which is exactly
       * why this sits beside `user` rather than inside it.
       *
       * Read it POSITIVELY. `null` means the server said `null`; a body that
       * omits the key or sends a non-string is malformed and lands in
       * `error`, so an affordance gated on "org-less" can never be lit by a
       * body this client did not understand.
       */
      organizationId: string | null;
      organizationName?: string | null;
      sessionExpired: boolean;
    }
  | { status: "error"; sessionExpired: boolean };

export interface CloudAuthStore {
  getState(): CloudAuthState;
  subscribe(fn: () => void): () => void;
  /**
   * Probe GET /v1/auth/me (credentials: include).
   *   404 -> "local" (server has no cloud auth configured).
   *   200 + signedIn:true  -> "signed_in".
   *   200 + signedIn:false -> "signed_out".
   *   Network / parse failure -> "error".
   *   AbortError -> no state update (unmount-safe).
   * Never rejects.
   */
  load(signal?: AbortSignal): Promise<void>;
  /**
   * Sign out via a top-level form POST navigation to /auth/logout carrying
   * the __Host-dm_csrf cookie value as a form field. The browser follows the
   * server's 302 into the WorkOS logout endpoint, revoking the hosted SSO
   * session, and lands back on the sign-in surface.
   * On any result (including navigation failure): status -> "signed_out".
   * Never rejects.
   */
  signOut(): Promise<void>;
  /**
   * Called externally when a downstream request observed a 401 while signed in.
   * Sets sessionExpired=true and status "signed_out".
   */
  markSessionExpired(): void;
}

// ---------------------------------------------------------------------------
// Internal status variant (sessionExpired is tracked separately)
// ---------------------------------------------------------------------------

type StatusVariant =
  | { status: "loading" }
  | { status: "local" }
  | { status: "signed_out" }
  | { status: "signed_in"; user: CloudUser; organizationId: string | null; organizationName?: string | null }
  | { status: "error" };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Defensive parse of GET /v1/auth/me 200 body.
 * Returns null when the body is malformed or missing required fields.
 */
function parseMeResponse(
  raw: unknown
):
  | { kind: "signed_out" }
  | { kind: "signed_in"; user: CloudUser; organizationId: string | null; organizationName?: string | null }
  | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;

  if (rec["signedIn"] === false) {
    return { kind: "signed_out" };
  }

  if (rec["signedIn"] === true) {
    const user = rec["user"];
    if (user === null || typeof user !== "object" || Array.isArray(user)) return null;
    const u = user as Record<string, unknown>;
    const id = u["id"];
    const email = u["email"];
    const name = u["name"];
    if (typeof id !== "string" || id === "") return null;
    if (typeof email !== "string" || email === "") return null;
    // name: string or null; undefined is treated as null; number/object is malformed.
    if (name !== null && name !== undefined && typeof name !== "string") return null;
    // organizationId: REQUIRED, and either a string or a literal null. Unlike
    // `name` above, a missing key is NOT tolerated: the server writes this
    // field unconditionally on every signed-in body, and the affordance that
    // reads it (MT-007's "Create an organization…") is shown precisely when
    // the value is null. Guessing "personal" from an absent key would light a
    // personal-only door for an org member on a server we do not understand.
    const organizationId = rec["organizationId"];
    if (organizationId !== null && typeof organizationId !== "string") return null;
    const organizationName = rec["organizationName"];
    if (organizationName !== undefined && organizationName !== null && typeof organizationName !== "string") return null;

    return {
      kind: "signed_in",
      user: { id, email, name: typeof name === "string" ? name : null },
      organizationId,
      ...(organizationName === undefined ? {} : { organizationName: organizationName as string | null }),
    };
  }

  return null;
}

/**
 * Read the CSRF cookie value. Returns "" when not found or in non-browser env.
 * `__Host-dm_csrf` wins; the pre-#1083 `dm_csrf` is a one-release fallback
 * for browsers signed in before the rename (the server reads the same pair).
 */
function readCsrfCookie(): string {
  if (typeof document === "undefined") return "";
  let legacy = "";
  const parts = document.cookie.split(";");
  for (const part of parts) {
    const trimmed = part.trim();
    if (trimmed.startsWith("__Host-dm_csrf=")) {
      return trimmed.slice("__Host-dm_csrf=".length);
    }
    if (legacy === "" && trimmed.startsWith("dm_csrf=")) {
      legacy = trimmed.slice("dm_csrf=".length);
    }
  }
  return legacy;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Sign out via a top-level form POST navigation (not fetch). The server's
 * /auth/logout responds 302 to the WorkOS hosted logout URL; only a real
 * browser navigation follows that cross-origin redirect, which is what
 * revokes the WorkOS SSO session. A background fetch clears the first-party
 * cookies but leaves the WorkOS session alive, so the next page load
 * silently re-authenticates. The CSRF token travels as a form field because
 * form navigations cannot set custom headers.
 */
function submitLogoutForm(csrfToken: string): void {
  const form = document.createElement("form");
  form.method = "post";
  form.action = "/auth/logout";
  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "csrf";
  input.value = csrfToken;
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
}

function buildState(v: StatusVariant, expired: boolean): CloudAuthState {
  return { ...v, sessionExpired: expired } as CloudAuthState;
}

/**
 * Create a cloud auth store.
 *
 * @param fetchFn - Optional fetch-compatible function for making requests.
 *   In the daemon-backed desktop the DaemonRequest is passed here so that
 *   GET /v1/auth/me routes through the same authenticated channel as other
 *   daemon requests and so tests can inject a stub (`mswFetch` in apps/web/test). Defaults to globalThis.fetch for same-origin cloud deployments.
 */
export function createCloudAuthStore(
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>,
  submitLogoutFormFn?: (csrfToken: string) => void
): CloudAuthStore {
  const effectiveFetch = fetchFn ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const submitFn = submitLogoutFormFn ?? submitLogoutForm;
  let variant: StatusVariant = { status: "loading" };
  let sessionExpiredFlag = false;
  // cachedState is the stable reference returned by getState(). useSyncExternalStore
  // uses Object.is to detect changes, so getState() must return the same reference
  // when nothing has changed (a new object on every call causes infinite re-renders).
  let cachedState: CloudAuthState = buildState(variant, sessionExpiredFlag);
  const listeners = new Set<() => void>();

  function getState(): CloudAuthState {
    return cachedState;
  }

  function setVariant(next: StatusVariant): void {
    variant = next;
    cachedState = buildState(variant, sessionExpiredFlag);
    notify();
  }

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // subscriber errors are swallowed to preserve state-machine integrity
      }
    }
  }

  async function doLoad(signal?: AbortSignal): Promise<void> {
    setVariant({ status: "loading" });

    let res: Response;
    try {
      res = await effectiveFetch("/v1/auth/me", { credentials: "include", signal });
    } catch (err) {
      if ((err as { name?: string } | null)?.name === "AbortError") {
        // Unmount abort — no state update.
        return;
      }
      console.warn("[web.cloud_auth.load_failed] transport error", err); // eslint-disable-line no-console
      setVariant({ status: "error" });
      return;
    }

    if (res.status === 404) {
      // 404 = server has no cloud auth configured -> local surface.
      setVariant({ status: "local" });
      return;
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      console.warn("[web.cloud_auth.load_failed] body parse error"); // eslint-disable-line no-console
      setVariant({ status: "error" });
      return;
    }

    if (!res.ok) {
      console.warn("[web.cloud_auth.load_failed] non-ok response", res.status); // eslint-disable-line no-console
      setVariant({ status: "error" });
      return;
    }

    const parsed = parseMeResponse(body);
    if (parsed === null) {
      console.warn("[web.cloud_auth.load_failed] malformed body"); // eslint-disable-line no-console
      setVariant({ status: "error" });
      return;
    }

    if (parsed.kind === "signed_out") {
      setVariant({ status: "signed_out" });
    } else {
      setVariant({
        status: "signed_in",
        user: parsed.user,
        organizationId: parsed.organizationId,
        ...(parsed.organizationName === undefined ? {} : { organizationName: parsed.organizationName }),
      });
    }
  }

  async function doSignOut(): Promise<void> {
    clearEditRecovery(true);
    const csrfToken = readCsrfCookie();
    try {
      submitFn(csrfToken);
    } catch (err) {
      console.warn("[web.cloud_auth.sign_out_rejected] logout navigation failed", err); // eslint-disable-line no-console
    }
    // Clear UI state regardless of navigation outcome (fail toward signed_out).
    setVariant({ status: "signed_out" });
  }

  return {
    getState,
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    load(signal?: AbortSignal): Promise<void> {
      return doLoad(signal).catch((err: unknown) => {
        console.warn("[web.cloud_auth.load_failed] unexpected error", err); // eslint-disable-line no-console
        setVariant({ status: "error" });
      });
    },
    signOut(): Promise<void> {
      return doSignOut().catch((err: unknown) => {
        console.warn("[web.cloud_auth.sign_out_failed] unexpected error", err); // eslint-disable-line no-console
        setVariant({ status: "signed_out" });
      });
    },
    markSessionExpired(): void {
      sessionExpiredFlag = true;
      // Update cachedState with the new sessionExpired flag before notifying.
      cachedState = buildState({ status: "signed_out" }, sessionExpiredFlag);
      variant = { status: "signed_out" };
      notify();
    },
  };
}
