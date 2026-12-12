// ---------------------------------------------------------------------------
// "Is this ref addressed to me?" — the principal-matching rule, split out of
// ./marker-query.ts so the web bundle can import it.
//
// BROWSER-SAFE BY CONTRACT. apps/web imports this module at runtime (inbox
// partition, sign-off identity, mentions, handoff prompt), so it may import
// only types and pure code — no `node:*` builtin and nothing that reaches
// one. marker-query.ts itself is server-side: its sweep pulls in
// ./sweep-reads.ts (`node:crypto`), and a web import of it broke the
// production `vite build` (the deploy failures of 2026-09-25).
// marker-query.ts re-exports everything here, so server callers are unchanged.
// ---------------------------------------------------------------------------

import type { PrincipalRef } from "@draftmesh/contracts";
import type { DocPrincipal } from "./doc-store.js";

/**
 * The calling principal plus every OTHER id the host knows the same person
 * by. A host may stamp one person's writes with one id and address them by
 * another — the cloud host stamps the WorkOS user id while its roster
 * (`/mentionables`) hands out the principal ROW id (issue #274) — and "me"
 * has to mean the person, not the stamp. Absent or empty aliases leave the
 * rule exactly as it was; the local daemon passes none.
 */
export type MatchPrincipal = DocPrincipal & { aliases?: readonly string[] };

/**
 * Does `ref` name the principal `filter` selects? `filter` is a principalId or
 * the literal "me" (the calling principal, under ANY of their ids).
 *
 * Exported because `computeApproval` must decide "is this approval_request
 * addressed to the approver?" by the SAME rule this query answers "is this
 * assigned to me?" with. Two implementations of the rule would drift, and the
 * drift is visible to a user: a request that shows up in someone's inbox but
 * does not close when they approve.
 */
export function refMatchesPrincipal(
  ref: PrincipalRef,
  filter: string,
  principal: MatchPrincipal
): boolean {
  const isMe = filter === "me";
  if (ref.principalId !== undefined && ref.principalId !== "") {
    if (!isMe) return ref.principalId === filter;
    // An empty alias can never match here: the ref's own id is non-empty.
    return (
      ref.principalId === principal.principalId ||
      (principal.aliases !== undefined && principal.aliases.includes(ref.principalId))
    );
  }
  if (isMe) {
    // `name` is typed required, but refs arrive through a pass-through parse
    // on every host — guard it rather than throw on a hand-authored envelope.
    return typeof ref.name === "string" && nameAddressesDisplayName(ref.name, principal.displayName);
  }
  return false;
}

/**
 * Does a NAME-ONLY ref — `{name}` with no principalId, the "sticky note that
 * says 'Raj'" (issue #106) — address the principal labelled `displayName`?
 *
 * Case-insensitive, and two shapes match:
 *
 *   1. The whole label: `"dana whitfield"` names `"Dana Whitfield"`.
 *   2. A SINGLE WORD that is one whole word of the label: `"Raj"` names
 *      `"Raj Mehta"`. `@` splits words too, so the same `"Raj"` names a
 *      principal whose label is still their address, `"raj@acme.example"` —
 *      the shape `provisionPrincipal` falls back to when the identity provider
 *      never supplied a name, and the shape the phone inbox was matching a
 *      typed first name against and finding nothing (issue #210).
 *
 * A multi-word name that is not the whole label does not match: `"Dana W"`
 * is a guess, not an address. Nor does a substring — `"Ra"` names nobody.
 *
 * WHY THIS IS LOOSER THAN EQUALITY, and why that is safe enough: a name-only
 * ref is a routing hint typed by a human, never a security boundary (the
 * choke point never reads it). Everything that turns on "is this addressed to
 * me" FOR DISPLAY — the markers query, the inbox partition, `computeApproval`
 * closing a request when its addressee answers — goes through THIS function,
 * so the looseness is uniform: a request that reaches someone's inbox by this
 * rule also closes when they decide, because both sides asked the same
 * question. The cost is that two people sharing a first name in one tenant
 * both see a request typed with that name alone; the request stays a hint,
 * and the decision record it produces is principal-stamped regardless.
 *
 * The one thing that does NOT go through here is the DECIDE-RIGHT (issue
 * #274): whether an open request lets its addressee record a decision below
 * `edit` is answered by `addresseeDecideRight` (addressee-decide-right.ts),
 * which requires a principalId — a name-only ref shows and notifies, but
 * confers nothing.
 *
 * Exported so the desktop's request picker can resolve a typed name to a
 * listed participant by the same rule (ui/approval-controls.tsx).
 */
export function nameAddressesDisplayName(name: string, displayName: string): boolean {
  const wanted = name.trim().toLowerCase();
  if (wanted === "") return false;
  const label = displayName.trim().toLowerCase();
  if (wanted === label) return true;
  if (/\s/.test(wanted)) return false;
  return label.split(/[\s@]+/).includes(wanted);
}

/**
 * `refMatchesPrincipal` against the author-stamp shape a marker write already
 * holds (`AuthorStamp.marker`), rather than a full DocPrincipal.
 *
 * A stamp with no principalId — the supplied-author agent path — becomes the
 * empty string, which is safe by construction rather than by luck: the id
 * branch only fires for a ref whose OWN principalId is non-empty, and no such
 * ref can equal "", so an id-addressed request is never answered by an
 * unidentified writer. Only the name comparison can match one, which is the
 * honest answer for an author known by name alone.
 */
export function refMatchesStamp(
  ref: PrincipalRef,
  stamp: { principalId?: string; displayName: string; aliases?: readonly string[] }
): boolean {
  return refMatchesPrincipal(ref, "me", {
    principalId: stamp.principalId ?? "",
    displayName: stamp.displayName,
    email: null,
    principalKind: "user",
    ...(stamp.aliases !== undefined ? { aliases: stamp.aliases } : {}),
  });
}

/**
 * Does `ref` name the principal an explicit-or-"me" FILTER selects? "me" is
 * exactly refMatchesPrincipal. An explicit id also matches a ref carrying any
 * of `filterPeers` — the other ids the HOST knows the same person or agent by
 * (#1176). An id-less ref never matches an explicit filter (unchanged rule).
 *
 * Used only by the marker query's FILTER (`markerMatches`). It narrows markers
 * the caller can already read and grants nothing; `refMatchesPrincipal` and
 * `refMatchesStamp` — which `computeApproval` and the web inbox rely on — are
 * deliberately untouched.
 */
export function refMatchesFilter(
  ref: PrincipalRef,
  filter: string,
  principal: MatchPrincipal,
  filterPeers?: readonly string[]
): boolean {
  if (filter === "me") return refMatchesPrincipal(ref, filter, principal);
  if (ref.principalId === undefined || ref.principalId === "") return false;
  return ref.principalId === filter || (filterPeers?.includes(ref.principalId) ?? false);
}
