// Capability vocabulary shared by share grants and guest links (ADR-008).
//
// A capability is a TOTAL order — view < comment < suggest < edit — so an
// authorization check is a single comparison rather than a per-action matrix.
// The strings are a wire and storage contract (they are the `capability`
// column values, DB-enforced by CHECK constraints in migration 0009): treat
// them as public identifiers and change them deliberately.

export type Capability = "view" | "comment" | "suggest" | "edit";

/** Ascending by privilege. Index in this array IS the capability's rank. */
export const CAPABILITY_ORDER: readonly Capability[] = [
  "view",
  "comment",
  "suggest",
  "edit",
];

/**
 * True when `have` is at least as privileged as `need` under the total order
 * view < comment < suggest < edit.
 */
export function capabilityAtLeast(have: Capability, need: Capability): boolean {
  return CAPABILITY_ORDER.indexOf(have) >= CAPABILITY_ORDER.indexOf(need);
}

/**
 * Parse an untrusted value into a `Capability`, or null. Ingress-side guard:
 * never widen (an unrecognized value is a rejection, never a default).
 */
export function tryParseCapability(v: unknown): Capability | null {
  if (typeof v !== "string") return null;
  return (CAPABILITY_ORDER as string[]).includes(v) ? (v as Capability) : null;
}

