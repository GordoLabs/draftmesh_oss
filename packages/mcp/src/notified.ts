// ---------------------------------------------------------------------------
// `notified: […]` on the MCP door's marker writes (issue #1167, plan D8).
//
// `unresolvedMentions` (mentions.ts) tells an agent who did NOT hear about a
// write. This is the other half: the people who will see it in DraftMesh —
// Home, the bell and the phone inbox. It is computed from the marker the store
// wrote, filtered through the door's own roster, so it never names someone the
// door cannot vouch for:
//
//   - only principals in `roster.people` are listed (a principal with no access
//     to the document is absent from the roster, so absent here);
//   - agents, the acting agent itself, groups and name-only refs never are;
//   - one entry per principal, the strongest reason winning
//     (assignee > mentioned > thread_author).
//
// The claim is in-app only. Email is decided by the host after the write, and
// this door cannot see that decision — `NOTIFIED_NOTE` says so.
// ---------------------------------------------------------------------------

import type { McpMentionableRoster } from "./surface.js";

export interface NotifiedEntry {
  name: string;
  principalId: string;
  as: "assignee" | "mentioned" | "thread_author";
}

export const NOTIFIED_NOTE =
  "These people will see this in DraftMesh (Home, the bell and the phone inbox). " +
  "Email, where this host sends it, is decided after the write and is not reported here.";

type Candidate = { name: string; principalId: string; as: NotifiedEntry["as"] };

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A principal-carrying, non-group ref, read defensively. */
function principalRef(value: unknown): { name: string; principalId: string } | null {
  const ref = record(value);
  if (ref === null) return null;
  const principalId = ref.principalId;
  if (typeof principalId !== "string" || principalId === "") return null;
  if (typeof ref.groupId === "string" && ref.groupId !== "") return null;
  const name = typeof ref.name === "string" ? ref.name : "";
  return { name, principalId };
}

function mentionCandidates(value: unknown): Candidate[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((m: unknown) => {
    const ref = principalRef(m);
    return ref === null ? [] : [{ ...ref, as: "mentioned" as const }];
  });
}

/** The marker's root author, when it carries a principal id. */
function rootAuthor(marker: Record<string, unknown>): Candidate[] {
  const principalId = marker.principalId;
  if (typeof principalId !== "string" || principalId === "") return [];
  const name = typeof marker.author === "string" ? marker.author : "";
  return [{ name, principalId, as: "thread_author" }];
}

/**
 * The marker types whose open lane has a `replied` arm in the web inbox
 * partition (`apps/web/src/mobile/inbox-partition.ts`): the comment lane
 * (comment, legacy answer) and the question lane.
 */
const REPLIED_LANE_TYPES = new Set(["comment", "answer", "question"]);

/** Lanes that admit an assignee AND a mentioned person (envelope or reply). */
const MENTION_LANE_TYPES = new Set(["comment", "answer", "question", "suggestion"]);

/**
 * Who a write could have reached, before the roster has its say. Reads
 * `written.marker` defensively: the value crossed a host seam.
 *
 * It MIRRORS THE WEB INBOX PARTITION over the marker as written — its `type`
 * and its post-write `status` — so it never names someone no row will appear
 * for. The sweep reads open markers, plus resolved questions for the
 * "answered" Updates row (7 days):
 *
 *   - add: an approval_request reaches only its assignee (the approval lane
 *     admits nobody else); comment, answer, question and suggestion reach the
 *     assignee and the mentioned; any other type, nobody.
 *   - reply, OPEN marker: the reply's mentions on any mention lane; the root
 *     author only where the lane has `replied` (comment, answer, question —
 *     never a suggestion); an approval_request, nobody.
 *   - reply, RESOLVED question: the root author only (the answered row);
 *     mentions reach nobody. Any other resolved or non-open marker: nobody.
 *   - answer: the asker, through the answered row.
 */
export function notifiedCandidates(input: {
  written: unknown;
  tool: "add" | "reply" | "answer";
}): Candidate[] {
  const marker = record(record(input.written)?.marker);
  if (marker === null) return [];
  const type = typeof marker.type === "string" ? marker.type : "";
  const status = typeof marker.status === "string" ? marker.status : "";
  switch (input.tool) {
    case "add": {
      const assignee = principalRef(marker.assignedTo);
      const assigned = assignee === null ? [] : [{ ...assignee, as: "assignee" as const }];
      if (type === "approval_request") return assigned;
      if (!MENTION_LANE_TYPES.has(type)) return [];
      return [...assigned, ...mentionCandidates(marker.mentions)];
    }
    case "reply": {
      if (status === "resolved") return type === "question" ? rootAuthor(marker) : [];
      if (status !== "open" || !MENTION_LANE_TYPES.has(type)) return [];
      const replies: unknown[] = Array.isArray(marker.replies) ? marker.replies : [];
      const last = record(replies[replies.length - 1]);
      return [
        ...(last === null ? [] : mentionCandidates(last.mentions)),
        ...(REPLIED_LANE_TYPES.has(type) ? rootAuthor(marker) : []),
      ];
    }
    case "answer":
      return type === "question" ? rootAuthor(marker) : [];
  }
}

const RANK: Record<NotifiedEntry["as"], number> = { assignee: 0, mentioned: 1, thread_author: 2 };

/** Filter candidates through the door's roster; dedupe by the strongest reason. */
export function notifiedFor(
  candidates: readonly Candidate[],
  opts: { actorPrincipalId: string | undefined; roster: McpMentionableRoster }
): NotifiedEntry[] {
  const people = new Map(opts.roster.people.map((p) => [p.principalId, p.name] as const));
  const agents = new Set((opts.roster.agents ?? []).map((a) => a.principalId));
  const out: NotifiedEntry[] = [];
  for (const c of candidates) {
    const name = people.get(c.principalId);
    if (name === undefined) continue;
    if (agents.has(c.principalId)) continue;
    if (opts.actorPrincipalId !== undefined && c.principalId === opts.actorPrincipalId) continue;
    const at = out.findIndex((e) => e.principalId === c.principalId);
    const existing = out[at];
    if (existing === undefined) {
      out.push({ name, principalId: c.principalId, as: c.as });
    } else if (RANK[c.as] < RANK[existing.as]) {
      out[at] = { name, principalId: c.principalId, as: c.as };
    }
  }
  return out;
}

/** Add `notified` + its note to an object value; `null` leaves it unchanged. */
export function withNotified<T>(value: T, entries: NotifiedEntry[] | null): T {
  if (entries === null) return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return { ...value, notified: entries, notifiedNote: NOTIFIED_NOTE };
}
