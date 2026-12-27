// Phase 6 config (p6-interfaces §2, §15): the `auth.oidc` / `auth.workos` blocks of draftmesh.config.yml
// and their DRAFTMESH_OIDC_* / DRAFTMESH_WORKOS_* overrides → OidcProviderConfig / WorkosProviderConfig.
//
// Security: no error thrown here ever contains a clientSecret or apiKey value (their messages name the key
// only); an http issuer is accepted only for a loopback host; and mcpAudience may never equal clientId, so a
// sign-in ID token can never double as an MCP access token.
//
// The small helpers are local copies of config.ts's (config.ts imports this module, so importing back would
// make a cycle).

import type { AuthProviderKind } from "@draftmesh/server/auth/provider";
import type { DirectoryJoinRole, OidcProviderConfig, WorkosProviderConfig } from "@draftmesh/server/auth/providers/external-types";
import { isEntraIssuer, isEntraTenantIssuer } from "@draftmesh/server/auth/providers/microsoft-entra";
import { ConfigError } from "./types.js";

export const OIDC_KEYS = [
  "issuer", "clientId", "clientSecret", "scopes", "name", "requireVerifiedEmail",
  "endSessionOnLogout", "mcpOAuth", "mcpAudience",
] as const;
export const WORKOS_KEYS = ["clientId", "apiKey", "authkitDomain", "endSessionOnLogout", "name", "organizationId", "joinRole"] as const;
export const OIDC_ENV = {
  issuer: "DRAFTMESH_OIDC_ISSUER",
  clientId: "DRAFTMESH_OIDC_CLIENT_ID",
  clientSecret: "DRAFTMESH_OIDC_CLIENT_SECRET",
  scopes: "DRAFTMESH_OIDC_SCOPES",
  name: "DRAFTMESH_OIDC_NAME",
  requireVerifiedEmail: "DRAFTMESH_OIDC_REQUIRE_VERIFIED_EMAIL",
  endSessionOnLogout: "DRAFTMESH_OIDC_END_SESSION_ON_LOGOUT",
  mcpOAuth: "DRAFTMESH_OIDC_MCP_OAUTH",
  mcpAudience: "DRAFTMESH_OIDC_MCP_AUDIENCE",
} as const;
export const WORKOS_ENV = {
  clientId: "DRAFTMESH_WORKOS_CLIENT_ID",
  apiKey: "DRAFTMESH_WORKOS_API_KEY",
  authkitDomain: "DRAFTMESH_WORKOS_AUTHKIT_DOMAIN",
  endSessionOnLogout: "DRAFTMESH_WORKOS_END_SESSION_ON_LOGOUT",
  name: "DRAFTMESH_WORKOS_NAME",
  organizationId: "DRAFTMESH_WORKOS_ORGANIZATION_ID",
  joinRole: "DRAFTMESH_WORKOS_JOIN_ROLE",
} as const;

const DEFAULT_SCOPES = ["openid", "email", "profile"];
const DEFAULT_OIDC_NAME = "single sign-on";
const DEFAULT_WORKOS_NAME = "WorkOS";
const MAX_CLIENT_ID = 255;
const MAX_NAME = 60;
const MAX_AUDIENCE = 2048;
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;
const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const LOOPBACK = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

type Mapping = Record<string, unknown>;
type Block = "oidc" | "workos";

function isLoopbackHost(host: string): boolean {
  return LOOPBACK.has(host.trim().toLowerCase());
}

function envValue(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const v = env[key];
  return v === undefined || v === "" ? undefined : v;
}

function isMapping(v: unknown): v is Mapping {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function blockAt(auth: Mapping, block: Block, allowed: readonly string[]): Mapping {
  const v = auth[block];
  if (v === undefined || v === null) return {};
  const where = `auth.${block}`;
  if (!isMapping(v)) throw new ConfigError(`Config key "${where}" must be a mapping of keys to values; fix its value.`);
  for (const k of Object.keys(v)) {
    if (!allowed.includes(k)) {
      throw new ConfigError(`Unknown config key "${where}.${k}"; remove it (allowed under ${where}: ${allowed.join(", ")}).`);
    }
  }
  return v;
}

/** One key of one block: the env override wins over the file value; an empty env value means unset. */
interface Source {
  /** "auth.oidc.clientId" */
  path: string;
  /** "auth.oidc.clientId (or DRAFTMESH_OIDC_CLIENT_ID)" */
  label: string;
  /** The env value when set, else the file value (undefined/null = unset). */
  value: unknown;
}

function source(block: Block, key: string, envKey: string, file: Mapping, env: NodeJS.ProcessEnv): Source {
  const path = `auth.${block}.${key}`;
  const fromEnv = envValue(env, envKey);
  return { path, label: `${path} (or ${envKey})`, value: fromEnv !== undefined ? fromEnv : file[key] };
}

function isUnset(v: unknown): boolean {
  return v === undefined || v === null;
}

function required(s: Source, provider: Block, envKey: string): unknown {
  if (isUnset(s.value)) {
    throw new ConfigError(
      `${s.path} is required for auth.provider ${provider}; set it under auth.${provider} in the config file or with ${envKey}.`,
    );
  }
  return s.value;
}

/** A trimmed non-empty string. The message never echoes the value (it may be a secret). */
function nonEmptyString(s: Source, v: unknown): string {
  if (typeof v !== "string" || v.trim() === "") throw new ConfigError(`${s.label} must be a non-empty string.`);
  return v.trim();
}

function parseClientId(s: Source, v: unknown): string {
  const id = nonEmptyString(s, v);
  if (Array.from(id).length > MAX_CLIENT_ID || CONTROL.test(id) || /\s/.test(id)) {
    throw new ConfigError(`${s.label} must be at most ${MAX_CLIENT_ID} characters with no spaces or control characters.`);
  }
  return id;
}

function parseIssuer(s: Source, v: unknown): string {
  const raw = typeof v === "string" ? v.trim() : String(v);
  const refuse = (): never => {
    throw new ConfigError(
      `${s.path} must be an https URL (http is allowed only for a loopback host such as 127.0.0.1); got ${JSON.stringify(raw)}.`,
    );
  };
  if (typeof v !== "string" || raw === "") return refuse();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return refuse();
  }
  const clean =
    u.username === "" && u.password === "" && u.search === "" && u.hash === "" && !raw.includes("?") && !raw.includes("#");
  const schemeOk = u.protocol === "https:" || (u.protocol === "http:" && isLoopbackHost(u.hostname));
  if (!clean || !schemeOk || u.hostname === "") return refuse();
  if (isEntraIssuer(raw) && !isEntraTenantIssuer(raw)) {
    throw new ConfigError(
      `${s.path} for Microsoft Entra ID must be https://${u.hostname}/<tenant ID>/v2.0, with the directory (tenant) ID of your organization; got ${JSON.stringify(raw)}.`,
    );
  }
  return raw;
}

function parseSecret(s: Source, v: unknown): string {
  const secret = nonEmptyString(s, v);
  if (/\s/.test(secret)) throw new ConfigError(`${s.label} must not contain spaces.`);
  return secret;
}

function parseScopes(s: Source, v: unknown): string[] {
  let parts: string[];
  if (typeof v === "string") {
    parts = v.split(/[\s,]+/);
  } else if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    parts = (v as string[]).flatMap((x) => x.split(/[\s,]+/));
  } else {
    throw new ConfigError(`${s.label} must be a list of scopes, or one string of scopes separated by spaces or commas.`);
  }
  const scopes: string[] = [];
  for (const p of parts) {
    if (p === "") continue;
    if (!SCOPE_TOKEN.test(p)) {
      throw new ConfigError(`${s.label} has an invalid scope ${JSON.stringify(p)}; a scope is printable ASCII with no spaces, quotes or backslashes.`);
    }
    if (!scopes.includes(p)) scopes.push(p);
  }
  if (!scopes.includes("openid")) throw new ConfigError(`${s.label} must include openid.`);
  return scopes;
}

function parseName(s: Source, v: unknown): string {
  const name = nonEmptyString(s, v);
  if (Array.from(name).length > MAX_NAME || CONTROL.test(name)) {
    throw new ConfigError(`${s.label} must be 1 to ${MAX_NAME} characters with no control characters.`);
  }
  return name;
}

function parseBoolean(s: Source, v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (t === "true" || t === "1" || t === "yes") return true;
    if (t === "false" || t === "0" || t === "no") return false;
  }
  throw new ConfigError(`${s.label} must be true or false.`);
}

function parseAudience(s: Source, v: unknown): string {
  const aud = nonEmptyString(s, v);
  if (aud.length > MAX_AUDIENCE || /\s/.test(aud)) {
    throw new ConfigError(`${s.label} must be at most ${MAX_AUDIENCE} characters with no spaces.`);
  }
  return aud;
}

function parseAuthkitDomain(s: Source, v: unknown): string {
  const host = nonEmptyString(s, v);
  if (host.includes("://") || host.includes("/")) {
    throw new ConfigError(`${s.path} is a host name such as example.authkit.app, without https:// or a path.`);
  }
  if (!HOST_NAME.test(host)) throw new ConfigError(`${s.path} must be a host name such as example.authkit.app.`);
  return host.toLowerCase();
}

function parseOrganizationId(s: Source, v: unknown): string {
  const id = nonEmptyString(s, v);
  if (!/^org_[A-Za-z0-9]{1,128}$/.test(id)) {
    throw new ConfigError(`${s.label} must be a WorkOS organization id; it starts with org_.`);
  }
  return id;
}

function parseJoinRole(s: Source, v: unknown): DirectoryJoinRole {
  if (v === "editor" || v === "commenter") return v;
  throw new ConfigError(`${s.label} must be editor or commenter.`);
}

function optional<T>(s: Source, parse: (s: Source, v: unknown) => T, fallback: T): T {
  return isUnset(s.value) ? fallback : parse(s, s.value);
}

function parseOidc(file: Mapping, env: NodeJS.ProcessEnv): OidcProviderConfig {
  const at = (k: keyof typeof OIDC_ENV): Source => source("oidc", k, OIDC_ENV[k], file, env);
  const issuer = parseIssuer(at("issuer"), required(at("issuer"), "oidc", OIDC_ENV.issuer));
  const clientId = parseClientId(at("clientId"), required(at("clientId"), "oidc", OIDC_ENV.clientId));
  const clientSecret = optional<string | null>(at("clientSecret"), nonEmptyString, null);
  const scopes = optional(at("scopes"), parseScopes, [...DEFAULT_SCOPES]);
  const name = optional(at("name"), parseName, DEFAULT_OIDC_NAME);
  const requireVerifiedEmail = optional(at("requireVerifiedEmail"), parseBoolean, true);
  const endSessionOnLogout = optional(at("endSessionOnLogout"), parseBoolean, false);
  const mcpOAuth = optional(at("mcpOAuth"), parseBoolean, true);
  const mcpAudience = optional<string | null>(at("mcpAudience"), parseAudience, null);
  if (mcpAudience !== null && mcpAudience === clientId) {
    throw new ConfigError(
      "auth.oidc.mcpAudience must differ from auth.oidc.clientId: otherwise a sign-in ID token would be accepted as an MCP access token.",
    );
  }
  return { issuer, clientId, clientSecret, scopes, name, requireVerifiedEmail, endSessionOnLogout, mcpOAuth, mcpAudience };
}

function parseWorkos(file: Mapping, env: NodeJS.ProcessEnv): WorkosProviderConfig {
  const at = (k: keyof typeof WORKOS_ENV): Source => source("workos", k, WORKOS_ENV[k], file, env);
  const clientId = parseClientId(at("clientId"), required(at("clientId"), "workos", WORKOS_ENV.clientId));
  const apiKey = parseSecret(at("apiKey"), required(at("apiKey"), "workos", WORKOS_ENV.apiKey));
  const authkitDomain = optional<string | null>(at("authkitDomain"), parseAuthkitDomain, null);
  const endSessionOnLogout = optional(at("endSessionOnLogout"), parseBoolean, true);
  const name = optional(at("name"), parseName, DEFAULT_WORKOS_NAME);
  const organizationId = optional<string | null>(at("organizationId"), parseOrganizationId, null);
  const joinRole = optional<DirectoryJoinRole>(at("joinRole"), parseJoinRole, "commenter");
  return { clientId, apiKey, authkitDomain, endSessionOnLogout, name, organizationId, joinRole };
}

/** `auth` is the raw (already mapping-checked) `auth:` mapping. Key-checks both blocks if present;
 *  returns the ACTIVE provider's parsed block only. Throws ConfigError. */
export function parseAuthProviderConfig(
  auth: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  provider: AuthProviderKind,
): { oidc?: OidcProviderConfig; workos?: WorkosProviderConfig } {
  const oidcBlock = blockAt(auth, "oidc", OIDC_KEYS);
  const workosBlock = blockAt(auth, "workos", WORKOS_KEYS);
  if (provider === "oidc") return { oidc: parseOidc(oidcBlock, env) };
  if (provider === "workos") return { workos: parseWorkos(workosBlock, env) };
  return {};
}
