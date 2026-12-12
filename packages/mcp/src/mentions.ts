// ---------------------------------------------------------------------------
// Name-only refs on the MCP door (issue #106, the 2026-09-05 residuals).
//
// A ref an agent writes as `{name:"Raj"}` is accepted everywhere, stored, and
// delivered to nobody — and, before this, the tool result said nothing about
// it. That silence is the one answer a calling model cannot act on. These are
// the pure pieces behind the fix:
//
//   - resolve a name-only ref against the workspace's mentionable roster when
//     the host supplies one (the ref then carries a principalId, exactly as the
//     desktop picker's `resolveTypedRef` does), and
//   - report every ref this door could not resolve as `unresolvedMentions` on
//     the tool result — the caller's own names back, and never an id the caller
//     did not already have.
//
// The report is a statement about THIS DOOR, not about the world: with no
// roster wired (the shipped posture on every host today) nothing was checked,
// so the field says "not resolved here", never "this person does not exist".
// Read `UNRESOLVED_MENTIONS_NOTE` before changing that wording — it is the
// difference between a true sentence and a confident false one.
//
// D2 is untouched: a name-only ref is still a valid write. Resolution stamps a
// routing hint where one can be found; it never rejects, and the write always
// succeeds.
// ---------------------------------------------------------------------------

import type { PrincipalRef } from "@draftmesh/contracts";
import { nameAddressesDisplayName } from "@draftmesh/engine/docs/marker-query";
import type { McpMentionableRoster } from "./surface.js";

/** One name this door could not resolve. Names only — the wire shape of the field. */
export interface UnresolvedMention {
  name: string;
}

export interface RefResolution {
  /** The refs to write, name-only ones stamped wherever the roster answered. */
  refs: PrincipalRef[];
  /** Refs that still carry no principal — reported on the tool result. */
  unresolved: UnresolvedMention[];
}

/** A group ref is resolved by construction: it carries a groupId, not an id. */
function isGroupRef(ref: PrincipalRef): boolean {
  return ref.groupId !== undefined && ref.groupId !== "";
}

function hasPrincipal(ref: PrincipalRef): boolean {
  return ref.principalId !== undefined && ref.principalId !== "";
}

/**
 * The desktop's `resolveTypedRef` rule, re-expressed over the engine helper
 * (`apps/web` is not importable from here, and a second matching rule would
 * drift): a name resolves when EXACTLY ONE roster entry answers to it; when
 * several do, an exact label wins if exactly one has it; otherwise the name
 * stays unresolved rather than guessing between two people.
 */
function matchOne(
  name: string,
  roster: readonly { name: string; principalId: string }[]
): { name: string; principalId: string } | null {
  const answering = roster.filter((c) => nameAddressesDisplayName(name, c.name));
  if (answering.length === 1) return answering[0] ?? null;
  if (answering.length > 1) {
    const exact = answering.filter((c) => c.name.trim().toLowerCase() === name.trim().toLowerCase());
    if (exact.length === 1) return exact[0] ?? null;
  }
  return null;
}

/** People and agents flattened — both are principals a mention can name. */
export function rosterPrincipals(
  roster: McpMentionableRoster | null
): readonly { name: string; principalId: string }[] {
  if (roster === null) return [];
  return [...roster.people, ...(roster.agents ?? [])];
}

/**
 * Is there anything here a roster could answer? A list of refs that all carry
 * an id or a groupId is already resolved, and reading a roster for it is a
 * round trip whose result cannot change the outcome — so the caller skips the
 * lookup entirely. Exported so the "what counts as resolved" rule stays in one
 * place with `resolveRefs`.
 */
export function needsResolution(refs: readonly PrincipalRef[]): boolean {
  return refs.some((ref) => !isGroupRef(ref) && !hasPrincipal(ref));
}

/**
 * Stamp what can be stamped, report what cannot.
 *
 * A ref that already carries a principalId is passed through UNTOUCHED, even
 * when the roster would have answered to its name: an explicit id is the
 * caller's own routing decision, and silently rewriting it to somebody else's
 * id is the one failure mode here that would be invisible to everyone.
 *
 * With no roster (`null` — the host wired no seam, or the lookup failed) this
 * degrades to the honest pure check: nothing was resolved HERE, which is not
 * the same claim as "this name reaches nobody" (see UNRESOLVED_MENTIONS_NOTE).
 * Failure to read a roster must never turn a successful write into an error,
 * so the caller passes null.
 */
export function resolveRefs(
  refs: readonly PrincipalRef[],
  roster: McpMentionableRoster | null
): RefResolution {
  const principals = rosterPrincipals(roster);
  const out: PrincipalRef[] = [];
  const unresolved: UnresolvedMention[] = [];
  for (const ref of refs) {
    if (isGroupRef(ref) || hasPrincipal(ref)) {
      out.push(ref);
      continue;
    }
    const hit = matchOne(ref.name, principals);
    if (hit !== null) {
      out.push({ ...ref, name: hit.name, principalId: hit.principalId });
      continue;
    }
    out.push(ref);
    if (!unresolved.some((u) => u.name.toLowerCase() === ref.name.toLowerCase())) {
      unresolved.push({ name: ref.name });
    }
  }
  return { refs: out, unresolved };
}

/**
 * The names a store itself reported unresolved on a write's value (issue
 * #944 D2), or none. Read defensively: the value crossed a host seam.
 */
export function storeUnresolved(value: unknown): UnresolvedMention[] {
  if (typeof value !== "object" || value === null) return [];
  const field = (value as { unresolvedMentions?: unknown }).unresolvedMentions;
  if (!Array.isArray(field)) return [];
  return field.flatMap((u: unknown) =>
    typeof u === "object" && u !== null && typeof (u as { name?: unknown }).name === "string"
      ? [{ name: (u as { name: string }).name }]
      : []
  );
}

/**
 * The one-line note that ships beside the field.
 *
 * It says what this door DID, not what is true of the workspace. On every host
 * today no roster is wired at all (see `McpSurface.mentionables`), so "matched
 * nobody with access" would be a confident claim about people the door never
 * looked at — and, on a local single-user workspace, would be false every
 * time. "Nothing was notified" is the narrow half deliberately: an id-less ref
 * is skipped by the email taps, but it still reaches a matching person's inbox
 * by name (`nameAddressesDisplayName`, issue #210) — so it must never grow
 * into "nobody saw it", which would be the same lie pointing the other way.
 * One line, per the issue: the field carries the names, this carries the why.
 */
export const UNRESOLVED_MENTIONS_NOTE =
  "This door could not resolve these names to a principal, so nothing was notified for " +
  "them; they are still recorded on the marker. Look up their principalId with list_people " +
  "where available, or use ids from document context, to be sure of reaching them.";

/**
 * Merge the field into a successful write's value. Emitted ONLY when something
 * is unresolved — an empty list is noise on every ordinary write. Works on any
 * object-shaped value; the door only ever hands it a marker write's result.
 */
export function withUnresolvedMentions<T>(
  value: T,
  unresolved: readonly UnresolvedMention[]
): T | (T & { unresolvedMentions: UnresolvedMention[]; unresolvedMentionsNote: string }) {
  if (unresolved.length === 0) return value;
  if (typeof value !== "object" || value === null) return value;
  return {
    ...value,
    unresolvedMentions: unresolved.map((u) => ({ name: u.name })),
    unresolvedMentionsNote: UNRESOLVED_MENTIONS_NOTE,
  };
}
