// DraftMesh's own OAuth authorization server for /mcp, for servers with no identity provider that can
// be one (providers builtin and none). It lets a person connect Claude, ChatGPT, Cursor or any other
// MCP client by pasting the server's address and approving in the browser: no token, no terminal.
//
//   1. The app gets a 401 from /mcp, reads /.well-known/*, and registers at POST /oauth/register.
//   2. It opens GET /oauth/authorize in a browser. A signed-in person (under `none`, the local
//      owner) sees who is asking and where the answer goes, and approves or denies.
//   3. We 303 a one-time code to the app's redirect URI.
//   4. The app exchanges code + PKCE verifier at POST /oauth/token for an access token (one hour)
//      and a refresh token (single use, 90 days, renewed at each refresh).
//
// Rules this file keeps:
//  - The token acts for the person with their role and is accepted on /mcp only (front-listener.ts).
//    It never counts as the person where a rule needs one (policy `viaToken`).
//  - Registration is open, as every MCP client expects, so it stores nothing: a client id IS its
//    registration (name + redirect URIs), checked again on every use. There is nothing to fill up.
//    A signature would add nothing, since anyone may register anything.
//  - For the same reason the app's name is only a claim. The page shows where the approval goes, and
//    nothing is ever redirected there before a person decides: an invalid request answers with a page.
//  - Tokens are stored as sha256 hashes. No code, token, verifier or state reaches a log line.
//  - Client ID Metadata Documents are not offered: they would make the server fetch URLs strangers
//    choose, and fail where a server has no way out to the internet.

import type * as http from "node:http";
import type { MemberRecord, MetaStore, NewOAuthTokens } from "@draftmesh/platform/meta/meta-store";
import { createPendingStore } from "@draftmesh/server/auth/pending-store";
import { isValidCodeChallenge, verifyCodeChallenge } from "@draftmesh/server/auth/pkce";
import { hashSessionToken, mintSessionToken } from "@draftmesh/server/auth/session-token";
import {
  PAGE_SECURITY_HEADERS,
  escapeHtml,
  readForm,
  renderMessagePage,
  sendPage,
  sendRedirect,
} from "@draftmesh/server/auth/providers/builtin-pages";
import { drain, readJsonObjectBody, sendJson } from "./json-body.js";
import { AS_METADATA_PATHS, PRM_PATHS, challengeFor, protectedResourceMetadata } from "./mcp-oauth.js";
import { isLoopbackHostname } from "./request-gates.js";
import {
  MCP_RESOURCE_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_TOKEN_PATH,
  type McpOAuthVerdict,
  type OssMcpOAuth,
  type OssOAuthRoutes,
} from "./types.js";

export const OAUTH_ACCESS_TOKEN_PREFIX = "dm_oat_";
export const OAUTH_REFRESH_TOKEN_PREFIX = "dm_ort_";
export const OAUTH_CLIENT_ID_PREFIX = "dm_app_";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const OAUTH_REQUEST_TTL_MS = 10 * MINUTE; // approval page → decision
export const OAUTH_CODE_TTL_MS = MINUTE; // decision → token
export const OAUTH_ACCESS_TTL_MS = 60 * MINUTE;
export const OAUTH_REFRESH_TTL_MS = 90 * DAY;
/** A spent refresh token still works this long, for a client that lost our answer or refreshed twice at once. */
export const OAUTH_REFRESH_GRACE_MS = MINUTE;

const PENDING_MAX_ENTRIES = 1000;
const TOUCH_INTERVAL_MS = MINUTE;
const BODY_LIMIT = 16 * 1024;
const NAME_MAX = 80;
const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 512;
/** Keeps the authorize URL, with the client id in it, short enough to survive the sign-in detour (return-to.ts). */
const MAX_CLIENT_ID_LENGTH = 1200;
const MAX_STATE_LENGTH = 1024;
const MAX_TOKEN_LENGTH = 128;
const DEFAULT_APP_NAME = "Unnamed app";

/** Editors that answer on their own link scheme without the dot RFC 8252 asks of one. */
const APP_SCHEMES: ReadonlySet<string> = new Set(["cursor:", "vscode:", "vscode-insiders:", "windsurf:"]);

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export interface OAuthClient {
  name: string;
  redirectUris: string[];
}

/** An app's name for display: one line, no control or invisible formatting characters, at most 80 units. */
function appName(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_APP_NAME;
  let out = "";
  for (const ch of raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim()) {
    if (out.length + ch.length > NAME_MAX) break;
    out += ch;
  }
  return out.trim() || DEFAULT_APP_NAME;
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

function isLoopbackHttp(u: URL): boolean {
  return u.protocol === "http:" && isLoopbackHostname(u.hostname);
}

/** https anywhere, http on this computer only, or an app's own link scheme. Never javascript:, data:, file: … */
export function isAllowedRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > MAX_REDIRECT_URI_LENGTH) return false;
  // Printable ASCII without spaces, quotes or a fragment: what is stored is what goes in Location.
  if (!/^[!$-~]+$/.test(raw) || raw.includes("\\")) return false;
  const u = parseUrl(raw);
  if (u === null || u.username !== "" || u.password !== "") return false;
  if (u.protocol === "https:") return u.hostname !== "";
  if (u.protocol === "http:") return isLoopbackHttp(u);
  return APP_SCHEMES.has(u.protocol) || /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(u.protocol);
}

export function encodeClientId(client: OAuthClient): string {
  return OAUTH_CLIENT_ID_PREFIX + Buffer.from(JSON.stringify([client.name, ...client.redirectUris]), "utf8").toString("base64url");
}

/** The registration a client id carries, re-checked; null for anything `encodeClientId` would not have written. */
export function decodeClientId(id: unknown): OAuthClient | null {
  if (typeof id !== "string" || id.length > MAX_CLIENT_ID_LENGTH || !id.startsWith(OAUTH_CLIENT_ID_PREFIX)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(id.slice(OAUTH_CLIENT_ID_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const [name, ...redirectUris] = parsed as unknown[];
  if (typeof name !== "string" || appName(name) !== name) return null;
  if (redirectUris.length < 1 || redirectUris.length > MAX_REDIRECT_URIS || !redirectUris.every(isAllowedRedirectUri)) return null;
  const client = { name, redirectUris };
  return encodeClientId(client) === id ? client : null;
}

/** Exact match, except that a loopback address may use any port (RFC 8252 §7.3): native apps pick a free one. */
export function redirectUriRegistered(client: OAuthClient, uri: string): boolean {
  if (!isAllowedRedirectUri(uri)) return false;
  if (client.redirectUris.includes(uri)) return true;
  const asked = parseUrl(uri);
  if (asked === null || !isLoopbackHttp(asked)) return false;
  return client.redirectUris.some((registered) => {
    const r = parseUrl(registered);
    return r !== null && isLoopbackHttp(r) && r.hostname === asked.hostname && r.pathname === asked.pathname && r.search === asked.search;
  });
}

/** Where an approval goes, in words a person can check. */
function destination(uri: string): { host: string; local: boolean } {
  const u = new URL(uri);
  if (u.protocol === "https:") return { host: u.host, local: false };
  if (u.protocol === "http:") return { host: u.hostname, local: true };
  return { host: u.protocol.slice(0, -1), local: true };
}

// ---------------------------------------------------------------------------
// Approval page
// ---------------------------------------------------------------------------

const STYLE = [
  "*{box-sizing:border-box}",
  "body{margin:0;background:#f5f5f2;color:#1d1d1b;font:16px/1.5 system-ui,-apple-system,'Segoe UI',Roboto,sans-serif}",
  "main{max-width:28rem;margin:8vh auto;padding:2rem;background:#fff;border:1px solid #e0e0da;border-radius:10px;overflow-wrap:anywhere}",
  "h1{margin:0 0 .75rem;font-size:1.4rem}",
  "p{margin:.5rem 0}",
  "ul{margin:.5rem 0;padding-left:1.25rem}",
  ".to{margin:1rem 0;padding:.75rem;background:#f5f5f2;border-radius:6px}",
  "button{width:100%;margin-top:1rem;padding:.65rem;font:inherit;font-weight:600;color:#fff;background:#2f5d50;border:0;border-radius:6px;cursor:pointer}",
  "button.secondary{color:#1d1d1b;background:#efefea;border:1px solid #c6c6bf}",
  "button:focus-visible{outline:3px solid #1d1d1b;outline-offset:2px}",
  ".muted{color:#5c5c57;font-size:.9rem}",
].join("");

const EDITS = ["Read, comment on, change and delete documents, in every workspace you can open", "Create workspaces"];
const ROLE_CAN: Readonly<Record<MemberRecord["role"], readonly string[]>> = {
  owner: EDITS,
  editor: EDITS,
  commenter: ["Read documents and comment on them, in every workspace you can open"],
};

function renderApprovalPage(input: { request: string; member: MemberRecord; name: string; redirectUri: string }): string {
  const { member, name } = input;
  const to = destination(input.redirectUri);
  const title = `Connect ${name} to DraftMesh?`;
  const where = to.local
    ? `<p class="to">Your approval goes to an app on <strong>this computer</strong> (${escapeHtml(to.host)}). ` +
      "Approve only if you just started connecting it yourself.</p>"
    : `<p class="to">Your approval goes to <strong>${escapeHtml(to.host)}</strong>. ` +
      "Approve only if you know that site and just started connecting it yourself.</p>";
  return (
    "<!doctype html>\n" +
    '<html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="referrer" content="same-origin">' +
    `<title>${escapeHtml(title)}</title><style>${STYLE}</style></head><body><main>` +
    `<h1>${escapeHtml(title)}</h1>` +
    `<p>You are signed in as ${escapeHtml(member.displayName)}${member.email !== null ? ` (${escapeHtml(member.email)})` : ""}. ` +
    "The app will be able to:</p>" +
    `<ul>${ROLE_CAN[member.role].map((can) => `<li>${escapeHtml(can)}</li>`).join("")}</ul>` +
    "<p>Its work is marked as done by an app for you. Where a decision needs a person, it has to ask you.</p>" +
    where +
    `<form method="post" action="${escapeHtml(OAUTH_AUTHORIZE_PATH)}">` +
    `<input type="hidden" name="request" value="${escapeHtml(input.request)}">` +
    '<button type="submit" name="decision" value="approve">Approve</button>' +
    '<button type="submit" name="decision" value="deny" class="secondary">Deny</button>' +
    "</form>" +
    '<p class="muted">You can disconnect it at any time in Settings → Agents.</p>' +
    "</main></body></html>\n"
  );
}

/**
 * The page's own CSP leaves out form-action. Browsers apply it to every redirect after the submit, and
 * where the app's site sends the browser next is not ours to know, so listing one origin would strand
 * people on a blank page. The page has one form and no unescaped input.
 */
function sendApprovalPage(req: http.IncomingMessage, res: http.ServerResponse, html: string): void {
  const body = Buffer.from(html, "utf8");
  res.writeHead(200, {
    ...PAGE_SECURITY_HEADERS,
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

function messagePage(req: http.IncomingMessage, res: http.ServerResponse, status: number, title: string, message: string): void {
  sendPage(req, res, status, renderMessagePage({ title, message }));
}

const START_AGAIN = "Go back to the app and connect it again.";

// ---------------------------------------------------------------------------
// Authorization server
// ---------------------------------------------------------------------------

export interface McpAuthorizeOptions {
  meta: MetaStore;
  publicOrigin(): string;
  log(line: string): void;
  now?(): number;
}

export interface McpAuthorizeHandle {
  /** For the front's /mcp and /.well-known/*. */
  oauth: OssMcpOAuth;
  /** For the front's /oauth/*. */
  routes: OssOAuthRoutes;
  close(): void;
}

interface ApprovalRequest {
  memberId: string;
  clientId: string;
  client: OAuthClient;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
}
type IssuedCode = Omit<ApprovalRequest, "state">;

const INVALID: McpOAuthVerdict = { ok: false, status: 401, reason: "invalid_token" };
const SINGLE_PARAMS = [
  "response_type",
  "client_id",
  "redirect_uri",
  "state",
  "code_challenge",
  "code_challenge_method",
] as const;

function errorLabel(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : "non-error thrown";
}

function active(member: MemberRecord | null): member is MemberRecord {
  return member !== null && member.disabledAt === null;
}

export function createMcpAuthorize(opts: McpAuthorizeOptions): McpAuthorizeHandle {
  const { meta } = opts;
  const now = (): number => (opts.now ? opts.now() : Date.now());
  const origin = (): string => opts.publicOrigin().replace(/\/+$/, "");
  const requests = createPendingStore<ApprovalRequest>({ ttlMs: OAUTH_REQUEST_TTL_MS, maxEntries: PENDING_MAX_ENTRIES, now });
  const codes = createPendingStore<IssuedCode>({ ttlMs: OAUTH_CODE_TTL_MS, maxEntries: PENDING_MAX_ENTRIES, now });

  async function audit(memberId: string, action: string, detail: Record<string, unknown>): Promise<void> {
    try {
      await meta.activity.append({ actorId: memberId, actorKind: "member", action, detail, at: now() });
    } catch (err) {
      opts.log(`oauth: activity append failed (${errorLabel(err)})`);
    }
  }

  /** RFC 8707: a request naming a resource must mean this server's /mcp (or the server as a whole). */
  function resourceOk(values: readonly string[]): boolean {
    const mine = [origin(), `${origin()}${MCP_RESOURCE_PATH}`].map((v) => new URL(v).href.replace(/\/$/, ""));
    return values.every((v) => {
      const u = parseUrl(v);
      return u !== null && mine.includes(u.href.replace(/\/$/, ""));
    });
  }

  /** The answer to an authorization request, with `iss` (RFC 9207) so the app can tell who sent it. */
  function redirectTo(rec: ApprovalRequest, params: Record<string, string>): string {
    const query = new URLSearchParams({ ...params, ...(rec.state !== null ? { state: rec.state } : {}), iss: origin() });
    return `${rec.redirectUri}${rec.redirectUri.includes("?") ? "&" : "?"}${query.toString()}`;
  }

  // ---- POST /oauth/register (RFC 7591) ----

  async function register(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJsonObjectBody(req, BODY_LIMIT);
    if (!body.ok) {
      sendJson(req, res, body.status, { error: "invalid_client_metadata", error_description: "Send the client metadata as a JSON object." });
      return;
    }
    const { redirect_uris: uris, client_name: rawName, grant_types: grants } = body.value;
    if (Array.isArray(grants) && !grants.includes("authorization_code")) {
      sendJson(req, res, 400, { error: "invalid_client_metadata", error_description: "Only the authorization_code grant is supported." });
      return;
    }
    // An app may list addresses for several of its editions: keep the usable ones and say which.
    const redirectUris = Array.isArray(uris) ? [...new Set(uris.filter(isAllowedRedirectUri))].slice(0, MAX_REDIRECT_URIS) : [];
    if (redirectUris.length === 0) {
      sendJson(req, res, 400, {
        error: "invalid_redirect_uri",
        error_description: "redirect_uris needs an https address, a loopback http address or an app's own link scheme.",
      });
      return;
    }
    const client: OAuthClient = { name: appName(rawName), redirectUris };
    const clientId = encodeClientId(client);
    if (clientId.length > MAX_CLIENT_ID_LENGTH) {
      sendJson(req, res, 400, { error: "invalid_client_metadata", error_description: "The name and redirect_uris are too long." });
      return;
    }
    sendJson(req, res, 201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(now() / 1000),
      client_name: client.name,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  }

  // ---- /oauth/authorize ----

  function getAuthorize(req: http.IncomingMessage, res: http.ServerResponse, member: MemberRecord | null): void {
    const invalid = (message: string): void => messagePage(req, res, 400, "This app can't be connected", `${message} ${START_AGAIN}`);
    const params = new URL(req.url ?? "/", "http://x").searchParams;
    if (SINGLE_PARAMS.some((key) => params.getAll(key).length > 1)) return invalid("Its request was not valid.");
    const clientId = params.get("client_id") ?? "";
    const client = decodeClientId(clientId);
    if (client === null) return invalid("DraftMesh does not recognise the app that sent you here.");
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!redirectUriRegistered(client, redirectUri)) return invalid("It asked for the approval to go to an address it did not register.");
    const codeChallenge = params.get("code_challenge") ?? "";
    const state = params.get("state");
    if (
      params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" ||
      !isValidCodeChallenge(codeChallenge) ||
      (state !== null && state.length > MAX_STATE_LENGTH)
    ) {
      return invalid("Its request was not valid.");
    }
    if (!resourceOk(params.getAll("resource"))) return invalid(`It asked for a different server than ${origin()}${MCP_RESOURCE_PATH}.`);
    // The front sends a signed-out browser to sign in before calling us; this is only its fallback.
    if (!active(member)) return messagePage(req, res, 401, "Sign in to DraftMesh first", `Sign in, then connect the app. ${START_AGAIN}`);

    const request = requests.put({ memberId: member.id, clientId, client, redirectUri, state, codeChallenge });
    sendApprovalPage(req, res, renderApprovalPage({ request, member, name: client.name, redirectUri }));
  }

  async function postAuthorize(req: http.IncomingMessage, res: http.ServerResponse, member: MemberRecord | null): Promise<void> {
    const form = await readForm(req);
    if (!form.ok) return messagePage(req, res, form.status, "Something went wrong", `That form could not be read. ${START_AGAIN}`);
    // Consumed here, whatever follows.
    const rec = requests.take(form.fields["request"] ?? "");
    if (rec === null) return messagePage(req, res, 400, "This request expired", START_AGAIN);
    if (!active(member) || member.id !== rec.memberId) {
      return messagePage(req, res, 403, "This request is not yours", `Only the person who opened this page can answer it. ${START_AGAIN}`);
    }
    const decision = form.fields["decision"];
    if (decision === "approve") {
      const code = codes.put({
        memberId: rec.memberId,
        clientId: rec.clientId,
        client: rec.client,
        redirectUri: rec.redirectUri,
        codeChallenge: rec.codeChallenge,
      });
      sendRedirect(req, res, 303, redirectTo(rec, { code }));
    } else if (decision === "deny") {
      sendRedirect(req, res, 303, redirectTo(rec, { error: "access_denied" }));
    } else {
      messagePage(req, res, 400, "Something went wrong", `Choose Approve or Deny. ${START_AGAIN}`);
    }
  }

  // ---- POST /oauth/token ----

  function mintTokens(): { raw: { access: string; refresh: string }; stored: NewOAuthTokens } {
    const at = now();
    const raw = {
      access: OAUTH_ACCESS_TOKEN_PREFIX + mintSessionToken(),
      refresh: OAUTH_REFRESH_TOKEN_PREFIX + mintSessionToken(),
    };
    return {
      raw,
      stored: {
        accessHash: hashSessionToken(raw.access),
        accessExpiresAt: at + OAUTH_ACCESS_TTL_MS,
        refreshHash: hashSessionToken(raw.refresh),
        refreshExpiresAt: at + OAUTH_REFRESH_TTL_MS,
      },
    };
  }

  async function token(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const refuse = (error: string, status = 400): void => sendJson(req, res, status, { error });
    const form = await readForm(req);
    if (!form.ok) return refuse("invalid_request", form.status);
    const f = form.fields;
    if (f["resource"] !== undefined && !resourceOk([f["resource"]])) return refuse("invalid_target");
    const clientId = f["client_id"] ?? "";
    const answer = (raw: { access: string; refresh: string }): void =>
      sendJson(req, res, 200, {
        access_token: raw.access,
        token_type: "Bearer",
        expires_in: OAUTH_ACCESS_TTL_MS / 1000,
        refresh_token: raw.refresh,
      });

    if (f["grant_type"] === "authorization_code") {
      // Taken first, so a wrong verifier burns the code. Every failure answers the same.
      const rec = codes.take(f["code"] ?? "");
      if (
        rec === null ||
        clientId !== rec.clientId ||
        f["redirect_uri"] !== rec.redirectUri ||
        !verifyCodeChallenge(f["code_verifier"] ?? "", rec.codeChallenge) ||
        !active(await meta.members.get(rec.memberId))
      ) {
        return refuse("invalid_grant");
      }
      const minted = mintTokens();
      const grant = await meta.oauthGrants.create({
        memberId: rec.memberId,
        clientId,
        clientName: rec.client.name,
        redirectHost: destination(rec.redirectUri).host,
        now: now(),
        tokens: minted.stored,
      });
      await audit(rec.memberId, "app.connected", { grantId: grant.id, name: grant.clientName, redirectHost: grant.redirectHost });
      opts.log(`oauth: member ${rec.memberId} connected an app (${grant.id})`);
      return answer(minted.raw);
    }

    if (f["grant_type"] === "refresh_token") {
      const raw = f["refresh_token"] ?? "";
      if (!raw.startsWith(OAUTH_REFRESH_TOKEN_PREFIX) || raw.length > MAX_TOKEN_LENGTH) return refuse("invalid_grant");
      const minted = mintTokens();
      const result = await meta.oauthGrants.refresh({
        refreshHash: hashSessionToken(raw),
        clientId,
        now: now(),
        graceMs: OAUTH_REFRESH_GRACE_MS,
        tokens: minted.stored,
      });
      if (result.ok) return answer(minted.raw);
      if (result.error === "reused") {
        opts.log(`oauth: a used refresh token came back; app connection ${result.grant.id} was disconnected`);
        await audit(result.grant.memberId, "app.disconnected", {
          grantId: result.grant.id,
          name: result.grant.clientName,
          reason: "refresh_token_reused",
        });
      }
      return refuse("invalid_grant");
    }

    refuse("unsupported_grant_type");
  }

  // ---- /mcp + /.well-known ----

  function metadata(): Record<string, unknown> {
    const issuer = origin();
    return {
      issuer,
      authorization_endpoint: `${issuer}${OAUTH_AUTHORIZE_PATH}`,
      token_endpoint: `${issuer}${OAUTH_TOKEN_PATH}`,
      registration_endpoint: `${issuer}${OAUTH_REGISTER_PATH}`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      authorization_response_iss_parameter_supported: true,
    };
  }

  const oauth: OssMcpOAuth = {
    authorizationServer: async () => ({ issuer: origin() }),
    serveWellKnown: async (req, res, pathname) => {
      const prm = (PRM_PATHS as readonly string[]).includes(pathname);
      if (!prm && !(AS_METADATA_PATHS as readonly string[]).includes(pathname)) return false;
      sendJson(req, res, 200, prm ? protectedResourceMetadata(origin(), origin()) : metadata());
      return true;
    },
    challenge: async (error) => challengeFor(origin(), true, error),
    verify: async (raw) => {
      if (!raw.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) || raw.length > MAX_TOKEN_LENGTH) return INVALID;
      const at = now();
      const found = await meta.oauthGrants.getByAccessHash(hashSessionToken(raw), at);
      if (found === null) return INVALID;
      const { grant, accessExpiresAt } = found;
      const member = await meta.members.get(grant.memberId);
      if (member === null) return INVALID;
      if (member.disabledAt !== null) return { ok: false, status: 403, reason: "member_disabled" };
      if (grant.lastUsedAt === null || at - grant.lastUsedAt >= TOUCH_INTERVAL_MS) {
        // Best effort: a failed touch never fails the call.
        void meta.oauthGrants.touch(grant.id, at).catch(() => {});
      }
      return {
        ok: true,
        caller: {
          kind: "member",
          via: "oauth",
          member,
          grant: {
            issuer: origin(),
            clientId: grant.clientId,
            clientName: grant.clientName,
            memberId: member.id,
            expiresAt: accessExpiresAt,
          },
        },
      };
    },
  };

  const handlers: Readonly<Record<string, (req: http.IncomingMessage, res: http.ServerResponse, member: MemberRecord | null) => unknown>> = {
    [`GET ${OAUTH_AUTHORIZE_PATH}`]: getAuthorize,
    [`POST ${OAUTH_AUTHORIZE_PATH}`]: postAuthorize,
    [`POST ${OAUTH_TOKEN_PATH}`]: token,
    [`POST ${OAUTH_REGISTER_PATH}`]: register,
  };

  const routes: OssOAuthRoutes = {
    ownsRoute: (method, pathname) => Object.hasOwn(handlers, `${method} ${pathname}`),
    async handle(req, res, ctx) {
      const pathname = new URL(req.url ?? "/", "http://x").pathname;
      const route = `${req.method ?? ""} ${pathname}`;
      const handler = Object.hasOwn(handlers, route) ? handlers[route] : undefined;
      if (handler === undefined) {
        await drain(req);
        sendJson(req, res, 404, { code: "not_found" });
        return;
      }
      try {
        await handler(req, res, ctx.member);
      } catch (err) {
        // Never the body or query: they may hold a code, verifier, token or state.
        opts.log(`oauth: ${route} failed (${errorLabel(err)})`);
        if (res.headersSent) res.destroy();
        else if (pathname === OAUTH_AUTHORIZE_PATH) messagePage(req, res, 500, "Something went wrong", `DraftMesh could not finish this request. ${START_AGAIN}`);
        else sendJson(req, res, 500, { error: "server_error" });
      }
    },
  };

  return {
    oauth,
    routes,
    close() {
      requests.clear();
      codes.clear();
    },
  };
}
