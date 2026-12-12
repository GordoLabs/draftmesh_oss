// ---------------------------------------------------------------------------
// Per-request session principal for the cloud host (CWEB-003, ADR-014
// decision 4).
//
// The cloud front listener strips any client-sent copies of the
// `x-dm-principal-*` headers on EVERY ingress path and re-populates them ONLY
// from a verified WorkOS session (front-listener.ts), so a present value here
// is trusted. This module turns that trio (+ optional display) into the
// DocPrincipal the /v1 doc routes hand across the DocStore seam — the cloud
// replacement for the local daemon's per-process IdentityManager, which is
// never consulted on the cloud host.
//
// Identity honesty (ADR-007 / IDENT semantics): the principal is always the
// plain `principalKind: "user"` session identity — no verification tier is
// ever invented; email is null when the session has none, never fabricated.
//
// Stateless by construction (ADR-014 decision 6): a pure per-request parse,
// no caching, no per-instance state.
// ---------------------------------------------------------------------------

import type { IncomingHttpHeaders } from "node:http";
import type { DocPrincipal } from "@draftmesh/engine/docs/doc-store";

/** A single, non-empty string header value; null for absent/empty/multi-valued. */
function headerValue(v: string | string[] | undefined): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}

/**
 * Parse the verified-session identity headers into the calling DocPrincipal.
 *
 * Returns null when the id is absent — on the cloud host that means the
 * request never passed the front listener's session gate, which the route
 * layer treats as a 500-class invariant violation (NEVER a fallback to the
 * device identity). `x-dm-principal-org` is deliberately NOT required:
 * post-MT-003 an org-less (personal) session is forwarded with an EMPTY org
 * header — a valid identity that resolves to the caller's personal tenant.
 * `x-dm-principal-email` / `x-dm-principal-display` are empty string for
 * unknown values; display falls back to email, then to the principal id, so
 * displayName is never empty.
 */
export function sessionHeaderPrincipal(headers: IncomingHttpHeaders): DocPrincipal | null {
  const principalId = headerValue(headers["x-dm-principal-id"]);
  if (principalId === null) return null;

  const email = headerValue(headers["x-dm-principal-email"]);
  const display = headerValue(headers["x-dm-principal-display"]);

  // `??` would fall through only on null. A display header carrying " " (which
  // the session name join could produce before it was made blank-aware) would
  // otherwise win over the email and be stamped VERBATIM into marker bytes and
  // the git commit header — a blank byline for exactly the name-less user the
  // fallback chain exists to serve. This seam normalizes nothing else, so it
  // has to trim here.
  const displayName =
    [display, email, principalId].find(
      (v): v is string => typeof v === "string" && v.trim() !== ""
    ) ?? principalId;

  return {
    principalId,
    displayName: displayName.trim(),
    email,
    principalKind: "user",
  };
}
