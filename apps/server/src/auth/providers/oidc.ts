// Phase 6: the OpenID Connect upstream identity provider (p6-oidc).
//
// Discovery (lazy, cached), the authorization-code flow with PKCE S256 + state + nonce, confidential
// or public clients, id_token verification with jose (issuer + audience + azp + nonce pinned,
// asymmetric algorithms only), a userinfo fallback for the email, optional RP-initiated logout, and
// the /mcp authorization-server description when the IdP offers dynamic client registration.
//
// No secret (client secret, code, verifier, state, nonce, id_token, access token) ever appears in a
// log line or an error message.

import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import { constantTimeEqual } from "../pkce.js";
import {
  ASYMMETRIC_JWS_ALGORITHMS,
  JWT_CLOCK_TOLERANCE_SECONDS,
  UpstreamAuthError,
} from "./external-types.js";
import { entraEmailVerified, isEntraIssuer } from "./microsoft-entra.js";
import type {
  ExternalIdentity,
  McpAuthorizationServer,
  OidcProviderConfig,
  UpstreamAuthorizationRequest,
  UpstreamCompleteRequest,
  UpstreamIdentityProvider,
} from "./external-types.js";

export interface OidcUpstreamDeps {
  /** Default globalThis.fetch. jose's JWKS fetch always uses the global fetch. */
  fetch?: typeof fetch;
  /** Drives the discovery cache TTLs only; id_token checks always use the real clock (the IdP's). */
  now?: () => number;
}

const DISCOVERY_SUFFIX = "/.well-known/openid-configuration";
const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_TTL_MS = 30_000;
const HTTP_TIMEOUT_MS = 10_000;
const DISCOVERY_MAX_BYTES = 256 * 1024;
const RESPONSE_MAX_BYTES = 64 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const OPTIONAL_ENDPOINTS = ["userinfo_endpoint", "end_session_endpoint", "registration_endpoint"] as const;
type OptionalEndpoint = (typeof OPTIONAL_ENDPOINTS)[number];
const TOKEN_ERROR_RE = /^[a-z_]{1,64}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

/** Exported for tests and the keycloak unit: the discovery URL for an issuer. */
export function discoveryUrlFor(issuer: string): string {
  return issuer.replace(/\/+$/, "") + DISCOVERY_SUFFIX;
}

interface Discovery {
  /** The document as served (metadata() hands out clones of it). */
  raw: Record<string, unknown>;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  endSessionEndpoint: string | null;
  registrationEndpoint: string | null;
  tokenAuthMethods: string[];
  algorithms: string[];
  jwks: JWTVerifyGetKey;
  fetchedAt: number;
}

class BodyTooLarge extends Error {}

/** Google and Microsoft take `select_account` without listing it in discovery; Google has no `login`. */
const ACCOUNT_CHOOSER_HOSTS: ReadonlySet<string> = new Set(["accounts.google.com"]);

/** The `prompt` that lets someone use another account. `login` is the one Okta and Keycloak document;
 *  Keycloak then asks for the same person's password, next to a button that starts over with an empty form. */
function switchAccountPrompt(d: Discovery): "select_account" | "login" {
  const listed = d.raw.prompt_values_supported;
  if (Array.isArray(listed)) return listed.includes("select_account") ? "select_account" : "login";
  return isEntraIssuer(d.issuer) || ACCOUNT_CHOOSER_HOSTS.has(new URL(d.issuer).hostname) ? "select_account" : "login";
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/** A short, non-secret description of a fetch failure: an errno, "timeout", or a generic label. */
function networkReason(err: unknown): string {
  const e = err as { name?: unknown; cause?: unknown } | null;
  if (e && (e.name === "TimeoutError" || e.name === "AbortError")) return "timeout";
  const cause = (e?.cause ?? null) as { code?: unknown; name?: unknown; message?: unknown; errors?: unknown } | null;
  if (cause && (cause.name === "TimeoutError" || cause.name === "AbortError")) return "timeout";
  let code: unknown = cause?.code;
  if (typeof code !== "string" && Array.isArray(cause?.errors)) {
    code = (cause.errors[0] as { code?: unknown } | undefined)?.code;
  }
  if (typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code)) return code;
  if (typeof cause?.message === "string" && /redirect/i.test(cause.message)) return "redirect refused";
  return "network error";
}

/** Strips control characters and bounds length, for echoing a non-secret value into a log line. */
function printable(value: string, max = 200): string {
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

async function readBounded(res: Response, limit: number): Promise<string> {
  const declared = res.headers.get("content-length");
  if (declared !== null && Number(declared) > limit) {
    await res.body?.cancel().catch(() => undefined);
    throw new BodyTooLarge();
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isJsonContentType(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").toLowerCase().includes("json");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** application/x-www-form-urlencoded encoding of one value (RFC 6749 §2.3.1). */
function formEncode(value: string): string {
  return new URLSearchParams([["", value]]).toString().slice(1);
}

function nonEmptyString(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function displayNameFrom(claims: Record<string, unknown>): string | null {
  const name = nonEmptyString(claims.name);
  if (name) return name.trim();
  const parts = [nonEmptyString(claims.given_name), nonEmptyString(claims.family_name)]
    .filter((p): p is string => p !== null)
    .map((p) => p.trim());
  if (parts.length > 0) return parts.join(" ");
  const preferred = nonEmptyString(claims.preferred_username);
  return preferred ? preferred.trim() : null;
}

/** null: the claims do not say. */
function emailVerifiedFrom(claims: Record<string, unknown>): boolean | null {
  const v = claims.email_verified;
  return v === undefined || v === null ? null : v === true || v === "true";
}

/**
 * Okta's client registration endpoint, on its own and on custom domains. It answers only to an Okta
 * administrator's API token, so an MCP client can't register itself there.
 */
function needsAdminToRegister(endpoint: string): boolean {
  return new URL(endpoint).pathname === "/oauth2/v1/clients";
}

export function createOidcUpstream(cfg: OidcProviderConfig, deps: OidcUpstreamDeps = {}): UpstreamIdentityProvider {
  const doFetch: typeof fetch = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = deps.now ?? Date.now;
  const subjectNamespace = `oidc:${cfg.issuer}`;
  const discoveryUrl = discoveryUrlFor(cfg.issuer);

  let log: (line: string) => void = () => undefined;
  let current: Discovery | null = null;
  let failure: { err: UpstreamAuthError; at: number } | null = null;
  let inflight: Promise<Discovery> | null = null;
  /** Bumped by close(): an attempt started before close() never repopulates the caches. */
  let generation = 0;
  const loggedOptional = new Set<string>();
  const entra = isEntraIssuer(cfg.issuer);
  let edovLogged = false;

  function issuerAllowsLoopbackHttp(): boolean {
    try {
      const u = new URL(cfg.issuer);
      return u.protocol === "http:" && isLoopbackHost(u.hostname);
    } catch {
      return false;
    }
  }

  /** null when `value` is not an absolute URL this issuer may use (https, or http on loopback for a loopback http issuer). */
  function acceptableEndpoint(value: unknown): string | null {
    if (typeof value !== "string" || value === "") return null;
    let u: URL;
    try {
      u = new URL(value);
    } catch {
      return null;
    }
    if (u.username !== "" || u.password !== "") return null;
    if (u.protocol === "https:") return value;
    if (u.protocol === "http:" && issuerAllowsLoopbackHttp() && isLoopbackHost(u.hostname)) return value;
    return null;
  }

  function invalid(field: string, detail: string): UpstreamAuthError {
    return new UpstreamAuthError("discovery_invalid", `discovery at ${discoveryUrl}: ${field} ${detail}`);
  }

  async function fetchDiscovery(): Promise<Discovery> {
    try {
      const u = new URL(cfg.issuer);
      if (u.protocol !== "https:" && !issuerAllowsLoopbackHttp()) {
        throw new UpstreamAuthError("config_invalid", "the issuer must be https (or http on a loopback host)");
      }
    } catch (err) {
      if (err instanceof UpstreamAuthError) throw err;
      throw new UpstreamAuthError("config_invalid", "the issuer is not an absolute URL");
    }

    let text: string;
    let res: Response;
    try {
      res = await doFetch(discoveryUrl, {
        method: "GET",
        redirect: "error",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw invalid("response", `answered ${res.status}`);
      }
      if (!isJsonContentType(res)) {
        await res.body?.cancel().catch(() => undefined);
        throw invalid("response", "is not JSON");
      }
      text = await readBounded(res, DISCOVERY_MAX_BYTES);
    } catch (err) {
      if (err instanceof UpstreamAuthError) throw err;
      if (err instanceof BodyTooLarge) throw invalid("response", `exceeds ${DISCOVERY_MAX_BYTES} bytes`);
      throw new UpstreamAuthError("unreachable", `discovery at ${discoveryUrl}: ${networkReason(err)}`);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid("response", "is not valid JSON");
    }
    if (!isPlainObject(raw)) throw invalid("response", "is not a JSON object");

    if (typeof raw.issuer !== "string" || raw.issuer !== cfg.issuer) {
      const got = typeof raw.issuer === "string" ? `"${printable(raw.issuer)}"` : "missing";
      throw invalid("issuer", `${got} does not equal the configured issuer "${printable(cfg.issuer)}"`);
    }
    const authorizationEndpoint = acceptableEndpoint(raw.authorization_endpoint);
    if (!authorizationEndpoint) throw invalid("authorization_endpoint", "is missing or not an allowed absolute URL");
    const tokenEndpoint = acceptableEndpoint(raw.token_endpoint);
    if (!tokenEndpoint) throw invalid("token_endpoint", "is missing or not an allowed absolute URL");
    const jwksUri = acceptableEndpoint(raw.jwks_uri);
    if (!jwksUri) throw invalid("jwks_uri", "is missing or not an allowed absolute URL");

    const optional: Record<OptionalEndpoint, string | null> = {
      userinfo_endpoint: null,
      end_session_endpoint: null,
      registration_endpoint: null,
    };
    for (const field of OPTIONAL_ENDPOINTS) {
      const value = raw[field];
      if (value === undefined || value === null || value === "") continue;
      const ok = acceptableEndpoint(value);
      if (ok) {
        optional[field] = ok;
      } else if (!loggedOptional.has(field)) {
        loggedOptional.add(field);
        log(`oidc: discovery at ${discoveryUrl} has an invalid ${field}; ignoring it.`);
      }
    }

    if (raw.response_types_supported !== undefined) {
      const types = raw.response_types_supported;
      if (!Array.isArray(types) || !types.includes("code")) {
        throw invalid("response_types_supported", 'does not include "code"');
      }
    }

    let algorithms = [...ASYMMETRIC_JWS_ALGORITHMS];
    if (raw.id_token_signing_alg_values_supported !== undefined) {
      const advertised = raw.id_token_signing_alg_values_supported;
      if (!Array.isArray(advertised)) throw invalid("id_token_signing_alg_values_supported", "is not an array");
      algorithms = ASYMMETRIC_JWS_ALGORITHMS.filter((alg) => advertised.includes(alg));
      if (algorithms.length === 0) {
        throw invalid("id_token_signing_alg_values_supported", "offers no asymmetric algorithm");
      }
    }

    const methodsRaw = raw.token_endpoint_auth_methods_supported;
    const tokenAuthMethods = Array.isArray(methodsRaw)
      ? methodsRaw.filter((m): m is string => typeof m === "string")
      : ["client_secret_basic"];

    const jwks = createRemoteJWKSet(new URL(jwksUri), {
      timeoutDuration: 5000,
      cooldownDuration: 30_000,
      cacheMaxAge: 600_000,
    });

    return {
      raw,
      issuer: raw.issuer,
      authorizationEndpoint,
      tokenEndpoint,
      jwksUri,
      userinfoEndpoint: optional.userinfo_endpoint,
      endSessionEndpoint: optional.end_session_endpoint,
      registrationEndpoint: optional.registration_endpoint,
      tokenAuthMethods,
      algorithms,
      jwks,
      fetchedAt: now(),
    };
  }

  async function ensureDiscovery(): Promise<Discovery> {
    const t = now();
    if (current && t - current.fetchedAt < DISCOVERY_TTL_MS) return current;
    if (failure && t - failure.at < FAILURE_TTL_MS) {
      if (current) return current;
      throw failure.err;
    }
    if (!inflight) {
      const gen = generation;
      const attempt = (async (): Promise<Discovery> => {
        try {
          const d = await fetchDiscovery();
          if (gen === generation) {
            current = d;
            failure = null;
          }
          return d;
        } catch (e) {
          const err =
            e instanceof UpstreamAuthError
              ? e
              : new UpstreamAuthError("discovery_invalid", `discovery at ${discoveryUrl}: unexpected failure`);
          if (gen !== generation) throw err;
          failure = { err, at: now() };
          if (current) {
            log(`oidc: refreshing discovery at ${discoveryUrl} failed (${err.message}); keeping the previous document.`);
            return current;
          }
          throw err;
        }
      })();
      // Cleared only after assignment: a synchronous failure inside the attempt must not leave a
      // settled promise pinned as "in flight".
      inflight = attempt;
      const clear = (): void => {
        if (inflight === attempt) inflight = null;
      };
      attempt.then(clear, clear);
    }
    return inflight;
  }

  async function postToken(d: Discovery, input: UpstreamCompleteRequest): Promise<Record<string, unknown>> {
    const body = new URLSearchParams();
    body.set("grant_type", "authorization_code");
    body.set("code", input.code);
    body.set("redirect_uri", input.redirectUri);
    body.set("code_verifier", input.codeVerifier);
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    };
    if (cfg.clientSecret === null) {
      body.set("client_id", cfg.clientId);
    } else if (d.tokenAuthMethods.includes("client_secret_basic")) {
      const pair = `${formEncode(cfg.clientId)}:${formEncode(cfg.clientSecret)}`;
      headers.Authorization = `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
    } else if (d.tokenAuthMethods.includes("client_secret_post")) {
      body.set("client_id", cfg.clientId);
      body.set("client_secret", cfg.clientSecret);
    } else {
      throw new UpstreamAuthError(
        "config_invalid",
        "the IdP offers neither client_secret_basic nor client_secret_post",
      );
    }

    let res: Response;
    let text: string;
    try {
      res = await doFetch(d.tokenEndpoint, {
        method: "POST",
        redirect: "error",
        headers,
        body: body.toString(),
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      text = await readBounded(res, RESPONSE_MAX_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        throw new UpstreamAuthError("token_exchange_failed", `token endpoint response exceeds ${RESPONSE_MAX_BYTES} bytes`);
      }
      throw new UpstreamAuthError("unreachable", `token endpoint: ${networkReason(err)}`);
    }

    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (res.status !== 200) {
      const errField = isPlainObject(json) ? json.error : undefined;
      const suffix = typeof errField === "string" && TOKEN_ERROR_RE.test(errField) ? ` ${errField}` : "";
      throw new UpstreamAuthError("token_exchange_failed", `token endpoint answered ${res.status}${suffix}`);
    }
    if (!isPlainObject(json)) {
      throw new UpstreamAuthError("token_exchange_failed", "token endpoint answered 200 without a JSON object");
    }
    return json;
  }

  async function verifyIdToken(d: Discovery, idToken: string, nonce: string): Promise<JWTPayload> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(idToken, d.jwks, {
        issuer: cfg.issuer,
        audience: cfg.clientId,
        algorithms: d.algorithms,
        clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
        requiredClaims: ["sub", "iat", "exp"],
        maxTokenAge: "1h",
      }));
    } catch (err) {
      if (err instanceof joseErrors.JOSEError) {
        const claim = (err as { claim?: unknown }).claim;
        const detail = typeof claim === "string" && /^[a-z_]{1,32}$/.test(claim) ? ` (claim ${claim})` : "";
        throw new UpstreamAuthError("id_token_invalid", `${err.code}${detail}`);
      }
      throw new UpstreamAuthError("unreachable", `jwks at ${d.jwksUri}: ${networkReason(err)}`);
    }
    if (typeof payload.nonce !== "string" || !constantTimeEqual(payload.nonce, nonce)) {
      throw new UpstreamAuthError("id_token_invalid", "nonce mismatch");
    }
    const azp = (payload as { azp?: unknown }).azp;
    if (Array.isArray(payload.aud) && payload.aud.length > 1 && azp !== cfg.clientId) {
      throw new UpstreamAuthError("id_token_invalid", "multiple audiences without a matching azp");
    }
    if (azp !== undefined && azp !== cfg.clientId) {
      throw new UpstreamAuthError("id_token_invalid", "azp does not equal the client id");
    }
    const sub = payload.sub;
    if (typeof sub !== "string" || sub.length < 1 || sub.length > 255 || CONTROL_RE.test(sub)) {
      throw new UpstreamAuthError("id_token_invalid", "sub is not a usable subject");
    }
    return payload;
  }

  async function fetchUserinfo(endpoint: string, accessToken: string): Promise<Record<string, unknown>> {
    let res: Response;
    let text: string;
    try {
      res = await doFetch(endpoint, {
        method: "GET",
        redirect: "error",
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const ct = (res.headers.get("content-type") ?? "").toLowerCase();
      if (ct.includes("jwt")) {
        await res.body?.cancel().catch(() => undefined);
        throw new UpstreamAuthError("userinfo_failed", "signed userinfo is not supported");
      }
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw new UpstreamAuthError("userinfo_failed", `userinfo endpoint answered ${res.status}`);
      }
      if (!ct.includes("json")) {
        await res.body?.cancel().catch(() => undefined);
        throw new UpstreamAuthError("userinfo_failed", "userinfo endpoint answered without JSON");
      }
      text = await readBounded(res, RESPONSE_MAX_BYTES);
    } catch (err) {
      if (err instanceof UpstreamAuthError) throw err;
      if (err instanceof BodyTooLarge) {
        throw new UpstreamAuthError("userinfo_failed", `userinfo response exceeds ${RESPONSE_MAX_BYTES} bytes`);
      }
      throw new UpstreamAuthError("unreachable", `userinfo endpoint: ${networkReason(err)}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new UpstreamAuthError("userinfo_failed", "userinfo response is not valid JSON");
    }
    if (!isPlainObject(json)) throw new UpstreamAuthError("userinfo_failed", "userinfo response is not a JSON object");
    return json;
  }

  return {
    kind: "oidc",
    label: cfg.name,
    subjectNamespace,

    async start(logLine: (line: string) => void): Promise<void> {
      log = logLine;
      try {
        await ensureDiscovery();
        logLine(`oidc: signing in with ${cfg.name} (issuer ${cfg.issuer}).`);
      } catch (err) {
        const reason = err instanceof Error ? err.message : "unknown error";
        logLine(`oidc: discovery at ${discoveryUrl} failed (${reason}); sign-in retries on first use.`);
      }
    },

    async authorizationUrl(input: UpstreamAuthorizationRequest): Promise<string> {
      const d = await ensureDiscovery();
      const u = new URL(d.authorizationEndpoint);
      u.searchParams.set("response_type", "code");
      u.searchParams.set("client_id", cfg.clientId);
      u.searchParams.set("redirect_uri", input.redirectUri);
      u.searchParams.set("scope", cfg.scopes.join(" "));
      u.searchParams.set("state", input.state);
      u.searchParams.set("nonce", input.nonce);
      u.searchParams.set("code_challenge", input.codeChallenge);
      u.searchParams.set("code_challenge_method", "S256");
      if (input.loginHint) u.searchParams.set("login_hint", input.loginHint);
      if (input.switchAccount) u.searchParams.set("prompt", switchAccountPrompt(d));
      return u.toString();
    },

    async completeSignIn(input: UpstreamCompleteRequest): Promise<ExternalIdentity> {
      const d = await ensureDiscovery();
      const tokens = await postToken(d, input);
      const idToken = tokens.id_token;
      if (typeof idToken !== "string" || idToken === "") {
        throw new UpstreamAuthError("token_exchange_failed", "token endpoint answered without an id_token");
      }
      const payload = await verifyIdToken(d, idToken, input.nonce);
      const sub = payload.sub as string;
      const claims = payload as Record<string, unknown>;

      let email = nonEmptyString(claims.email);
      let verified = emailVerifiedFrom(claims) ?? (entra ? entraEmailVerified(claims) : null);
      let displayName = displayNameFrom(claims);

      const accessToken = tokens.access_token;
      const canAsk = d.userinfoEndpoint !== null && typeof accessToken === "string" && accessToken !== "";
      const userinfo = async (): Promise<Record<string, unknown>> => {
        const info = await fetchUserinfo(d.userinfoEndpoint as string, accessToken as string);
        if (typeof info.sub !== "string" || !constantTimeEqual(info.sub, sub)) {
          throw new UpstreamAuthError("userinfo_failed", "userinfo sub does not match the id_token sub");
        }
        return info;
      };
      if (email === null && canAsk) {
        const info = await userinfo();
        email = nonEmptyString(info.email);
        verified = emailVerifiedFrom(info);
        displayName = displayName ?? displayNameFrom(info);
      } else if (email !== null && verified === null && canAsk && !entra) {
        // Okta keeps email_verified out of the ID token of a code flow. Entra's userinfo never has it.
        try {
          const info = await userinfo();
          // Only about this very address.
          if (info.email === email) verified = emailVerifiedFrom(info);
        } catch (err) {
          if (!(err instanceof UpstreamAuthError)) throw err;
          log(`oidc: could not ask ${cfg.name} whether an email address is verified (${err.message}); treating it as not verified.`);
        }
      }
      if (entra && email !== null && verified === null && !edovLogged) {
        edovLogged = true;
        log("oidc: Microsoft Entra ID did not say whether an email address is verified; add the optional claim xms_edov to the ID token (docs/configuration.md, \"Microsoft Entra ID\").");
      }
      const emailVerified = email !== null && verified === true;

      return { subject: sub, email, emailVerified, displayName };
    },

    async signOutUrl(input: { sessionRef: string | null; postLogoutRedirectUri: string }): Promise<string | null> {
      if (!cfg.endSessionOnLogout) return null;
      try {
        const d = await ensureDiscovery();
        if (!d.endSessionEndpoint) return null;
        const u = new URL(d.endSessionEndpoint);
        u.searchParams.set("client_id", cfg.clientId);
        u.searchParams.set("post_logout_redirect_uri", input.postLogoutRedirectUri);
        return u.toString();
      } catch {
        return null;
      }
    },

    async mcpAuthorizationServer(input: { resourceUri: string }): Promise<McpAuthorizationServer | null> {
      if (cfg.mcpOAuth === false) return null;
      let d: Discovery;
      try {
        d = await ensureDiscovery();
      } catch {
        return null;
      }
      if (!d.registrationEndpoint) return null;
      // An audience set by hand means the operator registers the clients there too.
      if (cfg.mcpAudience === null && needsAdminToRegister(d.registrationEndpoint)) return null;
      const raw = d.raw;
      return {
        issuer: d.issuer,
        jwksUri: d.jwksUri,
        audience: cfg.mcpAudience ?? input.resourceUri,
        subjectNamespace,
        metadata: async () => structuredClone(raw),
      };
    },

    async close(): Promise<void> {
      generation += 1;
      current = null;
      failure = null;
      inflight = null;
      loggedOptional.clear();
    },
  };
}
