import type { MarkerType } from "./types.js";

// ---------------------------------------------------------------------------
// Phase 4: who must make the decision a question or sign-off request asks for.
//
// `requires` rides in the marker envelope, so it is untrusted document bytes:
// anyone who can save the file can write any value there. Every reader goes
// through `normalizeRequirement`, which FAILS CLOSED — a present value it does
// not recognise reads as "human", never as "no requirement", so a typo or a
// garbled hand edit can only make a decision harder for an agent, not easier.
// ---------------------------------------------------------------------------

/** Who must make the decision a question or sign-off request asks for. */
export type MarkerRequirement = "human" | "addressee";
export const MARKER_REQUIREMENTS: readonly MarkerRequirement[] = ["human", "addressee"];
/** The only marker types that carry `requires`. */
export const REQUIREMENT_MARKER_TYPES: readonly MarkerType[] = ["question", "approval_request"];

export function isMarkerRequirement(value: unknown): value is MarkerRequirement {
  return value === "human" || value === "addressee";
}

export function markerTypeTakesRequirement(type: MarkerType): boolean {
  return REQUIREMENT_MARKER_TYPES.includes(type);
}

/** Order used for raise / lower: absent (undefined or null) 0 < "human" 1 < "addressee" 2. */
export function requirementRank(r: MarkerRequirement | null | undefined): 0 | 1 | 2 {
  if (r === "addressee") return 2;
  if (r === "human") return 1;
  return 0;
}

/**
 * FAIL-CLOSED read of a STORED value: undefined or null → undefined; "human" or "addressee" → itself;
 * any other present value (typo, number, object) → "human". Used by the parser and by every gate.
 */
export function normalizeRequirement(raw: unknown): MarkerRequirement | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (isMarkerRequirement(raw)) return raw;
  return "human";
}
