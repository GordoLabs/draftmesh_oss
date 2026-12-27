// The OSS front: the single ingress of the OSS host and the trust boundary of the whole thing
// (p2-interfaces §9). It strips every client-sent trusted identity header, applies the Host
// allowlist, authenticates the caller (provider none: the internal bearer → the local owner;
// builtin: a session cookie AND the internal bearer; any provider: dm_agt_/dm_pat_ bearers
// verified against MetaStore), stamps the trusted `x-dm-principal-*` / `x-dm-api-*` headers
// plus `authorization: Bearer <internal>`, and forwards to composeHost's inner listener.
// `/mcp`, `/auth/*`, `GET /v1/auth/me` and `/v1/instance/*` are served here and never reach
// host.ts, so the front applies the Host allowlist and the strict Origin rule to them itself.
// Phase 6 (p6-interfaces §11): `/.well-known/*` (OAuth discovery, else 404 — never inner or the
// SPA), `/mcp` OAuth access tokens (the ONLY place an `oauth` caller is built), and the
// browser-approval routes: the CLI login `/cli/authorize` + `/cli/token`, and `/oauth/*`, which connects
// an app to /mcp when this server is its own authorization server.
//
// Mirrors the posture of the cloud front (apps/daemon/src/cloud/front-listener.ts) without
// importing it (that module pulls WorkOS dependencies).

import type * as http from "node:http";
import type { Duplex } from "node:stream";
import type { MessageAudience, SyncErrorCode } from "@draftmesh/contracts";
import type { MemberRecord } from "@draftmesh/platform/meta/meta-store";
import {
  TRUSTED_IDENTITY_HEADERS,
  principalHeadersFor,
  type OssCaller,
} from "@draftmesh/server/oss/identity";
import { hostErrorEnvelope } from "../host/host.js";
import { tokensMatch } from "../host/token.js";
import { CLI_AUTHORIZE_PATH, CLI_TOKEN_PATH, OAUTH_AUTHORIZE_PATH, type OssFront, type OssFrontOptions } from "./types.js";
import { bearerFrom, verifyBearer } from "./bearer-auth.js";
import { OAUTH_ACCESS_TOKEN_PREFIX } from "./mcp-authorize.js";
import { isJwtShaped } from "./mcp-oauth.js";
import { hostAllowed, originAllowedForPost, wantsHtml } from "./request-gates.js";

export const DISCOVERY_PATH = "/__draftmesh/discovery";
export const MCP_PATH = "/mcp";
const MCP_METHODS = new Set(["POST", "GET", "DELETE"]);
/** The bare /mcp challenge when OAuth discovery is not served (p6-interfaces §10). */
const BARE_CHALLENGE = 'Bearer realm="draftmesh"';

/** A `Bearer dm_agt_…` / `Bearer dm_pat_…` credential, whatever else is wrong with the header. */
function hasDmApiBearer(headers: http.IncomingHttpHeaders): boolean {
  const value: unknown = headers.authorization;
  return typeof value === "string" && /^\s*bearer\s+dm_(?:agt|pat)_/i.test(value);
}

/** Upgrade: any `dm_` credential, in Authorization or offered as a WebSocket subprotocol. */
function upgradeCarriesDmCredential(headers: http.IncomingHttpHeaders): boolean {
  const auth: unknown = headers.authorization;
  if (typeof auth === "string" && /^\s*bearer\s+dm_/i.test(auth)) return true;
  const protocols: unknown = headers["sec-websocket-protocol"];
  const joined = Array.isArray(protocols) ? protocols.join(",") : typeof protocols === "string" ? protocols : "";
  return joined
    .split(",")
    .map((entry) => entry.trim())
    .some((entry) => entry.toLowerCase().startsWith("dm_"));
}

function stripTrustedHeaders(headers: http.IncomingHttpHeaders): void {
  for (const name of TRUSTED_IDENTITY_HEADERS) delete headers[name];
}

function sendEnvelope(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  code: SyncErrorCode,
  opts: { extra?: Record<string, unknown>; audience?: MessageAudience; headers?: Record<string, string>; status?: number } = {},
): void {
  req.resume();
  const env = hostErrorEnvelope(code, opts.audience);
  res.writeHead(opts.status ?? env.status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...opts.headers,
  });
  res.end(JSON.stringify({ ...env.body, ...opts.extra }));
}

function sendRedirect(req: http.IncomingMessage, res: http.ServerResponse, location: string): void {
  req.resume();
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
}

function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
  try {
    if (!socket.destroyed) socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  } catch {
    // The socket is going away regardless.
  }
  socket.destroy();
}

export function createOssFront(opts: OssFrontOptions): OssFront {
  const { provider, meta, installId, internalToken } = opts;
  const now = (): number => (opts.now !== undefined ? opts.now() : Date.now());
  /** none → the internal-bearer rules (§9.8); every other provider → the session rules (§9.9). */
  const sessionMode = provider.kind !== "none";

  function stamp(req: http.IncomingMessage, caller: OssCaller, withInternalBearer = true): void {
    Object.assign(req.headers, principalHeadersFor(caller, installId));
    if (withInternalBearer) req.headers.authorization = "Bearer " + internalToken;
  }

  async function serveInstance(req: http.IncomingMessage, res: http.ServerResponse, caller: OssCaller): Promise<void> {
    const handled = await opts.instanceRoutes(req, res, caller);
    if (!handled && !res.headersSent) sendEnvelope(req, res, "not_found");
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 1. Nothing a client sends may pose as a verified identity, on any path.
    stripTrustedHeaders(req.headers);

    // 2. Host allowlist (DNS rebinding).
    const publicOrigin = opts.publicOrigin();
    if (!hostAllowed(req.headers.host, publicOrigin)) {
      req.resume();
      res.writeHead(421, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Misdirected request");
      return;
    }

    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      sendEnvelope(req, res, "bad_request");
      return;
    }
    const method = req.method ?? "GET";
    const safeMethod = method === "GET" || method === "HEAD";

    // 4a. /.well-known/*: OAuth discovery when /mcp OAuth is enabled, else 404 JSON. Never inner
    //     (and so never the SPA fallback).
    if (pathname === "/.well-known" || pathname.startsWith("/.well-known/")) {
      if (!safeMethod) {
        sendEnvelope(req, res, "bad_request", { status: 405, headers: { Allow: "GET, HEAD" } });
        return;
      }
      const served = opts.mcpOAuth ? await opts.mcpOAuth.serveWellKnown(req, res, pathname) : false;
      if (!served) sendEnvelope(req, res, "not_found");
      return;
    }

    // 4b. /mcp: a verified dm_ bearer first; else (OAuth enabled) an access token, the identity
    //     provider's JWT or our own dm_oat_; never the
    //     Origin rule (MCP clients send none). An OAuth token is accepted on this path ONLY.
    if (pathname === MCP_PATH) {
      delete req.headers.cookie;
      let caller: OssCaller | null = null;
      if (hasDmApiBearer(req.headers)) {
        const raw = bearerFrom(req.headers);
        caller = raw !== null ? await verifyBearer(meta, raw, now()) : null;
      } else if (opts.mcpOAuth) {
        const raw = bearerFrom(req.headers);
        if (raw !== null && (isJwtShaped(raw) || raw.startsWith(OAUTH_ACCESS_TOKEN_PREFIX))) {
          const verdict = await opts.mcpOAuth.verify(raw);
          if (verdict.ok) {
            caller = verdict.caller;
          } else if (verdict.status === 403) {
            sendEnvelope(req, res, "forbidden", { audience: "agent_credential", extra: { reason: verdict.reason } });
            return;
          } else {
            sendEnvelope(req, res, "unauthorized", {
              audience: "agent_credential",
              headers: { "WWW-Authenticate": await opts.mcpOAuth.challenge("invalid_token") },
            });
            return;
          }
        }
      }
      if (caller === null) {
        sendEnvelope(req, res, "unauthorized", {
          audience: "agent_credential",
          headers: { "WWW-Authenticate": opts.mcpOAuth ? await opts.mcpOAuth.challenge() : BARE_CHALLENGE },
        });
        return;
      }
      if (!MCP_METHODS.has(method)) {
        sendEnvelope(req, res, "bad_request", { status: 405, headers: { Allow: "GET, POST, DELETE" } });
        return;
      }
      await opts.mcp(req, res, caller);
      return;
    }

    // 4c. /scim/*: a directory's own token and nothing else; no cookie, and never inner or the SPA.
    if (pathname === "/scim" || pathname.startsWith("/scim/")) {
      delete req.headers.cookie;
      if (opts.scim === undefined) sendEnvelope(req, res, "not_found");
      else await opts.scim(req, res);
      return;
    }

    // 3 + 5. /auth/*: the provider's own routes, behind the strict Origin rule for writes.
    if (pathname === "/auth" || pathname.startsWith("/auth/")) {
      if (!safeMethod && !originAllowedForPost(req.headers.origin, publicOrigin)) {
        sendEnvelope(req, res, "forbidden");
        return;
      }
      if (!provider.ownsRoute(method, pathname)) {
        sendEnvelope(req, res, "not_found");
        return;
      }
      await provider.handleRoute(req, res);
      return;
    }

    // 6. GET /v1/auth/me, before any bearer gate (the web fetches it without one).
    if (method === "GET" && pathname === "/v1/auth/me") {
      const body = await provider.me(req);
      if (body === null) {
        sendEnvelope(req, res, "not_found");
        return;
      }
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
      return;
    }

    // 9b. Browser approvals: the CLI login and connecting an app to /mcp. Before the /v1 logic;
    //     absent → falls through.
    const isCli = pathname === CLI_AUTHORIZE_PATH || pathname === CLI_TOKEN_PATH;
    const approval = isCli ? opts.cliAuthorize : pathname.startsWith("/oauth/") ? opts.oauthRoutes : undefined;
    if (approval !== undefined) {
      if (!approval.ownsRoute(method, pathname)) {
        sendEnvelope(req, res, "not_found");
        return;
      }
      if (pathname !== CLI_AUTHORIZE_PATH && pathname !== OAUTH_AUTHORIZE_PATH) {
        // Registration and the code exchange are cookie-less: the client proves itself with the PKCE
        // verifier only. The CLI's optional Origin is checked by its handler.
        delete req.headers.cookie;
        await approval.handle(req, res, { member: null });
        return;
      }
      if (method === "POST" && !originAllowedForPost(req.headers.origin, publicOrigin)) {
        sendEnvelope(req, res, "forbidden");
        return;
      }
      let member: MemberRecord | null;
      if (sessionMode) {
        member = (await provider.authenticate(req))?.member ?? null;
      } else {
        if (opts.localOwner === undefined) throw new Error("OSS front: provider none requires localOwner");
        member = await opts.localOwner();
      }
      if (member === null && sessionMode && method === "GET") {
        // Back to the approval page after sign-in (signInRedirect encodes req.url).
        const location = await provider.signInRedirect(req);
        if (location !== null) {
          sendRedirect(req, res, location);
          return;
        }
      }
      await approval.handle(req, res, { member });
      return;
    }

    // Same prefix test host.ts applies to its token-gated API surface.
    const isV1 = pathname.startsWith("/v1");
    const isDiscovery = pathname === DISCOVERY_PATH;
    const isInstance = pathname === "/v1/instance" || pathname.startsWith("/v1/instance/");

    // 7. A dm_ token selects the token branch and never falls back to a cookie.
    if ((isV1 || isDiscovery) && hasDmApiBearer(req.headers)) {
      delete req.headers.cookie;
      if (isDiscovery) {
        // Discovery hands out the internal token, which outranks every dm_ token.
        sendEnvelope(req, res, "forbidden", { audience: "agent_credential", extra: { reason: "api_token_not_permitted" } });
        return;
      }
      const raw = bearerFrom(req.headers);
      const caller = raw !== null ? await verifyBearer(meta, raw, now()) : null;
      if (caller === null) {
        sendEnvelope(req, res, "unauthorized", { audience: "agent_credential" });
        return;
      }
      stamp(req, caller);
      if (isInstance) {
        await serveInstance(req, res, caller);
        return;
      }
      opts.inner(req, res);
      return;
    }

    const bearer = bearerFrom(req.headers);
    const internalBearer = bearer !== null && tokensMatch(bearer, internalToken);

    // 8. Provider none: the internal bearer (handed only to same-origin pages by discovery) is
    //    the local owner. Without it, inner answers on its own terms (401, open /v1/health).
    if (!sessionMode) {
      if (isV1 && internalBearer) {
        if (opts.localOwner === undefined) throw new Error("OSS front: provider none requires localOwner");
        const caller: OssCaller = { kind: "member", via: "local", member: await opts.localOwner() };
        stamp(req, caller);
        if (isInstance) {
          await serveInstance(req, res, caller);
          return;
        }
      }
      opts.inner(req, res);
      return;
    }

    // 9. Session providers: /v1 and discovery need a session; /v1 also needs the internal bearer.
    if (isV1 || isDiscovery) {
      if (method === "GET" && pathname === "/v1/health") {
        opts.inner(req, res);
        return;
      }
      const authenticated = await provider.authenticate(req);
      if (authenticated === null) {
        if (wantsHtml(req)) {
          const location = await provider.signInRedirect(req);
          if (location !== null) {
            sendRedirect(req, res, location);
            return;
          }
        }
        sendEnvelope(req, res, "unauthorized");
        return;
      }
      if (isV1 && !internalBearer) {
        sendEnvelope(req, res, "unauthorized");
        return;
      }
      if (isInstance && !safeMethod && !originAllowedForPost(req.headers.origin, publicOrigin)) {
        sendEnvelope(req, res, "forbidden");
        return;
      }
      const caller: OssCaller = {
        kind: "member",
        via: "session",
        member: authenticated.member,
        sessionId: authenticated.session.id,
      };
      // Discovery keeps whatever bearer the client sent: host.ts refuses a foreign one.
      stamp(req, caller, isV1);
      if (isInstance) {
        await serveInstance(req, res, caller);
        return;
      }
      opts.inner(req, res);
      return;
    }

    // 10. Everything else (SPA files, /doc-frame/*): a signed-out HTML navigation goes to sign-in.
    if (wantsHtml(req) && !pathname.startsWith("/assets/") && !pathname.startsWith("/doc-frame/")) {
      const authenticated = await provider.authenticate(req);
      if (authenticated === null) {
        const location = await provider.signInRedirect(req);
        if (location !== null) {
          sendRedirect(req, res, location);
          return;
        }
      }
    }
    opts.inner(req, res);
  }

  const listener: http.RequestListener = (req, res) => {
    handle(req, res).catch((err: unknown) => {
      console.error("[oss-front] request failed:", err instanceof Error ? err.message : String(err));
      try {
        if (!res.headersSent) sendEnvelope(req, res, "server_error");
        else res.destroy();
      } catch {
        res.destroy();
      }
    });
  };

  function upgrade(req: http.IncomingMessage, socket: Duplex, next: () => void): void {
    // Covers the async session load below (host.ts attaches one too; two are harmless).
    socket.on("error", () => socket.destroy());
    try {
      stripTrustedHeaders(req.headers);
      if (!hostAllowed(req.headers.host, opts.publicOrigin())) {
        rejectUpgrade(socket, 421, "Misdirected Request");
        return;
      }
      // Live events are a browser surface; a token caller never upgrades.
      if (upgradeCarriesDmCredential(req.headers)) {
        rejectUpgrade(socket, 401, "Unauthorized");
        return;
      }
      if (!sessionMode) {
        next();
        return;
      }
      provider.authenticate(req).then(
        (authenticated) => {
          if (socket.destroyed) return;
          if (authenticated === null) {
            rejectUpgrade(socket, 401, "Unauthorized");
            return;
          }
          // Who opened this socket, so revoking the session (or disabling the member) closes it.
          opts.sessionSockets?.tag(req, { sessionId: authenticated.session.id, memberId: authenticated.member.id });
          next();
        },
        () => rejectUpgrade(socket, 401, "Unauthorized"),
      ).catch(() => socket.destroy());
    } catch {
      socket.destroy();
    }
  }

  return { listener, upgrade };
}
