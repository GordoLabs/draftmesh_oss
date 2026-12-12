// Mentionables — the workspace's server-computed @-mention roster
// (comment-mentions spec D2/D7).
//
// Wraps GET /v1/workspaces/{ws}/mentionables, a CLOUD service: people are the
// owner + bound share grantees, groups are the tenant's, agents are the
// registry agents whose standing-grant ladder reaches the workspace. Local
// daemons answer 501 feature_unavailable — that, and every other failure,
// degrades to `null`: the composer falls back to today's marker-derived
// participants and must never block or error on this fetch.
//
// Issue #471 (share-time grantee binding D2/D3): a person may now be listed by
// their WorkOS user id (`user_…`, principalKind "user") when they are an
// in-org grantee who has never signed in — the platform treats that id as an
// alias of the principal they will become, so it is carried like any other
// id. `partial: true` says the server capped or failed some of its lookups
// and the list may be missing people; absent means false.

import type { PrincipalRef } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { MentionableGroupRef } from "./mentions";

export interface Mentionables {
  people: PrincipalRef[];
  groups: MentionableGroupRef[];
  agents: PrincipalRef[];
  /** The server capped or failed some lookups — the list may be incomplete. */
  partial: boolean;
  /**
   * Issue #645: every OTHER id a listed person's markers may be stamped
   * with → the id this roster lists them by. The cloud host knows a member by
   * two ids (#289): the roster carries the principal ROW id, a browser stamps
   * comments and decisions with the WorkOS user id. Kept beside the refs, not
   * on them — a `PrincipalRef` is what gets written into a marker, and an
   * alias list has no business there. Empty from an older server.
   */
  aliases: ReadonlyMap<string, string>;
}

export function mentionablesPath(ws: string): string {
  return `/v1/workspaces/${encodeURIComponent(ws)}/mentionables`;
}

const personAvailability = new WeakMap<PrincipalRef, { suspended: boolean; assignable: boolean }>();
export function mentionableAvailability(ref: PrincipalRef): { suspended: boolean; assignable: boolean } {
  return personAvailability.get(ref) ?? { suspended: false, assignable: true };
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

/** {name, principalId, principalKind} rows (D2 pins all three as required). */
function parsePerson(raw: unknown): PrincipalRef | null {
  if (!isRecord(raw)) return null;
  const name = raw["name"];
  const principalId = raw["principalId"];
  const principalKind = raw["principalKind"];
  if (typeof name !== "string" || name === "") return null;
  if (typeof principalId !== "string" || principalId === "") return null;
  if (principalKind !== "user" && principalKind !== "service_account" && principalKind !== "agent") {
    return null;
  }
  const ref: PrincipalRef = { name, principalId, principalKind };
  personAvailability.set(ref, { suspended: raw["suspended"] === true, assignable: raw["suspended"] !== true && raw["assignable"] !== false });
  return ref;
}

/**
 * #645: the `aliases` a person row carries — non-empty strings other than the
 * row's own id. Anything else (absent, malformed, an older server) is none.
 */
function parseAliases(raw: unknown, principalId: string): string[] {
  if (!isRecord(raw) || !Array.isArray(raw["aliases"])) return [];
  return raw["aliases"].filter(
    (a): a is string => typeof a === "string" && a !== "" && a !== principalId
  );
}

function parseGroup(raw: unknown): MentionableGroupRef | null {
  if (!isRecord(raw)) return null;
  const groupId = raw["groupId"];
  const name = raw["name"];
  const memberCount = raw["memberCount"];
  if (typeof groupId !== "string" || groupId === "") return null;
  if (typeof name !== "string" || name === "") return null;
  if (typeof memberCount !== "number" || !Number.isFinite(memberCount)) return null;
  return { groupId, name, memberCount };
}

/**
 * Parse the response body. Malformed ITEMS are skipped (a picker with one row
 * missing beats no picker); a body without the three arrays is unusable.
 */
export function parseMentionables(raw: unknown): Mentionables | null {
  if (!isRecord(raw)) return null;
  const people = raw["people"];
  const groups = raw["groups"];
  const agents = raw["agents"];
  if (!Array.isArray(people) || !Array.isArray(groups) || !Array.isArray(agents)) return null;
  const aliases = new Map<string, string>();
  const parsedPeople: PrincipalRef[] = [];
  for (const entry of people) {
    const person = parsePerson(entry);
    if (person === null || person.principalId === undefined) continue;
    parsedPeople.push(person);
    for (const alias of parseAliases(entry, person.principalId)) {
      // First listing wins — two rows cannot honestly share a user id.
      if (!aliases.has(alias)) aliases.set(alias, person.principalId);
    }
  }
  return {
    people: parsedPeople,
    groups: groups.map(parseGroup).filter((g): g is MentionableGroupRef => g !== null),
    agents: agents.map(parsePerson).filter((p): p is PrincipalRef => p !== null),
    // Anything but a literal `true` reads as complete: an older server sends
    // no flag, and a malformed one is not evidence of a gap.
    partial: raw["partial"] === true,
    aliases,
  };
}

/** Null on ANY failure — 501, non-200, malformed body, abort, transport. */
export async function fetchMentionables(
  request: DaemonRequest,
  ws: string,
  signal: AbortSignal
): Promise<Mentionables | null> {
  try {
    const res = await request(mentionablesPath(ws), { signal });
    if (!res.ok) return null;
    return parseMentionables(await res.json());
  } catch {
    return null;
  }
}
