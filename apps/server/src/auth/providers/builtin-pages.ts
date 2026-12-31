/**
 * Server-rendered pages for the OSS `builtin` auth provider (p2 auth-pages): first-run owner setup
 * through the one-time setup link, sign-in, sign-out, password reset and invite acceptance, as plain HTML forms with
 * no JavaScript. `builtin.ts` wires these routes onto the provider; the logic (hashing, sessions,
 * setup / invite tokens, rate limiting) lives in `builtin-core.ts`.
 *
 * Security rules this file keeps:
 *  - Every response (pages AND redirects) carries `PAGE_SECURITY_HEADERS`: no caching, no Referer
 *    (the setup, invite and reset tokens ride in the URL), no framing, a CSP with no script source at all.
 *  - Every interpolated value goes through `escapeHtml`. A submitted password is never echoed.
 *  - Form CSRF is a pre-session double submit: the GET that renders a form ensures a csrf cookie
 *    and embeds the same value in a hidden field; the POST requires field === cookie. Logout also
 *    requires the value to equal the live session's csrf.
 *  - Every `return_to` (query string or hidden field) goes through `sanitizeReturnTo`, on GET and
 *    POST alike, so a redirect target is always a same-origin path.
 *  - A sign-in always mints a NEW session (the core does); a cookie the browser sent is never reused.
 */

import { timingSafeEqual } from "node:crypto";
import type * as http from "node:http";
import type { InviteRole } from "@draftmesh/platform/meta/meta-store";
import type {
  AuthProduct,
  AuthProviderContext,
  BuiltinAuthCore,
  BuiltinAuthError,
  CookiePolicy,
  IssuedSession,
} from "../provider.js";
import { clientKey, clientKeyInfo, createSlidingWindowLimiter, type RateDecision } from "../client-rate-limit.js";
import { sanitizeReturnTo } from "../return-to.js";
import { mintSessionToken } from "../session-token.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Default cap on a form body. */
export const FORM_BODY_LIMIT = 16 * 1024;
/** How much of a refused (oversized / unsupported) body we read and discard before answering. */
const MAX_DRAIN_BYTES = 1024 * 1024;
/** Lifetime of a pre-session form csrf cookie. */
const FORM_CSRF_MAX_AGE_SECONDS = 3600;

/**
 * Requests to join per window. Each one costs a password hash and may add a row, and anyone can send
 * them. The per-client limit does not apply on a shared (proxy) key (client-rate-limit.ts).
 */
export const REGISTER_RATE_WINDOW_MS = 10 * 60_000;
export const REGISTER_CLIENT_LIMIT = 10;
export const REGISTER_GLOBAL_LIMIT = 100;
const REGISTER_MAX_KEYS = 10_000;

/** Requests for a password reset email per window, counted like requests to join. */
export const FORGOT_CLIENT_LIMIT = 10;
export const FORGOT_GLOBAL_LIMIT = 100;

export const PAGE_SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "Cache-Control": "no-store",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
});

/** The builtin provider's routes, "METHOD /path". `ownsRoute` is true for exactly these, plus REGISTER_ROUTES and RESET_ROUTES when enabled. */
export const BUILTIN_ROUTES: readonly string[] = Object.freeze([
  "GET /auth/setup",
  "POST /auth/setup",
  "GET /auth/login",
  "POST /auth/login",
  "POST /auth/logout",
  "GET /auth/invite",
  "POST /auth/invite",
]);

/** Owned only with auth.allowRegistration; otherwise they do not exist (404). */
export const REGISTER_ROUTES: readonly string[] = Object.freeze(["GET /auth/register", "POST /auth/register"]);

/** Owned only when the server can send email; otherwise they do not exist (404). */
export const RESET_ROUTES: readonly string[] = Object.freeze([
  "GET /auth/forgot",
  "POST /auth/forgot",
  "GET /auth/reset",
  "POST /auth/reset",
]);

// ---------------------------------------------------------------------------
// HTML helpers
// ---------------------------------------------------------------------------

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

/** Escape text for an HTML text node or a quoted attribute value. null/undefined → "". */
export function escapeHtml(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  return text.replace(/[&<>"'`]/g, (ch) => HTML_ESCAPES[ch] ?? ch);
}

const STYLE = [
  "*{box-sizing:border-box}",
  "body{margin:0;background:#f5f5f2;color:#1d1d1b;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}",
  "main{max-width:26rem;margin:8vh auto;padding:2rem;background:#fff;border:1px solid #e0e0da;border-radius:10px}",
  "h1{margin:0 0 .75rem;font-size:1.4rem}",
  "p{margin:.5rem 0}",
  "label{display:block;margin:.9rem 0 .25rem;font-size:.9rem;font-weight:600}",
  "input{width:100%;padding:.55rem .65rem;font:inherit;border:1px solid #c6c6bf;border-radius:6px;background:#fff;color:inherit}",
  "input[readonly]{background:#efefea;color:#4a4a45}",
  "button{width:100%;margin-top:1.4rem;padding:.65rem;font:inherit;font-weight:600;color:#fff;background:#2f5d50;border:0;border-radius:6px;cursor:pointer}",
  ".error{padding:.6rem .8rem;background:#fdecea;border:1px solid #f1c0ba;border-radius:6px;color:#8a1c12}",
  ".muted{color:#5c5c57;font-size:.9rem}",
  "a{color:#2f5d50}",
].join("");

function layout(title: string, body: string): string {
  return (
    "<!doctype html>\n" +
    '<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="referrer" content="same-origin">' +
    `<title>${escapeHtml(title)} · DraftMesh</title>` +
    `<style>${STYLE}</style></head>` +
    `<body><main>${body}</main></body></html>\n`
  );
}

function errorBlock(message: string | null | undefined): string {
  return message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : "";
}

function hidden(name: string, value: string): string {
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

interface FieldSpec {
  name: string;
  label: string;
  type: "email" | "text" | "password";
  autocomplete: string;
  value?: string | undefined;
  readonly?: boolean;
  maxlength?: number;
  minlength?: number;
}

function field(spec: FieldSpec): string {
  const id = `f-${spec.name}`;
  const attrs = [
    `id="${escapeHtml(id)}"`,
    `name="${escapeHtml(spec.name)}"`,
    `type="${spec.type}"`,
    `autocomplete="${escapeHtml(spec.autocomplete)}"`,
    "required",
  ];
  // A password value is never rendered back, whatever the caller passes.
  if (spec.type !== "password" && spec.value !== undefined && spec.value !== "") {
    attrs.push(`value="${escapeHtml(spec.value)}"`);
  }
  if (spec.readonly === true) attrs.push("readonly");
  if (spec.maxlength !== undefined) attrs.push(`maxlength="${spec.maxlength}"`);
  if (spec.minlength !== undefined) attrs.push(`minlength="${spec.minlength}"`);
  return `<label for="${escapeHtml(id)}">${escapeHtml(spec.label)}</label><input ${attrs.join(" ")}>`;
}

const PASSWORD_HINT = "At least 10 characters.";

function roleDescription(role: InviteRole): string {
  return role === "editor"
    ? "an editor (can edit, comment on and review documents)"
    : "a commenter (can comment on and suggest changes to documents)";
}

// ---------------------------------------------------------------------------
// Page renderers (pure: return HTML)
// ---------------------------------------------------------------------------

export function renderSetupForm(input: {
  token: string;
  csrf: string;
  email?: string;
  displayName?: string;
  error?: string | null;
}): string {
  return layout(
    "Create the owner account",
    "<h1>Create the owner account</h1>" +
      '<p class="muted">This DraftMesh has no owner yet. The account you create here owns it.</p>' +
      errorBlock(input.error) +
      '<form method="post" action="/auth/setup">' +
      hidden("csrf", input.csrf) +
      hidden("token", input.token) +
      field({ name: "email", label: "Email", type: "email", autocomplete: "email", value: input.email, maxlength: 254 }) +
      field({ name: "displayName", label: "Display name", type: "text", autocomplete: "name", value: input.displayName, maxlength: 120 }) +
      field({ name: "password", label: "Password", type: "password", autocomplete: "new-password", minlength: 10 }) +
      `<p class="muted">${PASSWORD_HINT}</p>` +
      field({ name: "confirm", label: "Confirm password", type: "password", autocomplete: "new-password", minlength: 10 }) +
      '<button type="submit">Create owner account</button>' +
      "</form>",
  );
}

export function renderSetupNoToken(): string {
  return layout(
    "Set up DraftMesh",
    "<h1>Set up DraftMesh</h1>" +
      "<p>Open the setup link printed in the server's terminal.</p>" +
      '<p class="muted">The link works once and expires after 24 hours. Restart the server to print a new one.</p>',
  );
}

export function renderLoginForm(input: {
  csrf: string;
  returnTo: string;
  email?: string;
  error?: string | null;
  /** auth.allowRegistration: link to the request-to-join page. */
  allowRegistration?: boolean;
  /** The server can send email: link to the forgot-password page. */
  passwordReset?: boolean;
}): string {
  return layout(
    "Sign in",
    "<h1>Sign in to DraftMesh</h1>" +
      errorBlock(input.error) +
      '<form method="post" action="/auth/login">' +
      hidden("csrf", input.csrf) +
      hidden("return_to", input.returnTo) +
      field({ name: "email", label: "Email", type: "email", autocomplete: "email", value: input.email, maxlength: 254 }) +
      field({ name: "password", label: "Password", type: "password", autocomplete: "current-password" }) +
      '<button type="submit">Sign in</button>' +
      "</form>" +
      (input.allowRegistration === true ? '<p>New here? <a href="/auth/register">Request an account</a></p>' +
          '<p class="muted">Already asked? You can sign in once an owner approves your request.</p>' : "") +
      (input.passwordReset === true
        ? '<p><a href="/auth/forgot">Forgot your password?</a></p>'
        : '<p class="muted">Forgot your password? Ask the person who runs this DraftMesh to turn on password reset emails.</p>'),
  );
}

export function renderForgotForm(input: { csrf: string; email?: string; error?: string | null }): string {
  return layout(
    "Reset your password",
    "<h1>Reset your password</h1>" +
      '<p class="muted">Enter your email and we will send you a link to choose a new password.</p>' +
      errorBlock(input.error) +
      '<form method="post" action="/auth/forgot">' +
      hidden("csrf", input.csrf) +
      field({ name: "email", label: "Email", type: "email", autocomplete: "email", value: input.email, maxlength: 254 }) +
      '<button type="submit">Send reset link</button>' +
      "</form>" +
      '<p><a href="/auth/login">Back to sign in</a></p>',
  );
}

export function renderResetForm(input: { token: string; csrf: string; error?: string | null }): string {
  return layout(
    "Choose a new password",
    "<h1>Choose a new password</h1>" +
      '<p class="muted">This signs you out everywhere. Then sign in with the new password.</p>' +
      errorBlock(input.error) +
      '<form method="post" action="/auth/reset">' +
      hidden("csrf", input.csrf) +
      hidden("token", input.token) +
      field({ name: "password", label: "New password", type: "password", autocomplete: "new-password", minlength: 10 }) +
      `<p class="muted">${PASSWORD_HINT}</p>` +
      field({ name: "confirm", label: "Confirm new password", type: "password", autocomplete: "new-password", minlength: 10 }) +
      '<button type="submit">Change password</button>' +
      "</form>",
  );
}

export function renderInviteForm(input: {
  token: string;
  csrf: string;
  role: InviteRole;
  /** What the role is called, when it is not one for documents. */
  roleText?: string;
  /** The invite's bound email (prefilled, read-only), or null for an open invite. */
  boundEmail: string | null;
  email?: string;
  displayName?: string;
  error?: string | null;
}): string {
  const email = input.boundEmail ?? input.email;
  return layout(
    "Accept your invitation",
    "<h1>Join DraftMesh</h1>" +
      `<p>You're invited to join as ${escapeHtml(input.roleText ?? roleDescription(input.role))}.</p>` +
      (input.roleText !== undefined ? "" : `<p class="muted">Role: <strong>${escapeHtml(input.role)}</strong></p>`) +
      errorBlock(input.error) +
      '<form method="post" action="/auth/invite">' +
      hidden("csrf", input.csrf) +
      hidden("token", input.token) +
      field({
        name: "email",
        label: "Email",
        type: "email",
        autocomplete: "email",
        value: email,
        readonly: input.boundEmail !== null,
        maxlength: 254,
      }) +
      field({ name: "displayName", label: "Display name", type: "text", autocomplete: "name", value: input.displayName, maxlength: 120 }) +
      field({ name: "password", label: "Password", type: "password", autocomplete: "new-password", minlength: 10 }) +
      `<p class="muted">${PASSWORD_HINT}</p>` +
      field({ name: "confirm", label: "Confirm password", type: "password", autocomplete: "new-password", minlength: 10 }) +
      '<button type="submit">Create account</button>' +
      "</form>",
  );
}

export function renderRegisterForm(input: {
  csrf: string;
  email?: string;
  displayName?: string;
  error?: string | null;
}): string {
  return layout(
    "Request an account",
    "<h1>Request an account</h1>" +
      '<p class="muted">An owner of this DraftMesh approves each request. You can sign in once yours is approved.</p>' +
      errorBlock(input.error) +
      '<form method="post" action="/auth/register">' +
      hidden("csrf", input.csrf) +
      field({ name: "email", label: "Email", type: "email", autocomplete: "email", value: input.email, maxlength: 254 }) +
      field({ name: "displayName", label: "Display name", type: "text", autocomplete: "name", value: input.displayName, maxlength: 120 }) +
      field({ name: "password", label: "Password", type: "password", autocomplete: "new-password", minlength: 10 }) +
      `<p class="muted">${PASSWORD_HINT}</p>` +
      field({ name: "confirm", label: "Confirm password", type: "password", autocomplete: "new-password", minlength: 10 }) +
      '<button type="submit">Send request</button>' +
      "</form>" +
      '<p class="muted">Already have an account? <a href="/auth/login">Sign in</a></p>',
  );
}

export function renderMessagePage(input: { title: string; message: string; link?: { href: string; text: string } }): string {
  const link = input.link
    ? `<p><a href="${escapeHtml(input.link.href)}">${escapeHtml(input.link.text)}</a></p>`
    : "";
  return layout(input.title, `<h1>${escapeHtml(input.title)}</h1><p>${escapeHtml(input.message)}</p>${link}`);
}

// ---------------------------------------------------------------------------
// Error copy
// ---------------------------------------------------------------------------

export const ERROR_MESSAGES: Readonly<Record<BuiltinAuthError, string>> = Object.freeze({
  invalid_setup_token: "This setup link is no longer valid. Restart the server to print a new one.",
  already_claimed: "This DraftMesh already has an owner. Sign in instead.",
  invalid_credentials: "Email or password is incorrect.",
  rate_limited: "Too many sign-in attempts. Wait a few minutes and try again.",
  invalid_invite: "This invitation link is not valid. Ask whoever invited you for a new one.",
  invite_expired: "This invitation has expired. Ask whoever invited you for a new one.",
  email_taken: "An account with this email already exists.",
  email_mismatch: "This invitation is for a different email address.",
  weak_password: "Choose a password between 10 and 256 characters long.",
  invalid_email: "Enter a valid email address.",
  invalid_name: "Enter a display name of up to 120 characters.",
  registration_full: "This DraftMesh is not taking new requests right now. Try again later, or ask an owner for an invitation.",
  invalid_reset: "This link has expired or was already used. Ask for a new one.",
});

const PASSWORD_MISMATCH = "The two passwords do not match.";
const CSRF_FAILED = "This form has expired. Go back, reload the page and try again.";

// ---------------------------------------------------------------------------
// Request body
// ---------------------------------------------------------------------------

export type FormResult =
  | { ok: true; fields: Record<string, string> }
  | { ok: false; status: 400 | 413 | 415 };

/** Read and discard (up to MAX_DRAIN_BYTES of) a body we are refusing, so the client sees our answer. */
function drain(req: http.IncomingMessage): Promise<void> {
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
        // Stop reading; the response goes out with Connection: close (baseHeaders).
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

type BodyResult = { ok: true; text: string } | { ok: false; status: 400 | 413 };

/**
 * Parse an `application/x-www-form-urlencoded` body (anything else → 415). Over `limit` bytes →
 * 413, checked against Content-Length up front and against the bytes actually received. A
 * repeated field keeps its FIRST value.
 */
export async function readForm(req: http.IncomingMessage, limit: number = FORM_BODY_LIMIT): Promise<FormResult> {
  const rawType = req.headers["content-type"];
  const mediaType = (typeof rawType === "string" ? (rawType.split(";")[0] ?? "") : "").trim().toLowerCase();
  if (mediaType !== "application/x-www-form-urlencoded") {
    await drain(req);
    return { ok: false, status: 415 };
  }
  const declared = req.headers["content-length"];
  if (typeof declared === "string" && declared.trim() !== "") {
    const n = Number(declared);
    if (Number.isFinite(n) && n > limit) {
      await drain(req);
      return { ok: false, status: 413 };
    }
  }

  const body = await new Promise<BodyResult>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let settled = false;
    const finish = (value: BodyResult): void => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("close", onClose);
      resolve(value);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (overflow) {
        if (size > limit + MAX_DRAIN_BYTES) {
          req.pause();
          finish({ ok: false, status: 413 });
        }
        return;
      }
      if (size > limit) {
        // Stop buffering but keep draining, so the client is still reading when we answer 413.
        overflow = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      finish(overflow ? { ok: false, status: 413 } : { ok: true, text: Buffer.concat(chunks).toString("utf8") });
    };
    const onError = (): void => finish({ ok: false, status: 400 });
    const onClose = (): void => {
      if (!req.complete) finish({ ok: false, status: 400 });
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("close", onClose);
    req.resume();
  });
  if (!body.ok) return body;

  const fields = Object.create(null) as Record<string, string>;
  for (const [key, value] of new URLSearchParams(body.text)) {
    if (!Object.prototype.hasOwnProperty.call(fields, key)) fields[key] = value;
  }
  return { ok: true, fields };
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

function baseHeaders(req: http.IncomingMessage, setCookie: readonly string[]): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = { ...PAGE_SECURITY_HEADERS };
  if (setCookie.length > 0) headers["Set-Cookie"] = [...setCookie];
  // A body we stopped reading part-way cannot share the connection with a next request.
  if (!req.complete) headers["Connection"] = "close";
  return headers;
}

export function sendPage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  html: string,
  setCookie: readonly string[] = [],
): void {
  const body = Buffer.from(html, "utf8");
  res.writeHead(status, {
    ...baseHeaders(req, setCookie),
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.length),
  });
  if (req.method === "HEAD") res.end();
  else res.end(body);
}

/** sendPage for one product. Applied to the finished page, so no text can be missed. */
export function pageSender(product: AuthProduct | undefined): typeof sendPage {
  if (product === undefined) return sendPage;
  const { name, look } = product;
  const dress = (html: string): string => {
    const named = html.replaceAll("DraftMesh", name);
    // Functions, because a "$" in a replacement string means something.
    return look ? named.replace("</style>", () => `${look.style}</style>`).replace("<main>", () => `<main>${look.logo}`) : named;
  };
  return (req, res, status, html, setCookie) => sendPage(req, res, status, dress(html), setCookie);
}

export function sendRedirect(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: 302 | 303,
  location: string,
  setCookie: readonly string[] = [],
): void {
  res.writeHead(status, { ...baseHeaders(req, setCookie), Location: location, "Content-Length": "0" });
  res.end();
}

function sendFormError(req: http.IncomingMessage, res: http.ServerResponse, status: 400 | 413 | 415): void {
  const message =
    status === 413
      ? "That form submission is too large."
      : status === 415
        ? "That form submission was not in a format DraftMesh accepts."
        : "That form submission could not be read.";
  sendPage(req, res, status, renderMessagePage({ title: "Something went wrong", message }));
}

// ---------------------------------------------------------------------------
// CSRF
// ---------------------------------------------------------------------------

/** Constant-time string equality; false for any missing, empty or differently-sized value. */
export function tokensEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a === "" || b === "") return false;
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * The csrf value a rendered form embeds.
 *
 * With a live session cookie it is ALWAYS the session's own csrf, re-emitted when the request did
 * not carry it: the csrf cookie is SameSite=Strict, so a cross-site navigation (an emailed invite
 * link) arrives with the Lax session cookie but no csrf cookie, and minting a fresh pre-session
 * value there would overwrite the session's and break sign-out (403) until the session expired.
 * Without a session: the existing cookie's value, or a new one plus its Set-Cookie.
 */
async function ensureFormCsrf(
  core: BuiltinAuthCore,
  ctx: AuthProviderContext,
  req: http.IncomingMessage,
): Promise<{ csrf: string; setCookie: string[] }> {
  const policy = core.cookies();
  const existing = policy.read(req.headers.cookie).csrf;
  const auth = await core.authenticateCookie(req.headers.cookie);
  if (auth !== null) {
    const csrf = auth.session.csrf;
    if (existing !== null && tokensEqual(existing, csrf)) return { csrf, setCookie: [] };
    const now = ctx.now?.() ?? Date.now();
    const remaining = Math.max(1, Math.floor((auth.session.expiresAt - now) / 1000));
    return { csrf, setCookie: [policy.serializeCsrf(csrf, remaining)] };
  }
  if (existing !== null) return { csrf: existing, setCookie: [] };
  const csrf = mintSessionToken();
  return { csrf, setCookie: [policy.serializeCsrf(csrf, FORM_CSRF_MAX_AGE_SECONDS)] };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export interface BuiltinRoutes {
  ownsRoute(method: string, pathname: string): boolean;
  handleRoute(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
}

function userAgentOf(req: http.IncomingMessage): string | null {
  const ua = req.headers["user-agent"];
  return typeof ua === "string" && ua !== "" ? ua : null;
}

function str(fields: Record<string, string>, name: string): string {
  const value = fields[name];
  return typeof value === "string" ? value : "";
}

type Req = http.IncomingMessage;
type Res = http.ServerResponse;

export function createBuiltinRoutes(
  core: BuiltinAuthCore,
  ctx: AuthProviderContext,
  opts: { trustedProxy?: boolean; allowRegistration?: boolean } = {},
): BuiltinRoutes {
  const sendPage = pageSender(ctx.product);
  const trustedProxy = opts.trustedProxy === true;
  const allowRegistration = opts.allowRegistration === true;
  const passwordReset = ctx.sendEmail !== undefined;
  const routeSet: ReadonlySet<string> = new Set([
    ...BUILTIN_ROUTES,
    ...(allowRegistration ? REGISTER_ROUTES : []),
    ...(passwordReset ? RESET_ROUTES : []),
  ]);
  const now = (): number => ctx.now?.() ?? Date.now();
  /** Counts one request. Per client first, so one client at its limit spends none of the shared budget. */
  const admission = (clientLimit: number, globalLimit: number) => {
    const limiter = (limit: number, maxKeys: number) =>
      createSlidingWindowLimiter({ limit, windowMs: REGISTER_RATE_WINDOW_MS, maxKeys, now });
    const perClient = limiter(clientLimit, REGISTER_MAX_KEYS);
    const global = limiter(globalLimit, 1);
    return (req: Req): RateDecision => {
      const client = clientKeyInfo(req, trustedProxy);
      const own: RateDecision = client.shared ? { ok: true } : perClient.hit(client.key);
      return own.ok ? global.hit("*") : own;
    };
  };
  const admitRegister = admission(REGISTER_CLIENT_LIMIT, REGISTER_GLOBAL_LIMIT);
  const admitForgot = admission(FORGOT_CLIENT_LIMIT, FORGOT_GLOBAL_LIMIT);
  const tooManyRequests = (req: Req, res: Res, retryAfterSeconds: number, message: string): void => {
    res.setHeader("Retry-After", String(retryAfterSeconds));
    sendPage(req, res, 429, renderMessagePage({ title: "Too many requests", message }));
  };
  const ownsRoute = (method: string, pathname: string): boolean =>
    routeSet.has(`${method.toUpperCase()} ${pathname}`);

  /** Form POST preamble: parse the body and check the double-submit csrf. Answers and returns null on failure. */
  const readCheckedForm = async (
    req: Req,
    res: Res,
    policy: CookiePolicy,
  ): Promise<{ fields: Record<string, string>; csrf: string } | null> => {
    const form = await readForm(req);
    if (!form.ok) {
      sendFormError(req, res, form.status);
      return null;
    }
    const cookieCsrf = policy.read(req.headers.cookie).csrf;
    if (cookieCsrf === null || !tokensEqual(str(form.fields, "csrf"), cookieCsrf)) {
      sendPage(req, res, 403, renderMessagePage({ title: "Form expired", message: CSRF_FAILED }));
      return null;
    }
    return { fields: form.fields, csrf: cookieCsrf };
  };

  const signedIn = (req: Req, res: Res, issued: IssuedSession, location: string): void => {
    sendRedirect(req, res, 303, location, issued.setCookie);
  };

  // ---- /auth/setup -------------------------------------------------------

  const getSetup = async (req: Req, res: Res, url: URL): Promise<void> => {
    if (!(await core.setupRequired())) {
      sendRedirect(req, res, 302, "/auth/login");
      return;
    }
    const token = url.searchParams.get("token");
    if (token === null || token === "") {
      sendPage(req, res, 200, renderSetupNoToken());
      return;
    }
    const { csrf, setCookie } = await ensureFormCsrf(core, ctx, req);
    sendPage(req, res, 200, renderSetupForm({ token, csrf }), setCookie);
  };

  const postSetup = async (req: Req, res: Res): Promise<void> => {
    const form = await readCheckedForm(req, res, core.cookies());
    if (form === null) return;
    const token = str(form.fields, "token");
    const email = str(form.fields, "email");
    const displayName = str(form.fields, "displayName");
    const password = str(form.fields, "password");
    const rerender = (error: string): void =>
      sendPage(req, res, 400, renderSetupForm({ token, csrf: form.csrf, email, displayName, error }));

    if (password !== str(form.fields, "confirm")) {
      rerender(PASSWORD_MISMATCH);
      return;
    }
    const result = await core.claimOwner({ setupToken: token, email, displayName, password, userAgent: userAgentOf(req) });
    if (!result.ok) {
      if (result.error === "already_claimed") {
        sendPage(
          req,
          res,
          400,
          renderMessagePage({
            title: "Already set up",
            message: ERROR_MESSAGES.already_claimed,
            link: { href: "/auth/login", text: "Sign in" },
          }),
        );
        return;
      }
      rerender(ERROR_MESSAGES[result.error]);
      return;
    }
    signedIn(req, res, result.value, "/");
  };

  // ---- /auth/login -------------------------------------------------------

  const getLogin = async (req: Req, res: Res, url: URL): Promise<void> => {
    if (await core.setupRequired()) {
      sendRedirect(req, res, 302, "/auth/setup");
      return;
    }
    const returnTo = sanitizeReturnTo(url.searchParams.get("return_to")) ?? "/";
    if ((await core.authenticateCookie(req.headers.cookie)) !== null) {
      sendRedirect(req, res, 302, returnTo);
      return;
    }
    const { csrf, setCookie } = await ensureFormCsrf(core, ctx, req);
    sendPage(req, res, 200, renderLoginForm({ csrf, returnTo, allowRegistration, passwordReset }), setCookie);
  };

  const postLogin = async (req: Req, res: Res): Promise<void> => {
    const form = await readCheckedForm(req, res, core.cookies());
    if (form === null) return;
    // Never trust the hidden field: it is re-sanitized exactly like the query string was.
    const returnTo = sanitizeReturnTo(str(form.fields, "return_to")) ?? "/";
    const email = str(form.fields, "email");
    const result = await core.login({
      email,
      password: str(form.fields, "password"),
      // The socket peer, or with server.trustedProxy the client the proxy names: behind a proxy
      // without it, every caller shares the proxy's key (and so its failed-login budget per email).
      remoteKey: clientKey(req, trustedProxy),
      userAgent: userAgentOf(req),
    });
    if (!result.ok) {
      if (result.error === "rate_limited") {
        sendPage(
          req,
          res,
          429,
          renderMessagePage({
            title: "Too many attempts",
            message: ERROR_MESSAGES.rate_limited,
            link: { href: "/auth/login", text: "Back to sign in" },
          }),
        );
        return;
      }
      sendPage(
        req,
        res,
        401,
        renderLoginForm({ csrf: form.csrf, returnTo, email, error: ERROR_MESSAGES.invalid_credentials, allowRegistration, passwordReset }),
      );
      return;
    }
    signedIn(req, res, result.value, returnTo);
  };

  // ---- /auth/logout ------------------------------------------------------

  const postLogout = async (req: Req, res: Res): Promise<void> => {
    const policy = core.cookies();
    const auth = await core.authenticateCookie(req.headers.cookie);
    if (auth === null) {
      // Nothing to revoke: still clear whatever the browser holds, and never show an error page.
      await drain(req);
      sendRedirect(req, res, 303, "/auth/login", policy.clear());
      return;
    }
    const form = await readForm(req);
    if (!form.ok) {
      sendFormError(req, res, form.status);
      return;
    }
    const fieldCsrf = str(form.fields, "csrf");
    const cookieCsrf = policy.read(req.headers.cookie).csrf;
    if (!tokensEqual(fieldCsrf, cookieCsrf) || !tokensEqual(fieldCsrf, auth.session.csrf)) {
      sendPage(
        req,
        res,
        403,
        renderMessagePage({ title: "Sign-out failed", message: CSRF_FAILED, link: { href: "/", text: "Back to DraftMesh" } }),
      );
      return;
    }
    await core.logout(auth.session.id);
    sendRedirect(req, res, 303, "/auth/login", policy.clear());
  };

  // ---- /auth/invite ------------------------------------------------------

  const getInvite = async (req: Req, res: Res, url: URL): Promise<void> => {
    const token = url.searchParams.get("token") ?? "";
    const info = await core.inviteInfo(token);
    if (!info.ok) {
      const message = info.error === "invite_expired" ? ERROR_MESSAGES.invite_expired : ERROR_MESSAGES.invalid_invite;
      sendPage(req, res, 410, renderMessagePage({ title: "Invitation unavailable", message }));
      return;
    }
    const { csrf, setCookie } = await ensureFormCsrf(core, ctx, req);
    sendPage(req, res, 200, renderInviteForm({ token, csrf, role: info.value.role, roleText: ctx.product?.roles[info.value.role], boundEmail: info.value.email }), setCookie);
  };

  const postInvite = async (req: Req, res: Res): Promise<void> => {
    const form = await readCheckedForm(req, res, core.cookies());
    if (form === null) return;
    const token = str(form.fields, "token");
    const email = str(form.fields, "email");
    const displayName = str(form.fields, "displayName");
    const password = str(form.fields, "password");

    const rerender = async (error: string): Promise<void> => {
      const info = await core.inviteInfo(token);
      if (!info.ok) {
        // The invite itself is dead: a form would only fail again.
        sendPage(req, res, 400, renderMessagePage({ title: "Invitation unavailable", message: ERROR_MESSAGES[info.error] }));
        return;
      }
      sendPage(
        req,
        res,
        400,
        renderInviteForm({ token, csrf: form.csrf, role: info.value.role, roleText: ctx.product?.roles[info.value.role], boundEmail: info.value.email, email, displayName, error }),
      );
    };

    if (password !== str(form.fields, "confirm")) {
      await rerender(PASSWORD_MISMATCH);
      return;
    }
    const result = await core.acceptInvite({ inviteToken: token, email, displayName, password, userAgent: userAgentOf(req) });
    if (!result.ok) {
      await rerender(ERROR_MESSAGES[result.error]);
      return;
    }
    signedIn(req, res, result.value, "/");
  };

  // ---- /auth/register (auth.allowRegistration) ----------------------------

  const getRegister = async (req: Req, res: Res): Promise<void> => {
    if (await core.setupRequired()) {
      sendRedirect(req, res, 302, "/auth/setup");
      return;
    }
    if ((await core.authenticateCookie(req.headers.cookie)) !== null) {
      sendRedirect(req, res, 302, "/");
      return;
    }
    const { csrf, setCookie } = await ensureFormCsrf(core, ctx, req);
    sendPage(req, res, 200, renderRegisterForm({ csrf }), setCookie);
  };

  const postRegister = async (req: Req, res: Res): Promise<void> => {
    const form = await readCheckedForm(req, res, core.cookies());
    if (form === null) return;
    // Nobody could approve a request before there is an owner.
    if (await core.setupRequired()) {
      sendRedirect(req, res, 303, "/auth/setup");
      return;
    }
    const email = str(form.fields, "email");
    const displayName = str(form.fields, "displayName");
    const password = str(form.fields, "password");
    const rerender = (error: string): void =>
      sendPage(req, res, 400, renderRegisterForm({ csrf: form.csrf, email, displayName, error }));

    if (password !== str(form.fields, "confirm")) {
      rerender(PASSWORD_MISMATCH);
      return;
    }
    // Before any hashing.
    const admitted = admitRegister(req);
    if (!admitted.ok) {
      tooManyRequests(req, res, admitted.retryAfterSeconds, "Too many requests to join. Wait a few minutes and try again.");
      return;
    }
    const result = await core.register({ email, displayName, password });
    if (!result.ok) {
      rerender(ERROR_MESSAGES[result.error]);
      return;
    }
    // The same page, with a code, whether the email is new, already waiting or already a member, and
    // even when the queue is full.
    sendPage(
      req,
      res,
      200,
      renderMessagePage({
        title: "Request sent",
        message:
          `Your request code is ${result.value.code}. Give it to an owner of this DraftMesh, who needs it to approve you. ` +
          "Once you are approved, sign in with your email and the password you just chose. " +
          "If the owner cannot find your code, too many requests may have been waiting: send yours again later. " +
          "If you already have an account, you can sign in now.",
        link: { href: "/auth/login", text: "Go to sign in" },
      }),
    );
  };

  // ---- /auth/forgot and /auth/reset (when the server can send email) -------
  // Open to someone signed in too: it is also how they change a password.

  const getForgot = async (req: Req, res: Res): Promise<void> => {
    if (await core.setupRequired()) {
      sendRedirect(req, res, 302, "/auth/setup");
      return;
    }
    const { csrf, setCookie } = await ensureFormCsrf(core, ctx, req);
    sendPage(req, res, 200, renderForgotForm({ csrf }), setCookie);
  };

  const postForgot = async (req: Req, res: Res): Promise<void> => {
    const form = await readCheckedForm(req, res, core.cookies());
    if (form === null) return;
    const admitted = admitForgot(req);
    if (!admitted.ok) {
      tooManyRequests(req, res, admitted.retryAfterSeconds, "Too many password reset requests. Wait a few minutes and try again.");
      return;
    }
    const email = str(form.fields, "email");
    const result = await core.requestPasswordReset(email);
    if (!result.ok) {
      sendPage(req, res, 400, renderForgotForm({ csrf: form.csrf, email, error: ERROR_MESSAGES[result.error] }));
      return;
    }
    // The same page whether or not the email is known.
    sendPage(
      req,
      res,
      200,
      renderMessagePage({
        title: "Check your email",
        message:
          "If that address has an account here, a link to choose a new password is on its way. It works once, for one hour. " +
          "Nothing after a few minutes? Check your spam folder and that you typed the address you sign in with.",
        link: { href: "/auth/login", text: "Back to sign in" },
      }),
    );
  };

  const sendInvalidReset = (req: Req, res: Res): void =>
    sendPage(
      req,
      res,
      400,
      renderMessagePage({
        title: "This link no longer works",
        message: ERROR_MESSAGES.invalid_reset,
        link: { href: "/auth/forgot", text: "Get a new link" },
      }),
    );

  const getReset = async (req: Req, res: Res, url: URL): Promise<void> => {
    const token = url.searchParams.get("token") ?? "";
    // Only looks: mail scanners open links too, so opening one must not use it up.
    if (!(await core.passwordResetUsable(token))) {
      sendInvalidReset(req, res);
      return;
    }
    const { csrf, setCookie } = await ensureFormCsrf(core, ctx, req);
    sendPage(req, res, 200, renderResetForm({ token, csrf }), setCookie);
  };

  const postReset = async (req: Req, res: Res): Promise<void> => {
    const form = await readCheckedForm(req, res, core.cookies());
    if (form === null) return;
    const token = str(form.fields, "token");
    const password = str(form.fields, "password");
    const rerender = (error: string): void => sendPage(req, res, 400, renderResetForm({ token, csrf: form.csrf, error }));
    if (password !== str(form.fields, "confirm")) {
      rerender(PASSWORD_MISMATCH);
      return;
    }
    const result = await core.resetPassword({ resetToken: token, password });
    if (!result.ok) {
      if (result.error === "invalid_reset") sendInvalidReset(req, res);
      else rerender(ERROR_MESSAGES[result.error]);
      return;
    }
    sendPage(
      req,
      res,
      200,
      renderMessagePage({
        title: "Password changed",
        message: "Sign in with your new password.",
        link: { href: "/auth/login", text: "Sign in" },
      }),
    );
  };

  const handleRoute = async (req: Req, res: Res): Promise<void> => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://route.invalid");
    } catch {
      sendPage(req, res, 400, renderMessagePage({ title: "Bad request", message: "That address could not be read." }));
      return;
    }
    const route = `${(req.method ?? "GET").toUpperCase()} ${url.pathname}`;
    try {
      switch (route) {
        case "GET /auth/setup":
          return await getSetup(req, res, url);
        case "POST /auth/setup":
          return await postSetup(req, res);
        case "GET /auth/login":
          return await getLogin(req, res, url);
        case "POST /auth/login":
          return await postLogin(req, res);
        case "POST /auth/logout":
          return await postLogout(req, res);
        case "GET /auth/invite":
          return await getInvite(req, res, url);
        case "POST /auth/invite":
          return await postInvite(req, res);
        case "GET /auth/register":
          if (allowRegistration) return await getRegister(req, res);
          break;
        case "POST /auth/register":
          if (allowRegistration) return await postRegister(req, res);
          break;
        case "GET /auth/forgot":
          if (passwordReset) return await getForgot(req, res);
          break;
        case "POST /auth/forgot":
          if (passwordReset) return await postForgot(req, res);
          break;
        case "GET /auth/reset":
          if (passwordReset) return await getReset(req, res, url);
          break;
        case "POST /auth/reset":
          if (passwordReset) return await postReset(req, res);
          break;
      }
      sendPage(req, res, 404, renderMessagePage({ title: "Not found", message: "There is nothing at this address." }));
    } catch (err) {
      // Never log request contents (passwords, tokens): the route and error class are enough.
      ctx.log(`auth: ${route} failed (${err instanceof Error ? err.name : "error"})`);
      if (!res.headersSent) {
        sendPage(
          req,
          res,
          500,
          renderMessagePage({
            title: "Something went wrong",
            message: "DraftMesh could not complete that request. Try again, or ask the person who runs this DraftMesh server.",
          }),
        );
      } else {
        res.destroy();
      }
    }
  };

  return { ownsRoute, handleRoute };
}
