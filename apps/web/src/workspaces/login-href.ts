/**
 * Build the `/auth/login` href, carrying where the user already is so the
 * server can put them back there once sign-in completes.
 *
 * Without this a deep link (`/?openWs=<ws>&doc=<path>#<section>`) opened by a
 * signed-out browser is lost the moment sign-in starts. The fragment matters as
 * much as the query — it is the section anchor, and it is never sent to a
 * server on its own, so it has to ride inside the `return_to` VALUE rather than
 * on the login URL itself.
 *
 * The server re-validates `return_to` and ignores anything that isn't a
 * same-origin path — this side only has to be honest, not trusted.
 */

export interface LoginHrefOptions {
  /** `false` (an unknown app path): send no `return_to` at all. */
  preserveReturnTo?: boolean;
}

/**
 * Return `/auth/login?return_to=<current path+query+fragment>` for `href`.
 *
 * `return_to` is omitted when there is nothing worth preserving (the bare app
 * root, an `/auth/*` location), when `href` cannot be parsed, or when
 * `preserveReturnTo` is `false`.
 */
export function buildLoginHref(href: string, opts?: LoginHrefOptions): string {
  const returnTo = opts?.preserveReturnTo === false ? null : readReturnTo(href);
  if (returnTo === null) return "/auth/login";
  return "/auth/login?" + new URLSearchParams({ return_to: returnTo }).toString();
}

function readReturnTo(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const returnTo = url.pathname + url.search + url.hash;
  // "/" carries no destination, and an /auth/* location is the flow itself —
  // the server rejects both anyway; not sending them keeps the URL clean.
  if (returnTo === "/" || returnTo === "" || returnTo.startsWith("/auth/")) return null;
  return returnTo;
}

/**
 * Navigate the browser into the login flow from the current location. The one
 * call every "Sign in" control should make — `window.location` is read here so
 * no call site has to remember that the fragment is part of the destination.
 */
export function goToLogin(opts?: LoginHrefOptions): void {
  if (typeof window === "undefined") return;
  window.location.assign(buildLoginHref(window.location.href, opts));
}
