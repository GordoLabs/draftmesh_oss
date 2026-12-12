// Request gates the OSS front applies to everything it serves itself (p2-interfaces §9.2, §9.3).
//
// host.ts applies its own Host allowlist and a looser Origin rule (any loopback origin) to what
// IT serves; `/mcp`, `/auth/*`, `/v1/auth/me` and `/v1/instance/*` never reach host.ts, so the
// front applies these instead. Pure functions, no I/O.

import type * as http from "node:http";

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** True for 127.0.0.1, localhost and ::1 (bracketed or not), case-insensitively. */
export function isLoopbackHostname(h: string): boolean {
  return LOOPBACK_HOSTNAMES.has(h.toLowerCase());
}

/** The hostname of a Host header ("name", "name:port", "[v6]", "[v6]:port"), lower-cased; null when malformed. */
function hostHeaderHostname(hostHeader: string): string | null {
  const value = hostHeader.trim().toLowerCase();
  if (value === "") return null;
  let hostname: string;
  let rest: string;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return null;
    hostname = value.slice(0, end + 1);
    rest = value.slice(end + 1);
  } else {
    const colon = value.indexOf(":");
    if (colon === -1) {
      hostname = value;
      rest = "";
    } else {
      hostname = value.slice(0, colon);
      rest = value.slice(colon);
    }
  }
  if (hostname === "" || hostname === "[]") return null;
  if (rest !== "" && !/^:\d{1,5}$/.test(rest)) return null;
  return hostname;
}

/** The configured public origin's hostname (URL form: IPv6 keeps its brackets), lower-cased; null when unparseable. */
function publicHostname(publicOrigin: string): string | null {
  try {
    return new URL(publicOrigin).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * §9.2 Host allowlist (DNS-rebinding defence): the Host header's hostname must be 127.0.0.1,
 * localhost, [::1], or the publicOrigin hostname. Absent, empty, multi-valued or malformed → false.
 */
export function hostAllowed(hostHeader: string | string[] | undefined, publicOrigin: string): boolean {
  if (typeof hostHeader !== "string") return false;
  const hostname = hostHeaderHostname(hostHeader);
  if (hostname === null) return false;
  if (hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]") return true;
  const pub = publicHostname(publicOrigin);
  return pub !== null && pub === hostname;
}

function effectivePort(u: URL): string {
  if (u.port !== "") return u.port;
  if (u.protocol === "http:") return "80";
  if (u.protocol === "https:") return "443";
  return "";
}

/**
 * §9.3 Origin rule for the non-GET/HEAD requests the front serves to cookie callers. `Origin` must
 * be present and equal publicOrigin, or — when publicOrigin is plain-http loopback — be
 * `http://{127.0.0.1|localhost|[::1]}:<the same port>`. Cookies ignore ports, so every other
 * localhost origin is same-site and must be refused here. The literal "null" origin, a
 * non-serialized origin (path, trailing slash), and a scheme mismatch are all refused.
 */
export function originAllowedForPost(origin: string | string[] | undefined, publicOrigin: string): boolean {
  if (typeof origin !== "string" || origin === "" || origin === "null") return false;
  let o: URL;
  let p: URL;
  try {
    o = new URL(origin);
    p = new URL(publicOrigin);
  } catch {
    return false;
  }
  if (o.protocol !== "http:" && o.protocol !== "https:") return false;
  // A browser's Origin is always the serialized origin; anything else (a path, a trailing slash,
  // userinfo, upper case) is not one.
  if (o.origin !== origin) return false;
  if (o.origin === p.origin) return true;
  return (
    p.protocol === "http:" &&
    o.protocol === "http:" &&
    isLoopbackHostname(p.hostname) &&
    isLoopbackHostname(o.hostname) &&
    effectivePort(o) === effectivePort(p)
  );
}

/** A top-level HTML navigation: GET/HEAD whose Accept names text/html. */
export function wantsHtml(req: http.IncomingMessage): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const accept = req.headers["accept"];
  const value = Array.isArray(accept) ? accept.join(",") : (accept ?? "");
  return value.toLowerCase().includes("text/html");
}
