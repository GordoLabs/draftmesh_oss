// ---------------------------------------------------------------------------
// Guest author stamps. A `principalId` shaped `gl_<id>_<nonce>` marks a write
// made by an account-less guest — the "guest · unverified" signal renderers
// key their treatment on, read offline from the shape alone (no lookup, no
// marker-format change, and never derived from an email domain). Documents
// can carry such stamps from elsewhere; this build never mints them. It is a
// display hint, never a security boundary.
// ---------------------------------------------------------------------------

export const GUEST_PRINCIPAL_PREFIX = "gl_";

export function isGuestPrincipalId(principalId: string | undefined | null): boolean {
  return typeof principalId === "string" && principalId.startsWith(GUEST_PRINCIPAL_PREFIX);
}
