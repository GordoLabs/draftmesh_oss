/**
 * Post-login destination ("return to") validation.
 *
 * A deep link (`/?openWs=<ws>&doc=<path>#<section>`) that lands on a signed-out
 * browser has to survive the WorkOS round-trip, or the user finishes signing in
 * on the app's default screen and has to hunt for the document the link named.
 * The client hands its current location to `GET /auth/login?return_to=…`, this
 * validates it, `/auth/login` parks it in a short-lived cookie, and
 * `/auth/callback` redirects there instead of the static `appRedirect`.
 *
 * SECURITY: `return_to` is fully attacker-controlled — a login link is exactly
 * the thing you mail to someone — so this is an open-redirect gate, not a
 * formatter. Only a SAME-ORIGIN, path-absolute reference survives:
 *
 *   - must start with a single `/` (never `//host` or `/\host`, both of which
 *     browsers resolve as protocol-relative *cross-origin* URLs, and never a
 *     `scheme:` reference),
 *   - no control characters (a raw CR/LF would be header injection on the
 *     `Location` we write it into),
 *   - never back into `/auth/…`, which would loop the flow through itself and
 *     make the callback's "did login succeed" metric read a restart as a
 *     success,
 *   - length-capped, and re-serialized from a parsed URL so what the caller
 *     wrote and what we emit cannot differ.
 *
 * Anything else returns `undefined` and the caller falls back to `appRedirect`
 * — a bad destination costs the user the deep link, never the sign-in.
 */

/** Generous enough for a deep link with a section fragment; short of any header limit. */
const MAX_RETURN_TO_LENGTH = 2048;

/** C0/C1 control characters — CR/LF among them, which is why this is checked at all. */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * Base for parsing a path-absolute reference. Never emitted — only
 * `pathname + search + hash` is read back off the parse — so the host is a
 * deliberately unroutable name rather than a real origin.
 */
const PARSE_BASE = "https://return-to.invalid";

export function sanitizeReturnTo(raw: string | null | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;

  const value = raw.trim();
  if (value === "" || value.length > MAX_RETURN_TO_LENGTH) return undefined;
  if (CONTROL_CHARACTER.test(value)) return undefined;

  if (!value.startsWith("/")) return undefined;
  // `//evil.example` and `/\evil.example` are cross-origin references, not
  // paths. Rejected up front AND caught again by the normalized re-check below.
  if (value.startsWith("//") || value.startsWith("/\\")) return undefined;

  let url: URL;
  try {
    url = new URL(value, PARSE_BASE);
  } catch {
    return undefined;
  }
  if (url.origin !== PARSE_BASE) return undefined;

  const normalized = url.pathname + url.search + url.hash;
  if (!normalized.startsWith("/") || normalized.startsWith("//")) return undefined;
  if (normalized === "/auth" || normalized.startsWith("/auth/")) return undefined;

  return normalized;
}
