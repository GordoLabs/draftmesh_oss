// Phase 6 (p6-interfaces §8, §10): the /mcp OAuth posture — RFC 9728 discovery metadata, the
// WWW-Authenticate challenge, and access-token verification for EXISTING members.
//
// Enabled only when the upstream describes an authorization server (WorkOS AuthKit, or an OIDC IdP
// with dynamic client registration). Otherwise /mcp advertises nothing and stays bearer-only.
// Under providers builtin and none, mcp-authorize.ts takes this module's place.
// No auto-provisioning ever: a valid token for a non-member is 403, never a new row.
import type * as http from "node:http";

import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";

import type { MetaStore } from "@draftmesh/platform/meta/meta-store";
import {
  ASYMMETRIC_JWS_ALGORITHMS,
  JWT_CLOCK_TOLERANCE_SECONDS,
  externalSubjectKey,
} from "@draftmesh/server/auth/providers/external-types";
import type { McpAuthorizationServer, UpstreamIdentityProvider } from "@draftmesh/server/auth/providers/external-types";

import { MCP_RESOURCE_PATH } from "./types.js";
import type { McpOAuthVerdict, OssMcpOAuth } from "./types.js";

export const PRM_PATHS = ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"] as const;
export const AS_METADATA_PATHS = ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"] as const;
export const NULL_RECHECK_MS = 30_000;

/** Refusal log lines are rate-limited to one per code per this window. */
const REFUSAL_LOG_WINDOW_MS = 60_000;
const MAX_JWT_LENGTH = 8192;
const MAX_SUBJECT_LENGTH = 255;
const MAX_CLIENT_ID_LENGTH = 255;
// C0, DEL and C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_GLOBAL = /[\u0000-\u001f\u007f-\u009f]/g;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

export interface OssMcpOAuthOptions {
  meta: MetaStore;
  upstream: Pick<UpstreamIdentityProvider, "mcpAuthorizationServer">;
  publicOrigin(): string;
  log(line: string): void;
  now?(): number;
  /** Test seam: key getter per AS. Default: createRemoteJWKSet(new URL(as.jwksUri), {timeoutDuration: 5000, cooldownDuration: 30_000, cacheMaxAge: 600_000}), one per jwksUri. */
  jwks?: (as: McpAuthorizationServer) => JWTVerifyGetKey;
}

/** Three base64url segments (the last may be empty only for tests of alg "none"); dm_ tokens never match. */
export function isJwtShaped(raw: string): boolean {
  return typeof raw === "string" && raw.length <= MAX_JWT_LENGTH && JWT_SHAPE.test(raw);
}

function trimOrigin(origin: string): string {
  return origin.replace(/\/+$/, "");
}

/** The RFC 9728 protected-resource metadata. `scopes_supported` is deliberately ABSENT: DraftMesh
 *  defines no scopes, and IdPs reject unknown scopes a client would copy from it. */
export function protectedResourceMetadata(origin: string, issuer: string): Record<string, unknown> {
  return {
    resource: `${trimOrigin(origin)}${MCP_RESOURCE_PATH}`,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    resource_name: "DraftMesh",
  };
}

/** The /mcp WWW-Authenticate value. `resource_metadata` (and `error`) appear ONLY when the PRM is
 *  really served — advertising a URL that 404s is worse than a bare challenge. */
export function challengeFor(origin: string, enabled: boolean, error?: "invalid_token"): string {
  const bare = 'Bearer realm="draftmesh"';
  if (!enabled) return bare;
  const parts = [bare];
  if (error === "invalid_token") parts.push('error="invalid_token"');
  parts.push(`resource_metadata="${trimOrigin(origin)}${PRM_PATHS[1]}"`);
  return parts.join(", ");
}

function errorCode(err: unknown): string {
  if (err !== null && typeof err === "object") {
    const e = err as { code?: unknown; name?: unknown };
    if (typeof e.code === "string" && e.code !== "") return e.code;
    if (typeof e.name === "string" && e.name !== "") return e.name;
  }
  return "error";
}

function validSubject(sub: unknown): sub is string {
  return typeof sub === "string" && sub.length >= 1 && sub.length <= MAX_SUBJECT_LENGTH && !CONTROL_CHARS.test(sub);
}

/** `azp`, else `client_id`, else null. Control characters stripped, <= 255 chars; empty → null.
 *  Attribution/display only — never an authority input. */
function clientIdOf(payload: JWTPayload): string | null {
  const raw = typeof payload.azp === "string"
    ? payload.azp
    : typeof payload.client_id === "string" ? payload.client_id : null;
  if (raw === null) return null;
  const cleaned = raw.replace(CONTROL_CHARS_GLOBAL, "").slice(0, MAX_CLIENT_ID_LENGTH);
  return cleaned === "" ? null : cleaned;
}

function writeJson(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  body: unknown,
  cacheControl: string,
): void {
  if (typeof req.resume === "function") req.resume();
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": cacheControl });
  if (req.method === "HEAD") res.end();
  else res.end(JSON.stringify(body));
}

const INVALID: McpOAuthVerdict = { ok: false, status: 401, reason: "invalid_token" };

export function createOssMcpOAuth(opts: OssMcpOAuthOptions): OssMcpOAuth {
  const now = opts.now ?? Date.now;
  const resourceUri = (): string => `${trimOrigin(opts.publicOrigin())}${MCP_RESOURCE_PATH}`;

  // Authorization-server cache: non-null for the process lifetime; null for NULL_RECHECK_MS (so a
  // late discovery success enables OAuth without a restart). Lookups are single-flight.
  let cached: McpAuthorizationServer | null = null;
  let nullUntil = -Infinity;
  let inflight: Promise<McpAuthorizationServer | null> | null = null;

  async function lookup(): Promise<McpAuthorizationServer | null> {
    let as: McpAuthorizationServer | null = null;
    try {
      as = (await opts.upstream.mcpAuthorizationServer({ resourceUri: resourceUri() })) ?? null;
    } catch (err) {
      // Asked at most once per recheck window, so this logs at most once per window.
      opts.log(`mcp-oauth: authorization server lookup failed (${errorCode(err)})`);
      as = null;
    }
    if (as !== null) cached = as;
    else nullUntil = now() + NULL_RECHECK_MS;
    return as;
  }

  function authorizationServer(): Promise<McpAuthorizationServer | null> {
    if (cached !== null) return Promise.resolve(cached);
    if (now() < nullUntil) return Promise.resolve(null);
    if (inflight === null) {
      inflight = lookup().finally(() => { inflight = null; });
    }
    return inflight;
  }

  const remoteSets = new Map<string, JWTVerifyGetKey>();
  function keyFor(as: McpAuthorizationServer): JWTVerifyGetKey {
    if (opts.jwks) return opts.jwks(as);
    let set = remoteSets.get(as.jwksUri);
    if (!set) {
      // Keys come ONLY from as.jwksUri; jku / x5u / jwk token headers are never consulted.
      set = createRemoteJWKSet(new URL(as.jwksUri), {
        timeoutDuration: 5000,
        cooldownDuration: 30_000,
        cacheMaxAge: 600_000,
      });
      remoteSets.set(as.jwksUri, set);
    }
    return set;
  }

  const lastRefusalLog = new Map<string, number>();
  function logRefusal(code: string): void {
    const t = now();
    const last = lastRefusalLog.get(code);
    if (last !== undefined && t - last < REFUSAL_LOG_WINDOW_MS) return;
    lastRefusalLog.set(code, t);
    // Never the token: only the error code.
    opts.log(`mcp-oauth: refused a token (${code})`);
  }

  return {
    authorizationServer,

    async serveWellKnown(req, res, pathname) {
      const as = await authorizationServer();
      if (as === null) return false;
      if ((PRM_PATHS as readonly string[]).includes(pathname)) {
        writeJson(req, res, 200, protectedResourceMetadata(opts.publicOrigin(), as.issuer), "no-store");
        return true;
      }
      if ((AS_METADATA_PATHS as readonly string[]).includes(pathname)) {
        let doc: Record<string, unknown>;
        try {
          doc = await as.metadata();
        } catch (err) {
          opts.log(`mcp-oauth: authorization server metadata unavailable (${errorCode(err)})`);
          writeJson(req, res, 503, { code: "upstream_unavailable" }, "no-store");
          return true;
        }
        writeJson(req, res, 200, doc, "max-age=300");
        return true;
      }
      return false;
    },

    async challenge(error) {
      const as = await authorizationServer();
      return challengeFor(opts.publicOrigin(), as !== null, error);
    },

    async verify(raw) {
      if (!isJwtShaped(raw)) return INVALID;
      const as = await authorizationServer();
      if (as === null) return INVALID;

      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(raw, keyFor(as), {
          issuer: as.issuer,
          audience: as.audience,
          algorithms: [...ASYMMETRIC_JWS_ALGORITHMS],
          clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
          requiredClaims: ["sub", "exp"],
          currentDate: new Date(now()),
        }));
      } catch (err) {
        logRefusal(errorCode(err));
        return INVALID;
      }

      const sub = payload.sub;
      if (!validSubject(sub)) {
        logRefusal("invalid_sub");
        return INVALID;
      }
      const exp = payload.exp;
      if (typeof exp !== "number" || !Number.isFinite(exp)) {
        logRefusal("invalid_exp");
        return INVALID;
      }

      // Resolution is by the stored namespaced subject ONLY: never an email claim, never a new row.
      const member = await opts.meta.members.getByExternalSubject(externalSubjectKey(as.subjectNamespace, sub));
      if (member === null) return { ok: false, status: 403, reason: "not_a_member" };
      if (member.disabledAt !== null) return { ok: false, status: 403, reason: "member_disabled" };

      return {
        ok: true,
        caller: {
          kind: "member",
          via: "oauth",
          member,
          grant: { issuer: as.issuer, clientId: clientIdOf(payload), expiresAt: exp * 1000 },
        },
      };
    },
  };
}
