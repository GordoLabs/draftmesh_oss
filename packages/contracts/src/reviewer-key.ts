// ---------------------------------------------------------------------------
// The REVIEWER KEY of an approval marker, and the STANDING decisions on a
// document (issue #276, spec D1/D3).
//
// A document holds at most one live decision per reviewer. Who counts as
// "the same reviewer" is decided here, once, and read by the engine (which
// supersedes on write) and by every surface (which collapses on read, because
// files in the wild already carry duplicates and hand-authored ones can):
//
//   gl_<id>_<nonce>       → "guest:<id>"  the guest id is the reviewer; the
//                            session nonce is a browser fact, not an identity
//                            (without this, one guest could hold two live
//                            decisions)
//   any other principalId → "p:<principalId>"  exactly the engine's rule for
//                            members — no alias widening, a cloud id and a
//                            local id for the same human stay two keys
//   absent / empty        → null              legacy or hand-authored: never
//                            supersedes, never superseded
// ---------------------------------------------------------------------------

import { GUEST_PRINCIPAL_PREFIX, isGuestPrincipalId } from "./guest-principal.js";
import type { Annotation } from "./markers/types.js";

/** Length of a ULID — the shape a guest stamp's id has. */
const GUEST_ID_LENGTH = 26;

/**
 * The guest a `gl_<id>_<nonce>` author stamp names. The id is a 26-character
 * ULID by construction; anything else in the namespace is treated as an
 * unknown guest and answered `null` rather than guessed.
 */
export function guestIdFromPrincipalId(principalId: string | undefined | null): string | null {
  if (!isGuestPrincipalId(principalId)) return null;
  const rest = (principalId as string).slice(GUEST_PRINCIPAL_PREFIX.length);
  const sep = rest.indexOf("_");
  if (sep !== GUEST_ID_LENGTH) return null;
  return rest.slice(0, sep);
}

/**
 * The key under which an approval stamp's decisions supersede one another.
 * `null` for a stamp that identifies nobody (see the header) — and for a
 * malformed guest stamp, which is likewise nobody the product can name.
 */
export function approvalReviewerKey(principalId: string | undefined | null): string | null {
  if (typeof principalId !== "string" || principalId === "") return null;
  if (isGuestPrincipalId(principalId)) {
    const guestId = guestIdFromPrincipalId(principalId);
    return guestId === null ? null : `guest:${guestId}`;
  }
  return `p:${principalId}`;
}

/** Marker timestamp as epoch ms; an unparseable one sorts oldest. */
function decidedAt(marker: Annotation): number {
  const ms = Date.parse(marker.timestamp ?? "");
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/**
 * The STANDING approval markers on a document: per reviewer key the newest
 * decision (by timestamp; ties go to the later marker in document order),
 * every key-less marker kept as its own record, returned in document order.
 * Non-approval markers are ignored. This is the only way a surface should
 * obtain "the decisions on this document" — the header, the landing page,
 * the guest facts and `signoffStanding`'s input all derive from it, so they
 * cannot disagree about which of a reviewer's decisions is their position.
 */
export function standingApprovals(markers: readonly Annotation[]): Annotation[] {
  const winnerByKey = new Map<string, Annotation>();
  const keyless: Annotation[] = [];
  for (const marker of markers) {
    if (marker.type !== "approval") continue;
    const key = approvalReviewerKey(marker.principalId);
    if (key === null) {
      keyless.push(marker);
      continue;
    }
    const current = winnerByKey.get(key);
    if (current === undefined || decidedAt(marker) >= decidedAt(current)) {
      winnerByKey.set(key, marker);
    }
  }
  const standing = new Set<Annotation>([...winnerByKey.values(), ...keyless]);
  return markers.filter((m) => standing.has(m));
}
