// ---------------------------------------------------------------------------
// "What is waiting on me?" for an agent (or a person's assistant) — the pure
// partition behind the MCP `read_inbox` tool (spec
// specs/agent-inbox-on-mcp-design.md, unit I1).
//
// BROWSER-SAFE BY CONTRACT, like ./principal-match.ts: types and pure code
// only, so the web inbox can adopt this partition without pulling a `node:*`
// builtin into the bundle.
//
// The rules are the web partition's (apps/web/src/mobile/inbox-partition.ts)
// `assigned`, `mentioned` and `replied`, including its last-activity gate,
// plus `answered`:
//
//   assigned   an OPEN marker whose `assignedTo` names you BY ID (the door's
//              own addressee rule, `refNamesCaller`: a name-only assignee is
//              refused `not_addressee`, so it is never "yours"). A reply does
//              not clear it — assignment wins.
//   mentioned  an OPEN marker whose envelope or a reply mentions you, and
//              whose last record is not yours.
//   replied    an OPEN marker you wrote, whose last reply is someone else's.
//   answered   a RESOLVED question you asked, whose last reply (the answer)
//              is someone else's.
//
// One row per marker. `assigned` wins; otherwise the row describes the NEWEST
// record in the thread (the last reply, or the marker itself): `mentioned`
// when that record mentions you, `replied` when the thread is yours, and
// `mentioned` again when you were mentioned earlier in it. Approval decision
// records are never rows; a sign-off request is a row only as `assigned`.
//
// "You" is a `MatchPrincipal`: the caller's id, every other id the HOST knows
// the caller by (`aliases` — host-vouched, never anything a client sent), and
// the display name the name-only MENTION fallback reads (the parity rule of
// `query_markers mentions:"me"`). AUTHORSHIP is by id only: a record's
// `author` name is typed text, so an id-less record is never yours.
//
// Delivery (what changed since a caller's last read) is NOT decided here:
// record timestamps are document bytes anyone can write. The tool decides it
// from the version store (packages/mcp/src/inbox.ts); this module only says
// what is waiting and gives each marker a state fingerprint to compare.
// ---------------------------------------------------------------------------

import type { Annotation, MarkerReply, PrincipalRef } from "@draftmesh/contracts";
import { refNamesCaller } from "./addressee-decide-right.js";
import { refMatchesStamp } from "./principal-match.js";
import type { MatchPrincipal } from "./principal-match.js";

export type AgentInboxReason = "assigned" | "mentioned" | "replied" | "answered";

/** Without `since`, an answer stamped longer ago than this has aged out of the inbox. */
export const AGENT_INBOX_ANSWERED_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/** One `{ docPath, marker }` row of a sweep (open markers and resolved questions). */
export interface AgentInboxSource {
  docPath: string;
  marker: Annotation;
}

/** The record a row is about: the marker itself, or one of its replies. */
export interface AgentInboxSubject {
  author: string | null;
  principalKind?: string;
  /** The record's own text: a reply's text, or the marker's prompt / comment / note. */
  text: string;
  /** Raw index into `marker.replies`; absent when the row is about the marker. */
  replyIndex?: number;
}

export interface AgentInboxRow {
  docPath: string;
  marker: Annotation;
  reason: AgentInboxReason;
  /** The subject record's timestamp, epoch ms (0 when it carries none or a malformed one). */
  at: number;
  subject: AgentInboxSubject;
}

export interface AgentInboxOptions {
  /** The service clock, epoch ms: with `answerWindow`, answers older than 14 days are left out. */
  now: number;
  /** Apply the 14-day window to `answered` rows (a read with no `since`). */
  answerWindow?: boolean;
}

function parseAt(timestamp: unknown): number {
  if (typeof timestamp !== "string") return 0;
  const ms = Date.parse(timestamp);
  return Number.isNaN(ms) ? 0 : ms;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** Replies arrive through a pass-through parse: non-objects are skipped, never renumbered. */
function wellFormedReplies(marker: Annotation): Array<{ index: number; reply: MarkerReply }> {
  const replies = marker.replies as unknown;
  if (!Array.isArray(replies)) return [];
  const out: Array<{ index: number; reply: MarkerReply }> = [];
  replies.forEach((reply: unknown, index) => {
    if (isObject(reply)) out.push({ index, reply: reply as unknown as MarkerReply });
  });
  return out;
}

/**
 * Does `ref` name `self`? Group refs never do (a group is not a principal; a
 * group named like the caller must not read as the caller), and a malformed
 * ref never does.
 */
function refIsSelf(ref: unknown, self: MatchPrincipal): boolean {
  if (!isObject(ref)) return false;
  if (typeof ref["groupId"] === "string" && ref["groupId"] !== "") return false;
  return refMatchesStamp(ref as unknown as PrincipalRef, {
    principalId: self.principalId,
    displayName: self.displayName,
    ...(self.aliases !== undefined ? { aliases: self.aliases } : {}),
  });
}

/**
 * Is this record (a marker or a reply) the caller's own? BY ID ONLY, against
 * the caller's host-vouched ids: an `author` name is typed text, and an
 * id-less record matching a display name would hand one person's thread to
 * everyone whose name shares a word with it.
 */
function authorIsSelf(record: { principalId?: unknown }, self: MatchPrincipal): boolean {
  const id = record.principalId;
  if (typeof id !== "string" || id === "") return false;
  return id === self.principalId || (self.aliases?.includes(id) ?? false);
}

function mentionsSelf(mentions: unknown, self: MatchPrincipal): boolean {
  return Array.isArray(mentions) && mentions.some((ref: unknown) => refIsSelf(ref, self));
}

/** The marker's own words, by type, read defensively off a pass-through payload. */
export function markerText(marker: Annotation): string {
  const payload = marker.payload as unknown;
  if (!isObject(payload)) return "";
  const pick = (key: string): string | undefined => (typeof payload[key] === "string" ? (payload[key] as string) : undefined);
  switch (marker.type as string) {
    case "question":
      return pick("prompt") ?? "";
    case "suggestion":
      return pick("text") ?? pick("replacement") ?? "";
    case "approval_request":
      return pick("note") ?? "";
    default:
      return pick("text") ?? pick("free") ?? "";
  }
}

function markerSubject(marker: Annotation): AgentInboxSubject {
  return {
    author: typeof marker.author === "string" ? marker.author : null,
    ...(typeof marker.principalKind === "string" ? { principalKind: marker.principalKind } : {}),
    text: markerText(marker),
  };
}

function replySubject(entry: { index: number; reply: MarkerReply }): AgentInboxSubject {
  const { reply } = entry;
  return {
    author: typeof reply.author === "string" ? reply.author : null,
    ...(typeof reply.principalKind === "string" ? { principalKind: reply.principalKind } : {}),
    text: typeof reply.text === "string" ? reply.text : "",
    replyIndex: entry.index,
  };
}

/** Types a thread can be addressed in by mention or reply (never a decision record). */
const THREAD_TYPES = new Set<string>(["comment", "question", "answer", "suggestion"]);

/** The reason this marker is waiting on `self`, or null. No time rules here. */
function classify(
  marker: Annotation,
  self: MatchPrincipal
): { reason: AgentInboxReason; subject: AgentInboxSubject; at: number } | null {
  const type = marker.type as string;
  if (type === "approval") return null;
  const replies = wellFormedReplies(marker);
  const last = replies.length > 0 ? replies[replies.length - 1]! : null;
  const subjectOf = (entry: { index: number; reply: MarkerReply } | null) =>
    entry === null
      ? { subject: markerSubject(marker), at: parseAt(marker.timestamp) }
      : { subject: replySubject(entry), at: parseAt(entry.reply.timestamp) };

  if (marker.status === "open") {
    if (type !== "approval_request" && !THREAD_TYPES.has(type)) return null;
    // Assignment wins, before the last-activity gate: saying something is not
    // doing what was asked. The row describes the newest record that is not
    // mine (my own reply is not news to me), else the marker.
    if (refNamesCaller(marker.assignedTo, { principalId: self.principalId, ...(self.aliases !== undefined ? { aliases: self.aliases } : {}) })) {
      let newest: { index: number; reply: MarkerReply } | null = null;
      for (let i = replies.length - 1; i >= 0; i -= 1) {
        if (!authorIsSelf(replies[i]!.reply, self)) {
          newest = replies[i]!;
          break;
        }
      }
      return { reason: "assigned", ...subjectOf(newest) };
    }
    if (type === "approval_request") return null;
    const lastRecord = last !== null ? last.reply : marker;
    if (authorIsSelf(lastRecord, self)) return null;
    // The row is about the NEWEST record (someone else's, by the gate above).
    if (mentionsSelf(lastRecord.mentions, self)) return { reason: "mentioned", ...subjectOf(last) };
    if (last !== null && authorIsSelf(marker, self)) return { reason: "replied", ...subjectOf(last) };
    const mentionedEarlier =
      mentionsSelf(marker.mentions, self) || replies.some((entry) => mentionsSelf(entry.reply.mentions, self));
    if (mentionedEarlier) return { reason: "mentioned", ...subjectOf(last) };
    return null;
  }

  if (marker.status === "resolved" && type === "question") {
    if (last === null || !authorIsSelf(marker, self) || authorIsSelf(last.reply, self)) return null;
    return { reason: "answered", ...subjectOf(last) };
  }
  return null;
}

/**
 * A marker's thread state, for "did this change since version V?": every
 * field the partition or a row reads, in a fixed order — never the
 * response-only stamps a read adds (`orphaned`, `contextChanged`, …) and
 * never the byte offset, which moves when unrelated prose does.
 */
export function agentInboxMarkerState(marker: Annotation): string {
  const m = marker as unknown as Record<string, unknown>;
  return canonicalJson([
    m["type"], m["status"], m["author"], m["principalId"], m["principalKind"], m["timestamp"],
    m["anchor"], m["assignedTo"], m["mentions"], m["replies"], storedPayload(m["type"], m["payload"]),
  ]);
}

/**
 * The payload as the document's BYTES carry it, less what a host rewrites on
 * the way out: the cloud read path canonicalises a legacy git oid in an
 * approval or sign-off request's `payload.versionId` to a commit id (wave C
 * D11, `canonicalApprovalVersionIds`), so a live read and a past version's
 * raw bytes disagree there forever. Audit-only for both types, and any real
 * change to a request moves other fields (status, assignee, replies).
 */
function storedPayload(type: unknown, payload: unknown): unknown {
  if ((type !== "approval_request" && type !== "approval") || payload === null || typeof payload !== "object") return payload;
  const { versionId: _hostRewritten, ...rest } = payload as Record<string, unknown>;
  return rest;
}

/** JSON with every object's keys sorted, so two parses of the same bytes, or a re-serialized envelope, compare equal. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Newest first; ties by path, then marker id, so the order is total and stable. */
export function compareAgentInboxRows(
  a: { at: number; docPath: string; marker: { id: string } },
  b: { at: number; docPath: string; marker: { id: string } }
): number {
  if (a.at !== b.at) return b.at - a.at;
  if (a.docPath !== b.docPath) return a.docPath < b.docPath ? -1 : 1;
  const ai = String(a.marker.id);
  const bi = String(b.marker.id);
  return ai < bi ? -1 : ai > bi ? 1 : 0;
}

/**
 * The rows waiting on `self`, newest first by the subject record's stamp.
 * Pure: no I/O, no clock of its own. With `answerWindow` (a read with no
 * `since`), answers stamped more than 14 days before `now` are left out.
 */
export function partitionAgentInbox(
  sources: readonly AgentInboxSource[],
  self: MatchPrincipal,
  opts: AgentInboxOptions
): AgentInboxRow[] {
  const out: AgentInboxRow[] = [];
  for (const { docPath, marker } of sources) {
    if (!isObject(marker)) continue;
    const hit = classify(marker, self);
    if (hit === null) continue;
    if (opts.answerWindow === true && hit.reason === "answered" && hit.at < opts.now - AGENT_INBOX_ANSWERED_WINDOW_MS) {
      continue;
    }
    out.push({ docPath, marker, reason: hit.reason, at: hit.at, subject: hit.subject });
  }
  out.sort(compareAgentInboxRows);
  return out;
}
