// ---------------------------------------------------------------------------
// Author-stamp resolution (IDENT-002/IDENT-005), lifted from the daemon's
// docs/author-stamp.ts (CWEB-004) so both DocStore implementations attribute
// marker/save writes with ONE rule — the daemon module re-exports from here.
//
// The principal type is the seam's DocPrincipal (structurally identical to
// the daemon's LocalPrincipal): the local daemon resolves it from its
// IdentityManager, the cloud host from the verified session headers
// (CWEB-003).
// ---------------------------------------------------------------------------

import type { PrincipalKind, PrincipalRef } from "@draftmesh/contracts";
import type { DocPrincipal } from "./doc-store.js";

/** The author-related fields a client MAY supply on a marker/reply write (agent path). */
export interface AuthorInput {
  author?: string | null;        // null/empty/undefined => "not supplied"
  principalKind?: PrincipalKind;
  principalId?: string;          // optional even on the agent path
}

export interface MarkerAuthorStamp {
  author: string;                // NEVER null/empty
  principalId?: string;
  principalKind: PrincipalKind;
  /**
   * Phase 4: the person an agent author works for. Set ONLY from the host's
   * `DocPrincipal.actor` — never from the wire — and persisted on every
   * marker, reply and approval the write creates.
   */
  onBehalfOf?: PrincipalRef;
}

export interface AuthorStamp {
  marker: MarkerAuthorStamp;                       // fields to persist on the annotation/reply
  commitAuthor: { name: string; email: string };   // per-write git commit author
  /**
   * Phase 4: the per-write git committer — `<member name>
   * <memberId@draftmesh.internal>` for an agent acting for a member, which
   * version history's `delegationOf` reads back as `onBehalfOf`. Absent on
   * every other write (the store-level committer, if any, applies).
   */
  commitCommitter?: { name: string; email: string };
  usedFallback: boolean;                           // true when the principal fallback was used (for the identity.stamp.fallback tag)
}

/**
 * The per-write commit author for a principal-attributed write (fallback path).
 *
 * A real `p.email` lands here verbatim, and version history deliberately
 * reads a real email as `self-asserted` (a badge must never be manufactured
 * from one). That is right for the local daemon, whose principal IS
 * self-asserted — but the cloud host's per-request principal also carries the
 * caller's real email, so its store swaps in the verified account's
 * `<principalRowId>@draftmesh.internal` address on this path
 * (`BackendDocStore`, `sessionPrincipalId`, issue #273) rather than this
 * function learning a cloud-only case that could leak into the local shape.
 */
export function principalCommitAuthor(p: DocPrincipal): { name: string; email: string } {
  return { name: p.displayName, email: p.email ?? `local-${p.principalId}@draftmesh.local` };
}

/**
 * The principal id a personal API token's writes are stamped with. One
 * definition, because the cloud path pin must recognise a token's own markers
 * as the caller's (issue #1067) by the same id the route stamped them with.
 */
export function apiTokenStampId(tokenId: string): string {
  return `apitoken-${tokenId}`;
}

/**
 * The prefix of the local MCP door's derived agent ids (`agentIdentityFrom`,
 * packages/mcp/src/identity.ts). One definition, so the sign-off addressee
 * check (#1170) recognises them by the same spelling the door mints.
 */
export const AGENT_STAMP_ID_PREFIX = "agent-";

/**
 * Is this principal id, by its namespace alone, one that no human holds? The
 * local MCP door's `agent-…` ids and a personal API token's `apitoken-…`
 * stamp. Cloud agents are plain ULIDs and are NOT recognised here — that needs
 * the host's lookup, or the writer's own stamp (issue #1170).
 */
export function isNonHumanStampId(principalId: string): boolean {
  return principalId.startsWith(AGENT_STAMP_ID_PREFIX) || principalId.startsWith(apiTokenStampId(""));
}

/**
 * Convert a string to a DNS/email-safe slug:
 * lowercase, spaces and non-[a-z0-9.-] → "-", collapse repeats, trim leading/trailing "-".
 * Returns "agent" if the result would be empty.
 *
 * Exported (AGENT-002) so the MCP door derives its stable per-agent-name
 * principalId with the SAME rule that already shapes agent commit emails —
 * one slug vocabulary, not two.
 */
export function authorSlug(value: string): string {
  const result = value
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "");
  return result.length > 0 ? result : "agent";
}

/**
 * The author input a marker write may FORWARD to {@link resolveAuthorStamp},
 * decided from the marker's type (issue #226, verified approvals §4).
 *
 * `addMarker` used to forward the wire `author` / `principalKind` /
 * `principalId` for EVERY type, so a sign-off *request* — a marker that puts a
 * named person on the spot and sends them email — could be stamped with
 * somebody else's identity through the marker route. That is a weaker posture
 * than the approval route's, which never consults a wire author at all
 * (D5/AC7). The rule here mirrors it, with one deliberate carve-out:
 *
 *   - Any other marker type: the input passes through unchanged (the agent
 *     path, IDENT-005).
 *   - `approval_request` whose wire `principalId` IS the calling principal's
 *     own id AND whose wire `author` is absent or IS the calling principal's
 *     own display name: the input passes through. This is not a forgery — it
 *     is the caller describing itself — and it is exactly the shape the MCP
 *     shim's `request_sign_off` sends (`authorFields(identity)` alongside
 *     `agentWritePrincipal(identity)`: the same id AND the same name in both
 *     places), so the request keeps its `agent` kind badge. The name half of
 *     the test is what keeps a caller from putting SOMEONE ELSE'S display
 *     name on a request under their own id — the sign-off email prints
 *     `annotation.author`, so a free-text name is the one field a
 *     self-naming id must not be allowed to smuggle.
 *   - `approval_request` with any OTHER wire stamp — a different id, a
 *     different name, or a bare display name with no id: EMPTY input,
 *     forcing the principal fallback.
 *     Ignored, not rejected — the same ignore-don't-reject discipline
 *     `computeAddMarker` already applies to a client-sent request
 *     `contentHash`/`versionId`. An agent can still ask for sign-off; the ask
 *     is simply attributed to the credential that made it.
 *
 * Shared here so both DocStore implementations apply ONE rule; the contract
 * suite (`doc-store-contract.ts`, spec invariant 7) asserts it on each.
 */
export function markerAuthorInput(
  type: string,
  input: AuthorInput,
  principal: DocPrincipal
): AuthorInput {
  if (type !== "approval_request") return input;
  const selfId =
    typeof input.principalId === "string" &&
    input.principalId.length > 0 &&
    input.principalId === principal.principalId;
  const author = typeof input.author === "string" ? input.author.trim() : "";
  const selfName = author === "" || author === principal.displayName.trim();
  return selfId && selfName ? input : {};
}

/** Committer local parts that name DraftMesh itself, never a person (version-history's set). */
const NON_PERSON_COMMITTER_IDS: ReadonlySet<string> = new Set(["system", "sync"]);

/** A member id safe to use as an `@draftmesh.internal` local part. */
const COMMITTER_ID_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Phase 4: what an agent actor adds to a stamp — the `onBehalfOf` ref and the
 * committer that records it in history. Nothing when the principal carries no
 * agent actor, the actor names no member, or the member's name is blank.
 */
function delegationFor(principal: DocPrincipal): {
  onBehalfOf?: PrincipalRef;
  commitCommitter?: { name: string; email: string };
} {
  const member = principal.actor?.kind === "agent" ? principal.actor.onBehalfOf : undefined;
  if (member === undefined) return {};
  if (member.displayName.trim() === "" || member.principalId.trim() === "") return {};
  const onBehalfOf: PrincipalRef = { name: member.displayName, principalId: member.principalId };
  const committerOk =
    COMMITTER_ID_RE.test(member.principalId) && !NON_PERSON_COMMITTER_IDS.has(member.principalId);
  return {
    onBehalfOf,
    ...(committerOk
      ? { commitCommitter: { name: member.displayName, email: `${member.principalId}@draftmesh.internal` } }
      : {}),
  };
}

/**
 * Resolve the author stamp for a marker/reply/save write.
 * Rules (from IDENT-002):
 *  - If input.author is a NON-EMPTY string (after trim) => "supplied/agent" path:
 *      marker.author = the supplied author (verbatim, untrimmed value as given)
 *      marker.principalKind = input.principalKind ?? principal.principalKind
 *      marker.principalId = input.principalId (only if a non-empty string; else omit)
 *      commitAuthor = { name: marker.author, email: <input.principalId ? `${input.principalId}@draftmesh.agent` : `${authorSlug(marker.author)}@draftmesh.agent`> }
 *      usedFallback = false
 *  - Else (author null/undefined/empty) => "principal fallback" path:
 *      marker.author = principal.displayName
 *      marker.principalId = principal.principalId
 *      marker.principalKind = "user"
 *      commitAuthor = principalCommitAuthor(principal)
 *      usedFallback = true
 * NEVER returns marker.author === null or "" ("Unknown is never persisted").
 *
 * Phase 4: when the host marked the principal as an agent
 * (`principal.actor.kind === "agent"`), both paths stamp `principalKind:
 * "agent"` whatever the input says (an agent cannot stamp itself as a person),
 * the supplied path mints an `@draftmesh.agent` commit email, and a known
 * member adds `marker.onBehalfOf` and `commitCommitter`. Without an actor the
 * output is exactly as before.
 */
export function resolveAuthorStamp(input: AuthorInput, principal: DocPrincipal): AuthorStamp {
  const isAgentActor = principal.actor?.kind === "agent";
  const delegation = isAgentActor ? delegationFor(principal) : {};
  const suppliedAuthor = input.author;
  const isSupplied =
    typeof suppliedAuthor === "string" && suppliedAuthor.trim().length > 0;

  if (isSupplied) {
    // Non-null assertion safe: isSupplied guarantees suppliedAuthor is a non-empty string
    const authorValue = suppliedAuthor as string;
    const principalKind: PrincipalKind = isAgentActor
      ? "agent"
      : input.principalKind ?? principal.principalKind;

    const principalId =
      typeof input.principalId === "string" && input.principalId.length > 0
        ? input.principalId
        : undefined;

    const markerStamp: MarkerAuthorStamp = {
      author: authorValue,
      ...(principalId !== undefined ? { principalId } : {}),
      principalKind,
      ...(delegation.onBehalfOf !== undefined ? { onBehalfOf: delegation.onBehalfOf } : {}),
    };

    // Commit-email DOMAIN is the display-only kind hint version history reads
    // back (`derivePrincipalKind`: @draftmesh.local → "user",
    // @draftmesh.agent → "agent"). Minting it unconditionally as
    // `@draftmesh.agent` was bug 869f172a012f: EVERY supplied-author write —
    // including a plain human comment and, now, a guest comment — rendered an
    // "AI" badge in the history panel.
    //
    // Deliberately keyed on `input.principalKind` (the WIRE value), not the
    // resolved `principalKind` above. The resolved value falls back to
    // `principal.principalKind`, which is "user" for the session principal
    // behind every agent write — reading it here would flip the agent path to
    // @draftmesh.local and lose the badge that IS correct. An absent wire kind
    // therefore keeps the pre-existing @draftmesh.agent domain, byte-for-byte.
    //
    // `service_account` also stays on @draftmesh.agent: `derivePrincipalKind`
    // only round-trips "user"/"agent", so there is no domain that would carry
    // it faithfully, and "agent" is the closer of the two (non-human actor).
    // Phase 4: a host-marked agent always mints the agent domain.
    const commitEmailDomain =
      !isAgentActor && input.principalKind === "user" ? "draftmesh.local" : "draftmesh.agent";

    const commitEmail = principalId !== undefined
      ? `${principalId}@${commitEmailDomain}`
      : `${authorSlug(authorValue)}@${commitEmailDomain}`;

    return {
      marker: markerStamp,
      commitAuthor: { name: authorValue, email: commitEmail },
      ...(delegation.commitCommitter !== undefined ? { commitCommitter: delegation.commitCommitter } : {}),
      usedFallback: false,
    };
  }

  // Principal fallback path
  const markerStamp: MarkerAuthorStamp = {
    author: principal.displayName,
    principalId: principal.principalId,
    principalKind: isAgentActor ? "agent" : principal.principalKind,
    ...(delegation.onBehalfOf !== undefined ? { onBehalfOf: delegation.onBehalfOf } : {}),
  };

  return {
    marker: markerStamp,
    commitAuthor: principalCommitAuthor(principal),
    ...(delegation.commitCommitter !== undefined ? { commitCommitter: delegation.commitCommitter } : {}),
    usedFallback: true,
  };
}
