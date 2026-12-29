/**
 * The OSS `oidc` / `workos` AuthProvider (Phase 6, p6-external-provider): redirect-based sign-in
 * through an upstream identity provider, with DraftMesh-owned sessions.
 *
 * The upstream (providers/oidc.ts or providers/workos.ts) only builds the authorization URL, runs the
 * code exchange and reports who the person is. Everything else is here:
 *  - the PKCE verifier, `state` and `nonce`, held server-side in a single-use PendingStore record
 *    named by a random id in a short-lived HttpOnly, SameSite=Lax flow cookie;
 *  - `/auth/callback`: find the flow (none → rate limit, expired) → constant-time `state` check (BEFORE any upstream
 *    call) → per-client and global exchange ceilings (a refusal leaves the flow and its cookie for a retry) → take the
 *    flow → code exchange → membership policy (external-membership.ts) → session cookies;
 *  - bounded anonymous work: flow creation is limited per client key and globally (so a flood can never evict a
 *    live flow), and upstream code exchanges per client key and globally (client-rate-limit.ts). Per-key limits
 *    that could refuse real people are skipped on a shared (proxy) key;
 *  - first-run owner setup through the printed setup link, invite acceptance, and sign-out.
 *
 * Sessions are exactly builtin's: the same MetaStore sessions, cookies, `authenticate()` and `me()`.
 *
 * Security rules this file keeps:
 *  - The callback redirects only to the flow record's `returnTo` (sanitizeReturnTo output), never to
 *    anything in the callback query.
 *  - The setup token is consumed only by MetaStore.claimOwner at the callback; opening the link
 *    starts nothing but a flow. Refusal pages create no rows.
 *  - Sign-out requires the session csrf (double submit); the front applies the Origin rule.
 *  - Every page and redirect carries PAGE_SECURITY_HEADERS; every interpolated value is escaped
 *    (renderMessagePage escapes title, message and link).
 *  - No log line carries a code, state, nonce, verifier, id_token, session token, sessionRef or
 *    request URL: only the route, an error class and the upstream failure reason enum.
 */

import type * as http from "node:http";
import { clientKeyInfo, createSlidingWindowLimiter, type ClientKeyInfo } from "../client-rate-limit.js";
import type {
  AuthenticatedMember,
  AuthMeBody,
  AuthProviderContext,
} from "../provider.js";
import { createPendingStore } from "../pending-store.js";
import { codeChallengeS256, constantTimeEqual, generateCodeVerifier, generateNonce, generateState } from "../pkce.js";
import { sanitizeReturnTo } from "../return-to.js";
import { createBuiltinAuthCore } from "./builtin-core.js";
import type { DirectorySync } from "./directory-sync.js";
import {
  ERROR_MESSAGES,
  PAGE_SECURITY_HEADERS,
  readForm,
  renderMessagePage,
  pageSender,
  sendRedirect,
  tokensEqual,
} from "./builtin-pages.js";
import {
  checkInviteToken,
  checkSetupToken,
  signInExternal,
  type ExternalSignInError,
  type ExternalSignInIntent,
  type ExternalSignInResult,
} from "./external-membership.js";
import {
  UpstreamAuthError,
  type ExternalAuthProvider,
  type ExternalProviderOptions,
  type UpstreamIdentityProvider,
} from "./external-types.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Lifetime of a pending sign-in flow (and of its cookie). */
export const AUTH_FLOW_TTL_MS = 10 * 60_000;
/** Every limiter below counts over a sliding 60 s window. */
export const AUTH_RATE_WINDOW_MS = 60_000;
/**
 * Flows started (GET /auth/login, and the setup and invite links' continue step) per client key per
 * window. The client key is the socket peer, or with server.trustedProxy (and a proxy-range peer) the
 * right-most public X-Forwarded-For address; IPv6 keys are the /64 (client-rate-limit.ts). Not applied on a shared
 * key (a loopback or private socket peer: most likely the reverse proxy everyone comes through),
 * where it would be a budget any caller could spend for everyone; FLOW_CREATE_GLOBAL_LIMIT holds.
 */
export const LOGIN_RATE_LIMIT = 60;
/**
 * Flows started by everyone together per window. Sized against AUTH_FLOW_MAX so that
 * FLOW_CREATE_GLOBAL_LIMIT × (AUTH_FLOW_TTL_MS / AUTH_RATE_WINDOW_MS) ≤ AUTH_FLOW_MAX: the pending
 * store can then never be full of live flows, so a flood (from any number of client keys) can never
 * evict a real person's flow inside its lifetime. A flood can only make new sign-ins wait (429).
 */
export const FLOW_CREATE_GLOBAL_LIMIT = 1000;
/** Most pending flows held at once (see FLOW_CREATE_GLOBAL_LIMIT: never reached by live flows). */
export const AUTH_FLOW_MAX = 10_000;
/**
 * Callbacks that name no live flow, per client key per window. A callback on a live flow is not
 * limited per key: without server.trustedProxy every caller behind the TLS proxy shares one key, so
 * a per-key budget there is one an attacker could spend to lock real sign-ins out. What bounds the
 * callbacks that do carry a live flow (and the right `state`) is UPSTREAM_EXCHANGE_LIMIT.
 */
export const CALLBACK_RATE_LIMIT = 30;
/**
 * Upstream code exchanges (calls to the IdP's token endpoint under DraftMesh's client credentials)
 * per window, for the whole instance. High enough for real sign-in bursts (five a second, sustained);
 * beyond it a callback is answered 429 with Retry-After before anything reaches the upstream, and
 * the flow and its cookie are left alone so the same callback can be retried.
 */
export const UPSTREAM_EXCHANGE_LIMIT = 300;
/**
 * Upstream code exchanges per client key per window (not applied on a shared key, see
 * LOGIN_RATE_LIMIT). Anyone can mint a flow and read its `state` from the authorize redirect without
 * visiting the IdP, so a junk callback costs an attacker one flow; this cap is what keeps a handful
 * of addresses from spending UPSTREAM_EXCHANGE_LIMIT for everyone. Sized so that
 * UPSTREAM_EXCHANGE_LIMIT / EXCHANGE_RATE_LIMIT ≥ FLOW_CREATE_GLOBAL_LIMIT / LOGIN_RATE_LIMIT: locking
 * everyone out of exchanges takes at least as many client keys as locking them out of starting one.
 * On a shared key (behind a proxy without server.trustedProxy, so every caller has the proxy's
 * address) this cap does nothing: one caller can keep UPSTREAM_EXCHANGE_LIMIT full with junk
 * callbacks on flows it minted, and a real person back from the IdP waits on 429s. Configure
 * server.trustedProxy behind a proxy that appends X-Forwarded-For.
 */
export const EXCHANGE_RATE_LIMIT = 15;
/** Most client keys any one per-key limiter holds; a new key beyond this is refused, never evicting. */
export const RATE_LIMIT_MAX_KEYS = 10_000;

/** Overrides for the limits above (tests use small ones). */
export interface ExternalRateLimits {
  loginPerClient: number;
  flowCreateGlobal: number;
  callbackPerClient: number;
  exchangePerClient: number;
  exchangesGlobal: number;
  maxKeys: number;
}

/** createExternalAuthProvider's options: the upstream-facing ones plus the request-bounding ones. */
export interface ExternalAuthProviderOptions extends ExternalProviderOptions {
  /** server.trustedProxy: from a proxy-range peer, key the limiters on the right-most public X-Forwarded-For entry. Default false. */
  trustedProxy?: boolean;
  /** auth.allowRegistration: an uninvited sign-in becomes a request an owner decides. Default false. */
  allowRegistration?: boolean;
  /** Present when the upstream has a directory: its organization's people join and leave with it. */
  directory?: DirectorySync;
  limits?: Partial<ExternalRateLimits>;
}
const MAX_CODE_LENGTH = 2048;
const MAX_DRAIN_BYTES = 1024 * 1024;
/** kv namespace holding the upstream's sign-out reference, keyed by DraftMesh session id. */
const KV_SESSION_REF = "auth_session_ref";
const IDP_ERROR_CODE = /^[a-z_]{1,64}$/;
const SIGNED_OUT_PATH = "/auth/login?signed_out=1";
/** Starts a sign-in that asks the upstream which account to use, instead of reusing its session. */
const SWITCH_ACCOUNT_PATH = "/auth/login?switch_account=1";

/** The external provider's routes, "METHOD /path". `ownsRoute` is true for exactly these. */
export const EXTERNAL_ROUTES: readonly string[] = Object.freeze([
  "GET /auth/login",
  "GET /auth/callback",
  "GET /auth/setup",
  "GET /auth/invite",
  "POST /auth/logout",
]);

const ROUTE_SET: ReadonlySet<string> = new Set(EXTERNAL_ROUTES);

/** The flow cookie's name for a public origin: `__Host-` prefixed (and Secure) on https. */
export function flowCookieName(publicOrigin: string): "__Host-dm_auth_flow" | "dm_auth_flow" {
  return isHttps(publicOrigin) ? "__Host-dm_auth_flow" : "dm_auth_flow";
}

function isHttps(publicOrigin: string): boolean {
  try {
    return new URL(publicOrigin).protocol === "https:";
  } catch {
    return /^https:/i.test(publicOrigin.trim());
  }
}

interface Flow {
  state: string;
  nonce: string;
  verifier: string;
  intent: ExternalSignInIntent;
  returnTo: string;
  createdAt: number;
}

type Req = http.IncomingMessage;
type Res = http.ServerResponse;

// ---------------------------------------------------------------------------
// Small request helpers (copied: builtin-pages keeps these private)
// ---------------------------------------------------------------------------

function userAgentOf(req: Req): string | null {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" && ua !== "" ? ua : null;
}

/** Read and discard (up to MAX_DRAIN_BYTES of) a body we are not going to parse. */
function drain(req: Req): Promise<void> {
  return new Promise((resolve) => {
    if (req.complete || req.readableEnded) {
      resolve();
      return;
    }
    let seen = 0;
    const done = (): void => {
      req.off("data", onData);
      req.off("end", done);
      req.off("error", done);
      req.off("close", done);
      resolve();
    };
    const onData = (chunk: Buffer): void => {
      seen += chunk.length;
      if (seen > MAX_DRAIN_BYTES) {
        req.pause();
        done();
      }
    };
    req.on("data", onData);
    req.on("end", done);
    req.on("error", done);
    req.on("close", done);
    req.resume();
  });
}

/** The single value of a query parameter; null when absent or repeated. */
function single(url: URL, name: string): string | null {
  const values = url.searchParams.getAll(name);
  return values.length === 1 ? (values[0] ?? null) : null;
}

/** The flow id from the Cookie header: null when the name is absent, repeated or empty. */
function readFlowCookie(header: string | string[] | undefined, name: string): string | null {
  const joined = Array.isArray(header) ? header.join("; ") : header;
  if (typeof joined !== "string" || joined === "") return null;
  let found: string | null = null;
  let count = 0;
  for (const pair of joined.split(";")) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    if (pair.slice(0, eq).trim() !== name) continue;
    count += 1;
    found = pair.slice(eq + 1).trim();
  }
  if (count !== 1 || found === null || found === "") return null;
  return found;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export function createExternalAuthProvider(
  ctx: AuthProviderContext,
  upstream: UpstreamIdentityProvider,
  opts: ExternalAuthProviderOptions,
): ExternalAuthProvider {
  const core = createBuiltinAuthCore(ctx);
  const meta = ctx.meta;
  const kind = upstream.kind;
  const now = (): number => ctx.now?.() ?? Date.now();
  const flows = createPendingStore<Flow>({ ttlMs: AUTH_FLOW_TTL_MS, maxEntries: AUTH_FLOW_MAX, now });

  const origin = (): string => ctx.publicOrigin().replace(/\/+$/, "");
  const redirectUri = (): string => `${origin()}/auth/callback`;

  // ---- flow cookie -------------------------------------------------------

  const flowCookie = (value: string, maxAgeSeconds: number): string => {
    const parts = [
      `${flowCookieName(ctx.publicOrigin())}=${value}`,
      "Path=/",
      "HttpOnly",
      // Lax is required: the IdP returns by a top-level cross-site GET, which Strict would strip.
      "SameSite=Lax",
      `Max-Age=${maxAgeSeconds}`,
    ];
    if (isHttps(ctx.publicOrigin())) parts.push("Secure");
    return parts.join("; ");
  };
  const clearFlowCookie = (): string => flowCookie("", 0);

  // ---- rate limits (sliding 60 s; see the constants) ----------------------

  const limits: ExternalRateLimits = {
    loginPerClient: opts.limits?.loginPerClient ?? LOGIN_RATE_LIMIT,
    flowCreateGlobal: opts.limits?.flowCreateGlobal ?? FLOW_CREATE_GLOBAL_LIMIT,
    callbackPerClient: opts.limits?.callbackPerClient ?? CALLBACK_RATE_LIMIT,
    exchangePerClient: opts.limits?.exchangePerClient ?? EXCHANGE_RATE_LIMIT,
    exchangesGlobal: opts.limits?.exchangesGlobal ?? UPSTREAM_EXCHANGE_LIMIT,
    maxKeys: opts.limits?.maxKeys ?? RATE_LIMIT_MAX_KEYS,
  };
  const trustedProxy = opts.trustedProxy === true;
  const keyOf = (req: Req): ClientKeyInfo => clientKeyInfo(req, trustedProxy);
  const windowed = (limit: number, maxKeys: number) =>
    createSlidingWindowLimiter({ limit, windowMs: AUTH_RATE_WINDOW_MS, maxKeys, now });
  const loginLimiter = windowed(limits.loginPerClient, limits.maxKeys);
  const flowCreateLimiter = windowed(limits.flowCreateGlobal, 1);
  const callbackLimiter = windowed(limits.callbackPerClient, limits.maxKeys);
  const exchangeClientLimiter = windowed(limits.exchangePerClient, limits.maxKeys);
  const exchangeLimiter = windowed(limits.exchangesGlobal, 1);
  const GLOBAL = "*";

  // ---- pages -------------------------------------------------------------

  /** A message page. Values are passed raw: renderMessagePage escapes title, message and link. */
  const sendPage = pageSender(ctx.product);
  const page = (
    req: Req,
    res: Res,
    status: number,
    title: string,
    message: string,
    link?: { href: string; text: string },
    setCookie: readonly string[] = [],
  ): void => {
    sendPage(req, res, status, renderMessagePage(link ? { title, message, link } : { title, message }), setCookie);
  };

  /** A 429 page with Retry-After. `setCookie` lets a callback that already spent its flow clear the cookie. */
  const tooMany = (
    req: Req,
    res: Res,
    retryAfterSeconds: number,
    message: string,
    setCookie: readonly string[] = [],
  ): void => {
    res.setHeader("Retry-After", String(retryAfterSeconds));
    page(req, res, 429, "Too many attempts", message, undefined, setCookie);
  };

  /** Moves between loopback aliases so the flow cookie and the callback share one host. True when it answered. */
  const redirectToCanonicalHost = (req: Req, res: Res, url: URL): boolean => {
    let canonical: string;
    try {
      canonical = new URL(origin()).host.toLowerCase();
    } catch {
      return false;
    }
    const host = typeof req.headers.host === "string" ? req.headers.host.toLowerCase() : "";
    if (host === canonical) return false;
    sendRedirect(req, res, 302, `${origin()}${url.pathname}${url.search}`);
    return true;
  };

  const authenticate = async (req: Req): Promise<AuthenticatedMember | null> => {
    try {
      return await core.authenticateCookie(req.headers.cookie);
    } catch {
      // Contract: never throws on bad input. A store failure reads as "not signed in".
      return null;
    }
  };

  /** Where signing out continues: at the upstream, when it has a session to end, or on the signed-out page. */
  const signOutLocation = async (sessionRef: string | null, switchAccount = false): Promise<string> => {
    try {
      const url = await upstream.signOutUrl({
        sessionRef,
        postLogoutRedirectUri: `${origin()}${SIGNED_OUT_PATH}`,
        ...(switchAccount ? { switchAccount } : {}),
      });
      return url ?? SIGNED_OUT_PATH;
    } catch {
      return SIGNED_OUT_PATH;
    }
  };

  // ---- starting a flow ---------------------------------------------------

  const startFlow = async (
    req: Req,
    res: Res,
    intent: ExternalSignInIntent,
    returnTo: string,
    hints: { loginHint?: string; switchAccount?: boolean } = {},
  ): Promise<void> => {
    // Per client key first, so one key at its limit spends none of the shared budget. Never on a
    // shared (proxy) key: there one caller's 60 requests would refuse every sign-in, invite and the
    // owner's setup.
    const client = keyOf(req);
    const perClient = client.shared ? ({ ok: true } as const) : loginLimiter.hit(client.key);
    const admitted = perClient.ok ? flowCreateLimiter.hit(GLOBAL) : perClient;
    if (!admitted.ok) {
      tooMany(req, res, admitted.retryAfterSeconds, "Too many sign-in attempts. Wait a minute and try again.");
      return;
    }
    const state = generateState();
    const nonce = generateNonce();
    const verifier = generateCodeVerifier();
    let location: string;
    try {
      location = await upstream.authorizationUrl({
        redirectUri: redirectUri(),
        state,
        nonce,
        codeChallenge: codeChallengeS256(verifier),
        ...hints,
      });
    } catch (err) {
      if (!(err instanceof UpstreamAuthError)) throw err;
      ctx.log(`auth: ${kind} sign-in unavailable (${err.reason})`);
      page(
        req,
        res,
        503,
        "Sign-in unavailable",
        `Sign-in is unavailable: DraftMesh could not reach ${upstream.label}. Try again in a minute.`,
      );
      return;
    }
    // Only now, once the upstream answered, is a flow stored.
    const flowId = flows.put({ state, nonce, verifier, intent, returnTo, createdAt: now() });
    // Hand-written (not sendRedirect) so the hop to the IdP carries no Referer at all: the setup and
    // invite tokens sit in the URL of the request that started it.
    res.writeHead(302, {
      ...PAGE_SECURITY_HEADERS,
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": [flowCookie(flowId, Math.floor(AUTH_FLOW_TTL_MS / 1000))],
      Location: location,
      "Content-Length": "0",
    });
    res.end();
  };

  // ---- GET /auth/login ---------------------------------------------------

  const getLogin = async (req: Req, res: Res, url: URL): Promise<void> => {
    if (redirectToCanonicalHost(req, res, url)) return;
    const returnTo = sanitizeReturnTo(url.searchParams.get("return_to")) ?? "/";
    if (await core.setupRequired()) {
      page(req, res, 200, "No owner yet", "DraftMesh has no owner yet. Open the setup link printed in the server's terminal.");
      return;
    }
    if ((await authenticate(req)) !== null) {
      sendRedirect(req, res, 302, returnTo);
      return;
    }
    if (url.searchParams.get("signed_out") === "1") {
      page(req, res, 200, "Signed out", "You are signed out of DraftMesh.", { href: SWITCH_ACCOUNT_PATH, text: "Sign in again" });
      return;
    }
    const switchAccount = url.searchParams.get("switch_account") === "1";
    await startFlow(req, res, { kind: "login" }, returnTo, switchAccount ? { switchAccount } : {});
  };

  // ---- GET /auth/callback ------------------------------------------------

  const getCallback = async (req: Req, res: Res, url: URL): Promise<void> => {
    // Whatever the outcome, the browser's flow cookie is spent, except on an exchange-ceiling 429
    // (the flow is kept for a retry) and a flow-less 429.
    const clear = [clearFlowCookie()];
    const expired = (): void =>
      page(
        req,
        res,
        400,
        "Sign-in expired",
        "This sign-in attempt expired or was started in another browser.",
        { href: "/auth/login", text: "Try again" },
        clear,
      );

    // Find the flow first (without spending it). A callback carrying a live flow is never refused by
    // the flow-less limiter: without server.trustedProxy every callback behind the TLS proxy shares
    // one key, so a budget that anyone could spend (junk callbacks, or callbacks on flows they
    // started themselves) would lock real sign-ins out. Only a callback that names no live flow
    // counts there, and it reaches no upstream. A live flow with the right `state` reaches
    // completeSignIn only within the exchange ceilings (per client key unless shared, and global);
    // minting flows is itself limited (startFlow).
    const flowId = readFlowCookie(req.headers.cookie, flowCookieName(ctx.publicOrigin()));
    const found = flowId === null ? null : flows.peek(flowId);
    if (flowId === null || found === null) {
      const admitted = callbackLimiter.hit(keyOf(req).key);
      if (!admitted.ok) {
        // No flow-cookie clear on a flow-less 429.
        tooMany(req, res, admitted.retryAfterSeconds, "Too many sign-in attempts. Wait a minute and try again.");
        return;
      }
      expired();
      return;
    }
    /** Spends the flow. take() is the single-use gate: of two submits that both passed the peek,
     *  only one gets the record; the other gets null and the expired page. */
    const takeFlow = (): Flow | null => flows.take(flowId);
    // Constant-time, and before anything reaches the upstream.
    if (!constantTimeEqual(single(url, "state"), found.state)) {
      takeFlow();
      expired();
      return;
    }

    if (url.searchParams.has("error")) {
      takeFlow();
      const errorCode = single(url, "error");
      const shown = errorCode !== null && IDP_ERROR_CODE.test(errorCode) ? ` (${errorCode})` : "";
      // Never back to the IdP automatically: the person chooses to try again.
      page(
        req,
        res,
        400,
        "Sign-in cancelled",
        `Sign-in was cancelled or refused at ${upstream.label}.${shown}`,
        { href: SIGNED_OUT_PATH, text: "Try again" },
        clear,
      );
      return;
    }

    const code = single(url, "code");
    if (code === null || code.length < 1 || code.length > MAX_CODE_LENGTH) {
      takeFlow();
      page(
        req,
        res,
        400,
        "Sign-in failed",
        "This sign-in attempt could not be completed.",
        { href: "/auth/login", text: "Try again" },
        clear,
      );
      return;
    }

    // The one call that spends DraftMesh's client credentials at the IdP: bounded per client key
    // (unless the key is a shared proxy) and globally. Both are checked before either is counted, so
    // a refusal spends nothing. A refusal also leaves the flow and its cookie alone: the person has
    // already been round the IdP, and the same callback can be retried after Retry-After.
    const client = keyOf(req);
    const perClient = client.shared ? ({ ok: true } as const) : exchangeClientLimiter.check(client.key);
    const exchange = perClient.ok ? exchangeLimiter.check(GLOBAL) : perClient;
    if (!exchange.ok) {
      ctx.log(`auth: ${kind} sign-in deferred (upstream exchange limit)`);
      tooMany(req, res, exchange.retryAfterSeconds, "Too many sign-ins right now. Wait a minute and try again.");
      return;
    }
    const flow = takeFlow();
    if (flow === null) {
      expired();
      return;
    }
    if (!client.shared) exchangeClientLimiter.hit(client.key);
    exchangeLimiter.hit(GLOBAL);

    let result: ExternalSignInResult;
    let sessionRef: string | null = null;
    try {
      const identity = await upstream.completeSignIn({
        code,
        codeVerifier: flow.verifier,
        nonce: flow.nonce,
        redirectUri: redirectUri(),
      });
      sessionRef = identity.sessionRef || null;
      const belongs = opts.directory !== undefined && (await opts.directory.settle(identity));
      const signIn = (): Promise<ExternalSignInResult> =>
        signInExternal({
          meta,
          cookies: core.cookies(),
          providerKind: kind,
          subjectNamespace: upstream.subjectNamespace,
          identity,
          intent: flow.intent,
          requireVerifiedEmail: opts.requireVerifiedEmail,
          // Someone the organization has is let in, not queued for an owner.
          allowRegistration: opts.allowRegistration === true && !belongs,
          userAgent: userAgentOf(req),
          now: now(),
          log: ctx.log,
        });
      result = await signIn();
      // Only now: an invite, which sets its own role, and the setup link come first.
      if (belongs && !result.ok && result.error === "not_invited") {
        await opts.directory?.admit(identity);
        result = await signIn();
      }
      if (result.ok && sessionRef !== null) {
        try {
          await meta.kv.put(KV_SESSION_REF, result.issued.session.id, sessionRef, null);
        } catch (err) {
          // The session stands; only the upstream sign-out hop is lost.
          ctx.log(`auth: could not record the ${kind} sign-out reference (${err instanceof Error ? err.name : "error"})`);
        }
      }
    } catch (err) {
      // completeSignIn's failures, and signInExternal's malformed-subject refusal.
      if (!(err instanceof UpstreamAuthError)) throw err;
      ctx.log(`auth: ${kind} sign-in failed (${err.reason})`);
      page(
        req,
        res,
        502,
        "Sign-in failed",
        `DraftMesh could not confirm your identity with ${upstream.label}.`,
        { href: SIGNED_OUT_PATH, text: "Try again" },
        clear,
      );
      return;
    }

    if (result.ok) {
      sendRedirect(req, res, 303, flow.returnTo, [...result.issued.setCookie, ...clear]);
      return;
    }
    ctx.log(`auth: ${kind} sign-in refused (${result.error})`);
    // The upstream signed this account in and still has its session. DraftMesh keeps no record of a
    // refused person, so this page is the only place that can end it.
    const elsewhere = await signOutLocation(sessionRef, true);
    const refusal = refusalFor(result.error, result.email, upstream.label, result.code);
    page(
      req,
      res,
      refusal.status,
      refusal.title,
      refusal.message,
      // Never bare /auth/login: an IdP with a live session would sign the same account straight back in.
      { href: elsewhere, text: "Try a different account" },
      clear,
    );
  };

  // ---- GET /auth/setup ---------------------------------------------------

  const getSetup = async (req: Req, res: Res, url: URL): Promise<void> => {
    if (redirectToCanonicalHost(req, res, url)) return;
    if (!(await core.setupRequired())) {
      page(req, res, 200, "Already set up", "This DraftMesh already has an owner.", { href: "/auth/login", text: "Sign in" });
      return;
    }
    const token = url.searchParams.get("token") ?? "";
    const check = await checkSetupToken(meta, token, now());
    if (!check.ok) {
      page(req, res, 410, "Setup link expired", ERROR_MESSAGES.invalid_setup_token);
      return;
    }
    if (url.searchParams.get("continue") !== "1") {
      page(
        req,
        res,
        200,
        "Set up DraftMesh",
        `The account you sign in with at ${upstream.label} becomes the owner of this DraftMesh.`,
        { href: `/auth/setup?token=${encodeURIComponent(token)}&continue=1`, text: `Continue with ${upstream.label}` },
      );
      return;
    }
    await startFlow(req, res, { kind: "setup", setupTokenHash: check.tokenHash }, "/");
  };

  // ---- GET /auth/invite --------------------------------------------------

  const getInvite = async (req: Req, res: Res, url: URL): Promise<void> => {
    if (redirectToCanonicalHost(req, res, url)) return;
    const token = url.searchParams.get("token") ?? "";
    const check = await checkInviteToken(meta, token, now());
    if (!check.ok) {
      const message = check.error === "invite_expired" ? ERROR_MESSAGES.invite_expired : ERROR_MESSAGES.invalid_invite;
      page(req, res, 410, "Invitation unavailable", message);
      return;
    }
    const invite = check.invite;
    if (url.searchParams.get("continue") !== "1") {
      const forEmail = invite.email !== null ? ` for ${invite.email}` : "";
      page(
        req,
        res,
        200,
        "You're invited",
        `You're invited to DraftMesh as ${ctx.product?.roles[invite.role] ?? invite.role}${forEmail}. Sign in with ${upstream.label} to accept.`,
        { href: `/auth/invite?token=${encodeURIComponent(token)}&continue=1`, text: `Continue with ${upstream.label}` },
      );
      return;
    }
    await startFlow(req, res, { kind: "invite", inviteTokenHash: check.tokenHash }, "/", invite.email !== null ? { loginHint: invite.email } : {});
  };

  // ---- POST /auth/logout -------------------------------------------------

  const postLogout = async (req: Req, res: Res): Promise<void> => {
    const policy = core.cookies();
    const auth = await core.authenticateCookie(req.headers.cookie);
    if (auth === null) {
      // Nothing to revoke: still clear whatever the browser holds, and never show an error page.
      await drain(req);
      sendRedirect(req, res, 303, SIGNED_OUT_PATH, policy.clear());
      return;
    }
    const form = await readForm(req);
    if (!form.ok) {
      const message =
        form.status === 413
          ? "That form submission is too large."
          : form.status === 415
            ? "That form submission was not in a format DraftMesh accepts."
            : "That form submission could not be read.";
      page(req, res, form.status, "Something went wrong", message);
      return;
    }
    const fieldCsrf = form.fields["csrf"] ?? "";
    const cookieCsrf = policy.read(req.headers.cookie).csrf;
    if (!tokensEqual(fieldCsrf, cookieCsrf) || !tokensEqual(fieldCsrf, auth.session.csrf)) {
      page(req, res, 403, "Sign-out failed", "This form has expired. Go back, reload the page and try again.", {
        href: "/",
        text: "Back to DraftMesh",
      });
      return;
    }
    let sessionRef: string | null = null;
    try {
      sessionRef = (await meta.kv.get(KV_SESSION_REF, auth.session.id))?.value ?? null;
    } catch {
      sessionRef = null;
    }
    await core.logout(auth.session.id);
    try {
      await meta.kv.delete(KV_SESSION_REF, auth.session.id);
    } catch {
      // Best effort: the session is already revoked, so a stale reference is never read again.
    }
    sendRedirect(req, res, 303, await signOutLocation(sessionRef), policy.clear());
  };

  // ---- dispatch ----------------------------------------------------------

  const ownsRoute = (method: string, pathname: string): boolean => ROUTE_SET.has(`${method.toUpperCase()} ${pathname}`);

  const handleRoute = async (req: Req, res: Res): Promise<void> => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://route.invalid");
    } catch {
      page(req, res, 400, "Bad request", "That address could not be read.");
      return;
    }
    const route = `${(req.method ?? "GET").toUpperCase()} ${url.pathname}`;
    try {
      switch (route) {
        case "GET /auth/login":
          return await getLogin(req, res, url);
        case "GET /auth/callback":
          return await getCallback(req, res, url);
        case "GET /auth/setup":
          return await getSetup(req, res, url);
        case "GET /auth/invite":
          return await getInvite(req, res, url);
        case "POST /auth/logout":
          return await postLogout(req, res);
        default:
          page(req, res, 404, "Not found", "There is nothing at this address.");
          return;
      }
    } catch (err) {
      // Never log request contents (codes, state, tokens): the route and error class are enough.
      ctx.log(`auth: ${route} failed (${err instanceof Error ? err.name : "error"})`);
      if (!res.headersSent) {
        page(
          req,
          res,
          500,
          "Something went wrong",
          "DraftMesh could not complete that request. Try again, or ask the person who runs this DraftMesh server.",
          undefined,
          route === "GET /auth/callback" ? [clearFlowCookie()] : [],
        );
      } else {
        res.destroy();
      }
    }
  };

  return {
    kind,
    browserSessions: true,
    upstream,

    async start(): Promise<void> {
      await upstream.start(ctx.log);
      ctx.log(`Sign-in: ${upstream.label} (${kind}). Register this redirect URI with it: ${redirectUri()}`);
      if (!(await core.setupRequired())) return;
      const { url } = await core.issueSetupToken();
      ctx.log(
        `DraftMesh has no owner yet. Open this link and sign in with ${upstream.label} to become the owner (one use, valid 24 hours):`,
      );
      ctx.log(url);
    },

    authenticate,
    ownsRoute,
    handleRoute,

    async signInRedirect(req: Req): Promise<string | null> {
      // Always the login route: it shows the no-owner page itself.
      return `/auth/login?return_to=${encodeURIComponent(sanitizeReturnTo(req.url) ?? "/")}`;
    },

    async me(req: Req): Promise<AuthMeBody | null> {
      const auth = await authenticate(req);
      // The web's /v1/auth/me parser rejects an empty email.
      if (auth === null || typeof auth.member.email !== "string" || auth.member.email === "") {
        return { signedIn: false };
      }
      return {
        signedIn: true,
        user: { id: auth.member.id, email: auth.member.email, name: auth.member.displayName },
        organizationId: ctx.installId,
        organizationName: null,
      };
    },

    async close(): Promise<void> {
      flows.clear();
      loginLimiter.clear();
      flowCreateLimiter.clear();
      callbackLimiter.clear();
      exchangeClientLimiter.clear();
      exchangeLimiter.clear();
      await upstream.close();
    },
  };
}

// ---------------------------------------------------------------------------
// Refusal copy
// ---------------------------------------------------------------------------

interface Refusal {
  status: number;
  title: string;
  message(email: string, label: string): string;
}

const REFUSALS: Readonly<Record<ExternalSignInError, Refusal>> = {
  not_invited: {
    status: 403,
    title: "Not a member",
    message: (email) => `${email} is not a member of this DraftMesh. Ask an owner to invite you.`,
  },
  registration_pending: {
    status: 403,
    title: "Waiting for approval",
    message: (email) => `${email} is waiting for an owner of this DraftMesh to approve it. Sign in again once it is approved.`,
  },
  registration_full: {
    status: 503,
    title: "Not taking requests",
    message: () => ERROR_MESSAGES.registration_full,
  },
  member_disabled: {
    status: 403,
    title: "Account turned off",
    message: () => "This account is turned off. Ask an owner of this DraftMesh.",
  },
  email_missing: {
    status: 403,
    title: "Email address needed",
    message: (_email, label) => `${label} did not share an email address for your account; DraftMesh needs one.`,
  },
  email_unverified: {
    status: 403,
    title: "Email address not verified",
    message: (_email, label) => `${label} has not verified the email address on your account.`,
  },
  email_taken: {
    status: 409,
    title: "Email address in use",
    message: (email) => `Another DraftMesh account already uses ${email}. Ask an owner.`,
  },
  email_unsupported: {
    status: 403,
    title: "Email address not supported",
    message: (_email, label) =>
      `DraftMesh cannot sign in with the email address ${label} shared: it has capital or special characters outside A-Z that DraftMesh cannot match safely. Ask an owner.`,
  },
  email_mismatch: {
    status: 403,
    title: "Different email address",
    message: (_email, label) => `${ERROR_MESSAGES.email_mismatch} Sign out of ${label} and use the invited address.`,
  },
  invalid_setup_token: {
    status: 410,
    title: "Setup link expired",
    message: () => ERROR_MESSAGES.invalid_setup_token,
  },
  invalid_invite: {
    status: 410,
    title: "Invitation unavailable",
    message: () => ERROR_MESSAGES.invalid_invite,
  },
  invite_expired: {
    status: 410,
    title: "Invitation unavailable",
    message: () => ERROR_MESSAGES.invite_expired,
  },
};

function refusalFor(error: ExternalSignInError, email: string | null, label: string, code?: string): { status: number; title: string; message: string } {
  const entry = REFUSALS[error];
  const message = entry.message(email ?? "This account", label);
  // A request to join: the code is how the owner knows whose request it is.
  const suffix = code !== undefined ? ` Your request code is ${code}. Give it to an owner, who needs it to approve you.` : "";
  return { status: entry.status, title: entry.title, message: `${message}${suffix}` };
}
