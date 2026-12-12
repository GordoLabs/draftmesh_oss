// Phase 6 (cli-authorize unit): the server side of browser-approval `draftmesh login`
// (p6-interfaces §8, §9.2).
//
//   1. The CLI opens GET /cli/authorize in a browser, with a loopback redirect_uri, a state and an
//      S256 code_challenge.
//   2. A signed-in person approves (under provider `none`, the local owner). The front resolved the
//      member before calling us; it also applied the Host allowlist and, on the POST, the Origin rule.
//   3. We 303 a one-time code to http://127.0.0.1:<port>/callback.
//   4. The CLI exchanges code + verifier at POST /cli/token for a dm_pat_ (InstanceAdmin.mintPat).
//
// Security rules this file keeps:
//  - The only redirect target is a validated http://127.0.0.1:<port>/callback (never localhost,
//    never another host); an invalid redirect_uri is answered with a page, never followed.
//  - Approval requests (10 min) and codes (60 s) are single use. A code is taken BEFORE any other
//    check, so a wrong verifier or redirect burns it, and every grant failure answers the same bytes.
//  - The raw PAT, the code, the verifier and the state never reach a log line or an activity row.
//  - Every rendered value goes through escapeHtml.

import type * as http from "node:http";
import type { MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import { ROLE_CAPABILITY } from "@draftmesh/engine/policy/types";
import { clientKey, createSlidingWindowLimiter } from "@draftmesh/server/auth/client-rate-limit";
import { createPendingStore } from "@draftmesh/server/auth/pending-store";
import { isValidCodeChallenge, verifyCodeChallenge } from "@draftmesh/server/auth/pkce";
import { sanitizeReturnTo } from "@draftmesh/server/auth/return-to";
import { DEFAULT_API_TOKEN_TTL_MS } from "@draftmesh/server/auth/session-token";
import {
  PAGE_SECURITY_HEADERS,
  escapeHtml,
  readForm,
  renderMessagePage,
  sendPage,
  sendRedirect,
} from "@draftmesh/server/auth/providers/builtin-pages";
import { originAllowedForPost } from "./request-gates.js";
import {
  CLI_AUTHORIZE_PATH,
  CLI_TOKEN_PATH,
  type CliTokenResponse,
  type InstanceAdmin,
  type OssCliAuthorize,
} from "./types.js";

export const CLI_REQUEST_TTL_MS = 10 * 60_000; // approval page → decision
export const CLI_CODE_TTL_MS = 60_000; // decision → /cli/token
export const CLI_TOKEN_RATE_LIMIT = 20; // requests with no live code, per client key per 60 s
/** Most client keys the /cli/token limiter holds; a new key beyond this is refused (429), never evicting. */
export const CLI_TOKEN_RATE_MAX_KEYS = 10_000;
export const CLI_REDIRECT_URI_RE = /^http:\/\/127\.0\.0\.1:(\d{4,5})\/callback$/;

export interface CliAuthorizeOptions {
  meta: MetaStore;
  admin: Pick<InstanceAdmin, "mintPat">;
  publicOrigin(): string;
  log(line: string): void;
  now?(): number;
  /** server.trustedProxy: from a proxy-range peer, key the /cli/token limiter on the right-most public X-Forwarded-For entry. Default false. */
  trustedProxy?: boolean;
  /** Override CLI_TOKEN_RATE_MAX_KEYS (tests). */
  rateLimitMaxKeys?: number;
}

export interface CliAuthorizeHandle extends OssCliAuthorize {
  close(): void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PENDING_MAX_ENTRIES = 1000;
const RATE_WINDOW_MS = 60_000;
const TOKEN_BODY_LIMIT = 4 * 1024;
/** How much of a refused body we read and discard before answering. */
const MAX_DRAIN_BYTES = 1024 * 1024;

const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const NAME_MAX = 80;
const DEFAULT_CLIENT_NAME = "draftmesh CLI";
const CONTROL_CHARS_RE = /\p{Cc}/gu;
const QUERY_KEYS = ["redirect_uri", "state", "code_challenge", "code_challenge_method", "name"] as const;

const PAT_LIFETIME_DAYS = Math.round(DEFAULT_API_TOKEN_TTL_MS / (24 * 60 * 60 * 1000));

/** One constant so every grant failure answers byte-identical bodies (no oracle). */
const INVALID_GRANT_BODY = JSON.stringify({ code: "bad_request", error: "invalid_grant" });
const INVALID_REQUEST_BODY = JSON.stringify({ code: "bad_request", error: "invalid_request" });

const ROUTES: ReadonlySet<string> = new Set([
  `GET ${CLI_AUTHORIZE_PATH}`,
  `POST ${CLI_AUTHORIZE_PATH}`,
  `POST ${CLI_TOKEN_PATH}`,
]);

interface ApprovalRequest {
  memberId: string;
  redirectUri: string;
  port: number;
  state: string;
  codeChallenge: string;
  name: string;
}

interface IssuedCode {
  memberId: string;
  redirectUri: string;
  codeChallenge: string;
  name: string;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Client display name: strip control characters, trim, cut to at most 80 code points AND 80 UTF-16
 * units (mintPat's token-name rule counts units), trim again; empty → "draftmesh CLI".
 */
export function sanitizeClientName(raw: string | null | undefined): string {
  if (typeof raw !== "string") return DEFAULT_CLIENT_NAME;
  const stripped = raw.replace(CONTROL_CHARS_RE, "").trim();
  let out = "";
  let points = 0;
  for (const ch of stripped) {
    if (points + 1 > NAME_MAX || out.length + ch.length > NAME_MAX) break;
    out += ch;
    points++;
  }
  out = out.trim();
  return out === "" ? DEFAULT_CLIENT_NAME : out;
}

type ParsedQuery =
  | { ok: true; redirectUri: string; port: number; state: string; codeChallenge: string; name: string }
  | { ok: false };

function parseAuthorizeQuery(rawUrl: string | undefined): ParsedQuery {
  let url: URL;
  try {
    url = new URL(rawUrl ?? "/", "http://x");
  } catch {
    return { ok: false };
  }
  const params = url.searchParams;
  for (const key of QUERY_KEYS) {
    if (params.getAll(key).length > 1) return { ok: false };
  }
  const redirectUri = params.get("redirect_uri");
  const state = params.get("state");
  const codeChallenge = params.get("code_challenge");
  const method = params.get("code_challenge_method");
  if (redirectUri === null || state === null || codeChallenge === null || method === null) return { ok: false };

  const m = CLI_REDIRECT_URI_RE.exec(redirectUri);
  const portText = m?.[1];
  // A leading zero would make the CSP port and the stored redirect_uri disagree.
  if (portText === undefined || portText.startsWith("0")) return { ok: false };
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ok: false };
  if (!STATE_RE.test(state)) return { ok: false };
  if (!isValidCodeChallenge(codeChallenge)) return { ok: false };
  if (method !== "S256") return { ok: false };

  return { ok: true, redirectUri, port, state, codeChallenge, name: sanitizeClientName(params.get("name")) };
}

function memberActive(member: MemberRecord | null): member is MemberRecord {
  return member !== null && member.disabledAt === null;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

const STYLE = [
  "*{box-sizing:border-box}",
  "body{margin:0;background:#f5f5f2;color:#1d1d1b;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}",
  "main{max-width:26rem;margin:8vh auto;padding:2rem;background:#fff;border:1px solid #e0e0da;border-radius:10px}",
  "h1{margin:0 0 .75rem;font-size:1.4rem}",
  "p{margin:.5rem 0}",
  "button{width:100%;margin-top:1rem;padding:.65rem;font:inherit;font-weight:600;color:#fff;background:#2f5d50;border:0;border-radius:6px;cursor:pointer}",
  "button.secondary{color:#1d1d1b;background:#efefea;border:1px solid #c6c6bf}",
  ".muted{color:#5c5c57;font-size:.9rem}",
].join("");

function renderApprovalPage(input: { request: string; member: MemberRecord; name: string; port: number }): string {
  const title = "Approve the DraftMesh CLI";
  const who = input.member.email ?? "local owner";
  const body =
    `<h1>${escapeHtml(title)}</h1>` +
    `<p>&quot;${escapeHtml(input.name)}&quot; is asking to act as ${escapeHtml(input.member.displayName)} ` +
    `(${escapeHtml(who)}) on this DraftMesh.</p>` +
    `<p>It receives a personal API token with your role (${escapeHtml(input.member.role)}) that lasts ` +
    `${escapeHtml(PAT_LIFETIME_DAYS)} days. You can revoke it in Settings.</p>` +
    `<p class="muted">Only approve if you just ran draftmesh login on this computer. ` +
    `The CLI is waiting on port ${escapeHtml(input.port)}.</p>` +
    `<form method="post" action="${escapeHtml(CLI_AUTHORIZE_PATH)}">` +
    `<input type="hidden" name="request" value="${escapeHtml(input.request)}">` +
    '<button type="submit" name="decision" value="approve">Approve</button>' +
    '<button type="submit" name="decision" value="deny" class="secondary">Deny</button>' +
    "</form>";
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

function sendApprovalPage(req: http.IncomingMessage, res: http.ServerResponse, html: string, port: number): void {
  const body = Buffer.from(html, "utf8");
  const headers: Record<string, string> = {
    ...PAGE_SECURITY_HEADERS,
    // form-action must list the loopback origin: browsers enforce it on the post-submit redirect.
    "Content-Security-Policy":
      `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://127.0.0.1:${port}; ` +
      "frame-ancestors 'none'; base-uri 'none'",
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.length),
  };
  if (!req.complete) headers["Connection"] = "close";
  res.writeHead(200, headers);
  res.end(body);
}

function messagePage(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  title: string,
  message: string,
  link?: { href: string; text: string },
): void {
  sendPage(req, res, status, renderMessagePage(link ? { title, message, link } : { title, message }));
}

function invalidLinkPage(req: http.IncomingMessage, res: http.ServerResponse): void {
  messagePage(req, res, 400, "This sign-in link is not valid", "Run draftmesh login again.");
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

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

function sendJsonText(req: http.IncomingMessage, res: http.ServerResponse, status: number, text: string): void {
  const body = Buffer.from(text, "utf8");
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Length": String(body.length),
  };
  // A body we stopped reading part-way cannot share the connection with a next request.
  if (!req.complete) headers["Connection"] = "close";
  res.writeHead(status, headers);
  res.end(body);
}

function sendJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, value: unknown): void {
  sendJsonText(req, res, status, JSON.stringify(value));
}

type JsonBodyResult = { ok: true; value: Record<string, unknown> } | { ok: false; status: 400 | 413 | 415 };
type RawBodyResult = { ok: true; text: string } | { ok: false; status: 400 | 413 };

/** `application/json`, ≤ 4 KiB (declared and received), parsing to a JSON object. */
async function readJsonObjectBody(req: http.IncomingMessage): Promise<JsonBodyResult> {
  const rawType = req.headers["content-type"];
  const mediaType = (typeof rawType === "string" ? (rawType.split(";")[0] ?? "") : "").trim().toLowerCase();
  if (mediaType !== "application/json") {
    await drain(req);
    return { ok: false, status: 415 };
  }
  const declared = req.headers["content-length"];
  if (typeof declared === "string" && declared.trim() !== "") {
    const n = Number(declared);
    if (Number.isFinite(n) && n > TOKEN_BODY_LIMIT) {
      await drain(req);
      return { ok: false, status: 413 };
    }
  }
  const raw = await new Promise<RawBodyResult>((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let settled = false;
    const finish = (value: RawBodyResult): void => {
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
        if (size > TOKEN_BODY_LIMIT + MAX_DRAIN_BYTES) {
          req.pause();
          finish({ ok: false, status: 413 });
        }
        return;
      }
      if (size > TOKEN_BODY_LIMIT) {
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
  if (!raw.ok) return raw;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.text);
  } catch {
    return { ok: false, status: 400 };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { ok: false, status: 400 };
  return { ok: true, value: parsed as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

function pathnameOf(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? "/", "http://x").pathname;
  } catch {
    return "";
  }
}

/** For logs: the error's name and message, never request data. */
function errorLabel(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : "non-error thrown";
}

export function createCliAuthorize(opts: CliAuthorizeOptions): CliAuthorizeHandle {
  const now = (): number => (opts.now ? opts.now() : Date.now());
  const requests = createPendingStore<ApprovalRequest>({ ttlMs: CLI_REQUEST_TTL_MS, maxEntries: PENDING_MAX_ENTRIES, now });
  const codes = createPendingStore<IssuedCode>({ ttlMs: CLI_CODE_TTL_MS, maxEntries: PENDING_MAX_ENTRIES, now });
  /** Sliding-window rate limit for /cli/token, per client key (client-rate-limit.ts), bounded in keys. */
  const tokenLimiter = createSlidingWindowLimiter({
    limit: CLI_TOKEN_RATE_LIMIT,
    windowMs: RATE_WINDOW_MS,
    maxKeys: opts.rateLimitMaxKeys ?? CLI_TOKEN_RATE_MAX_KEYS,
    now,
  });

  async function getAuthorize(req: http.IncomingMessage, res: http.ServerResponse, member: MemberRecord | null): Promise<void> {
    const q = parseAuthorizeQuery(req.url);
    if (!q.ok) {
      invalidLinkPage(req, res);
      return;
    }
    if (!memberActive(member)) {
      // Fallback only: the front normally redirects a signed-out browser before calling us.
      const returnTo = sanitizeReturnTo(req.url);
      const href = returnTo === undefined ? "/auth/login" : `/auth/login?return_to=${encodeURIComponent(returnTo)}`;
      messagePage(req, res, 401, "Sign in to DraftMesh first", "Sign in, then approve the DraftMesh CLI.", {
        href,
        text: "Sign in",
      });
      return;
    }
    const request = requests.put({
      memberId: member.id,
      redirectUri: q.redirectUri,
      port: q.port,
      state: q.state,
      codeChallenge: q.codeChallenge,
      name: q.name,
    });
    sendApprovalPage(req, res, renderApprovalPage({ request, member, name: q.name, port: q.port }), q.port);
  }

  async function postAuthorize(req: http.IncomingMessage, res: http.ServerResponse, member: MemberRecord | null): Promise<void> {
    const form = await readForm(req);
    if (!form.ok) {
      const message =
        form.status === 413
          ? "That form submission is too large."
          : form.status === 415
            ? "That form submission was not in a format DraftMesh accepts."
            : "That form submission could not be read.";
      messagePage(req, res, form.status, "Something went wrong", message);
      return;
    }
    const rec = requests.take(form.fields["request"] ?? "");
    if (rec === null) {
      messagePage(req, res, 400, "This approval request expired", "This approval request expired. Run draftmesh login again.");
      return;
    }
    // The request is consumed from here on, whatever follows.
    if (!memberActive(member) || member.id !== rec.memberId) {
      messagePage(
        req,
        res,
        403,
        "This approval request is not yours",
        "Only the person who opened this approval page can answer it. Run draftmesh login again.",
      );
      return;
    }
    const decision = form.fields["decision"];
    const state = encodeURIComponent(rec.state);
    if (decision === "approve") {
      const code = codes.put({
        memberId: rec.memberId,
        redirectUri: rec.redirectUri,
        codeChallenge: rec.codeChallenge,
        name: rec.name,
      });
      sendRedirect(req, res, 303, `${rec.redirectUri}?code=${encodeURIComponent(code)}&state=${state}`);
      return;
    }
    if (decision === "deny") {
      sendRedirect(req, res, 303, `${rec.redirectUri}?error=access_denied&state=${state}`);
      return;
    }
    messagePage(req, res, 400, "Something went wrong", "Choose Approve or Deny. Run draftmesh login again.");
  }

  async function postToken(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 1. Rate limit: only requests that do not produce a live code count, and a live code is never
    //    refused. Without server.trustedProxy every request behind the TLS proxy shares one key, so a
    //    budget anyone could spend with junk would lock real CLI logins out (anonymous callers cannot
    //    mint codes).
    const key = clientKey(req, opts.trustedProxy === true);
    const limited = (): boolean => {
      const decision = tokenLimiter.hit(key);
      if (decision.ok) return false;
      res.setHeader("Retry-After", String(decision.retryAfterSeconds));
      sendJson(req, res, 429, { code: "rate_limited" });
      return true;
    };
    // 2. Origin: the CLI sends none, but a browser-sent one must be ours.
    const origin = req.headers["origin"];
    if (origin !== undefined && !originAllowedForPost(origin, opts.publicOrigin())) {
      await drain(req);
      sendJson(req, res, 403, { code: "forbidden" });
      return;
    }
    // 3. Body.
    const body = await readJsonObjectBody(req);
    if (!body.ok) {
      if (limited()) return;
      if (body.status === 413) sendJson(req, res, 413, { code: "payload_too_large" });
      else if (body.status === 415) sendJson(req, res, 415, { code: "unsupported_media_type" });
      else sendJsonText(req, res, 400, INVALID_REQUEST_BODY);
      return;
    }
    const { code, code_verifier: verifier, redirect_uri: redirectUri } = body.value;
    if (typeof code !== "string" || typeof verifier !== "string" || typeof redirectUri !== "string") {
      if (limited()) return;
      sendJsonText(req, res, 400, INVALID_REQUEST_BODY);
      return;
    }
    // 4. Take the code FIRST: it is burned whatever follows.
    const rec = codes.take(code);
    if (rec === null && limited()) return;
    // 5. Checks; every failure answers the same bytes.
    if (rec === null || redirectUri !== rec.redirectUri || !verifyCodeChallenge(verifier, rec.codeChallenge)) {
      sendJsonText(req, res, 400, INVALID_GRANT_BODY);
      return;
    }
    const member = await opts.meta.members.get(rec.memberId);
    if (!memberActive(member)) {
      sendJsonText(req, res, 400, INVALID_GRANT_BODY);
      return;
    }
    // 6. Mint (mintPat appends token.created).
    const { token, rawToken } = await opts.admin.mintPat({ member, name: rec.name, ttlDays: null });
    // 7. Activity (best effort).
    try {
      await opts.meta.activity.append({
        actorId: member.id,
        actorKind: "member",
        action: "cli.authorized",
        detail: { tokenId: token.id, name: token.name },
        at: now(),
      });
    } catch (err) {
      opts.log(`cli-authorize: activity append failed (${errorLabel(err)})`);
    }
    opts.log(`cli-authorize: issued CLI token ${token.id} to member ${member.id}`);
    // 8. Answer.
    const answer: CliTokenResponse = {
      token: rawToken,
      id: token.id,
      name: token.name,
      expiresAt: token.expiresAt === null ? null : new Date(token.expiresAt).toISOString(),
      capability: ROLE_CAPABILITY[member.role],
      origin: opts.publicOrigin(),
      member: { id: member.id, email: member.email, displayName: member.displayName, role: member.role },
    };
    sendJson(req, res, 200, answer);
  }

  return {
    ownsRoute(method: string, pathname: string): boolean {
      return ROUTES.has(`${method} ${pathname}`);
    },

    async handle(req, res, ctx): Promise<void> {
      const method = req.method ?? "";
      const pathname = pathnameOf(req.url);
      const route = `${method} ${pathname}`;
      try {
        if (route === `GET ${CLI_AUTHORIZE_PATH}`) await getAuthorize(req, res, ctx.member);
        else if (route === `POST ${CLI_AUTHORIZE_PATH}`) await postAuthorize(req, res, ctx.member);
        else if (route === `POST ${CLI_TOKEN_PATH}`) await postToken(req, res);
        else {
          await drain(req);
          sendJson(req, res, 404, { code: "not_found" });
        }
      } catch (err) {
        // Never the body or query: they may hold a code, verifier or state.
        opts.log(`cli-authorize: ${route} failed (${errorLabel(err)})`);
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (pathname === CLI_TOKEN_PATH) sendJson(req, res, 500, { code: "server_error" });
        else messagePage(req, res, 500, "Something went wrong", "DraftMesh could not finish this request. Try again.");
      }
    },

    close(): void {
      requests.clear();
      codes.clear();
      tokenLimiter.clear();
    },
  };
}
