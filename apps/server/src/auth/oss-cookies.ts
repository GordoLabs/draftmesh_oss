/**
 * Cookie policy for the OSS `builtin` auth provider (p2-interfaces §4.1).
 *
 * Names and the Secure flag follow the CONFIGURED public origin's scheme, not the inbound socket
 * (a TLS-terminating proxy in front of a plain-http bind is the normal https deployment):
 *
 *   https://…  →  __Host-dm_session / __Host-dm_csrf, Secure
 *   http://…   →  dm_session / dm_csrf, no Secure (browsers drop Secure cookies on plain http)
 *
 * Never a Domain attribute. The session cookie is HttpOnly + SameSite=Lax; the csrf cookie is
 * readable by the web client (it echoes it as a header) and SameSite=Strict.
 *
 * `read` looks only at this policy's two names. A name that appears more than once is treated as
 * absent (cloud parity: authkit-session.ts parseCookieHeader), and a value that is not a plausible
 * opaque token is rejected before it ever reaches a lookup.
 */

import type { CookiePolicy } from "./provider.js";

const TOKEN_VALUE = /^[A-Za-z0-9_-]{16,128}$/;

function serialize(name: string, value: string, maxAgeSeconds: number, attrs: { httpOnly: boolean; sameSite: "Lax" | "Strict"; secure: boolean }): string {
  const maxAge = Math.max(0, Math.floor(maxAgeSeconds));
  const parts = [`${name}=${value}`];
  if (attrs.httpOnly) parts.push("HttpOnly");
  parts.push(`SameSite=${attrs.sameSite}`, "Path=/", `Max-Age=${maxAge}`);
  if (attrs.secure) parts.push("Secure");
  return parts.join("; ");
}

function schemeIsHttps(publicOrigin: string): boolean {
  try {
    return new URL(publicOrigin).protocol === "https:";
  } catch {
    return /^https:/i.test(publicOrigin.trim());
  }
}

export function cookiePolicyFor(publicOrigin: string): CookiePolicy {
  const secure = schemeIsHttps(publicOrigin);
  const sessionName = secure ? "__Host-dm_session" : "dm_session";
  const csrfName = secure ? "__Host-dm_csrf" : "dm_csrf";

  const serializeSession = (token: string, maxAgeSeconds: number): string =>
    serialize(sessionName, token, maxAgeSeconds, { httpOnly: true, sameSite: "Lax", secure });
  const serializeCsrf = (value: string, maxAgeSeconds: number): string =>
    serialize(csrfName, value, maxAgeSeconds, { httpOnly: false, sameSite: "Strict", secure });

  return {
    sessionName,
    csrfName,
    secure,
    serializeSession,
    serializeCsrf,
    clear(): string[] {
      return [serializeSession("", 0), serializeCsrf("", 0)];
    },
    read(cookieHeader: string | string[] | undefined): { session: string | null; csrf: string | null } {
      const header = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
      if (typeof header !== "string" || header === "") return { session: null, csrf: null };
      const seen = new Map<string, { count: number; value: string }>();
      for (const pair of header.split(";")) {
        const eq = pair.indexOf("=");
        if (eq === -1) continue;
        const name = pair.slice(0, eq).trim();
        if (name !== sessionName && name !== csrfName) continue;
        const value = pair.slice(eq + 1).trim();
        const prior = seen.get(name);
        if (prior) prior.count += 1;
        else seen.set(name, { count: 1, value });
      }
      const pick = (name: string): string | null => {
        const entry = seen.get(name);
        if (!entry || entry.count !== 1) return null;
        return TOKEN_VALUE.test(entry.value) ? entry.value : null;
      };
      return { session: pick(sessionName), csrf: pick(csrfName) };
    },
  };
}
