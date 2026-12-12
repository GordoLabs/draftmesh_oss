// ---------------------------------------------------------------------------
// `read_inbox` (specs/agent-inbox-on-mcp-design.md, unit I2): what is waiting
// on THIS credential, across the scopes its posture states.
//
// Read-only and stateless: it writes no marker, no read state and no audit
// row, and keeps nothing between calls — the cursor and the `asOf` token carry
// everything. Every scope is resolved through the door's own resolver at the
// read rung (a workspace sweep exactly as `query_markers` resolves it, one
// document exactly as `read_doc` does), so the tool adds no reach; a refused
// scope contributes nothing and is not reported. The partition that decides
// which markers are the caller's is the engine's (`partitionAgentInbox`).
//
// DELIVERY IS JUDGED BY THE VERSION STORE, NEVER BY A RECORD'S TIMESTAMP.
// Marker and reply stamps are document bytes (client- or hand-written) and do
// not move when a marker is reassigned or reopened. So `asOf` is an opaque
// token holding, per scope that had something waiting, a WATERMARK: a
// workspace version no newer than anything that scope's read enumerated or
// read (the sweep's pinned HEAD, or a HEAD read before the marker-index
// candidate query; never a later document read's). Passed back as `since`, a
// row is delivered again exactly when its marker's thread state differs
// between that version and now — one blob read of the document at that
// version (`readVersion`), compared marker by marker (`agentInboxMarkerState`).
// That covers a reassign, a reopen, a new reply, an edited text and a commit
// that lands during or after the read, and ignores future-dated stamps.
//
// A watermark ADVANCES only when a scope's read was complete (no failed sweep,
// no skipped document) and every row it had to deliver was delivered; a scope
// that is not, keeps the caller's previous watermark (or none). A scope with
// no watermark delivers everything waiting. Delivery is AT LEAST ONCE: a
// thread that changed in any way is delivered again, and a client treats a
// repeated `markerId` as an update.
//
// A poll that does not follow `nextCursor` still reaches every scope: the
// token remembers where the call stopped, and the next poll starts there.
//
// Bounded per call (the dev host's sweep-stall alerts, #1642): at most
// INBOX_MAX_WORKSPACE_SWEEPS workspaces swept, INBOX_MAX_DOC_READS single
// documents read and INBOX_MAX_VERSION_READS past versions read, inside
// INBOX_BUDGET_MS — the first scope of a call included, as long as the call
// has examined at least one row, so a page always makes progress. When
// scopes remain, `nextCursor` is non-null even when the page is short or
// empty. Each workspace scope is the existing marker sweep, twice (open
// markers, then resolved questions), which reads through the marker index
// where the host has one and otherwise caches parsed markers by content
// address (#506) and yields every 15 ms (#1642).
// ---------------------------------------------------------------------------

import { createHash } from "node:crypto";
import type { Annotation } from "@draftmesh/contracts";
import { docFormatForPath, parseMarkers, supportsMarkers } from "@draftmesh/contracts";
import type { DocResult, DocStore, MarkersQueryParams } from "@draftmesh/engine/docs/doc-store";
import { agentInboxMarkerState, AGENT_INBOX_ANSWERED_WINDOW_MS, partitionAgentInbox } from "@draftmesh/engine/docs/agent-inbox";
import type { AgentInboxReason, AgentInboxRow, AgentInboxSource } from "@draftmesh/engine/docs/agent-inbox";
import type { MatchPrincipal } from "@draftmesh/engine/docs/principal-match";
import { increment } from "@draftmesh/platform/obs/metrics";
import type { DocPrincipal, McpInboxScope, McpInboxScopes } from "./surface.js";

export const INBOX_MAX_WORKSPACE_SWEEPS = 10;
export const INBOX_MAX_DOC_READS = 50;
export const INBOX_MAX_VERSION_READS = 50;
export const INBOX_BUDGET_MS = 10_000;
export const INBOX_TEXT_MAX = 500;
export const INBOX_QUOTE_MAX = 160;
/** Watermarks one token may carry; beyond it a scope simply delivers again. */
export const INBOX_MAX_WATERMARKS = 1_000;

// ---------------------------------------------------------------------------
// The token. `i1.<rotation>.<groups>`: `rotation` is the scope hash the next
// poll starts at (empty: the beginning); `groups` is `version:hash+hash…`
// joined by `,`, one group per distinct version (a workspace's doc scopes
// read together share one). A scope is named by a 12-character hash of its
// key, which the server maps back against the scopes the credential states
// now — a hash outside them names nothing. Fixed-size names make the token's
// length bounded by construction: the encoder never emits more than
// INBOX_MAX_WATERMARKS entries nor more than MAX_TOKEN_CHARS characters, and
// the decoder accepts anything within those bounds, so a token the server
// issues is always one it accepts.
// ---------------------------------------------------------------------------

const HASH_CHARS = 12;
const HASH = /^[A-Za-z0-9_-]{12}$/;
/** What a watermark may be: the store's opaque version id, in token-safe characters. */
const VERSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** In a cursor only: a scope visited and complete with nothing waiting. */
const VISITED = "!";
/** INBOX_MAX_WATERMARKS groups of the longest version and one hash, plus the header. */
const MAX_MARKS_CHARS = INBOX_MAX_WATERMARKS * (128 + 1 + HASH_CHARS + 1) + 64;
const MAX_TOKEN_CHARS = MAX_MARKS_CHARS;
const MAX_WS_CHARS = 128;
const MAX_PATH_CHARS = 1_024;
const MAX_ID_CHARS = 512;
/** Date's own range, epoch ms. */
const MAX_EPOCH_MS = 8.64e15;
const MAX_CURSOR_HEAD_CHARS = 4_096;

export interface InboxItem {
  ws: string;
  path: string;
  markerId: string;
  type: string;
  reason: AgentInboxReason;
  at: string;
  from: { name: string; principalKind?: string };
  text: string;
  quote?: string;
  versionId?: string;
  /** #1086: the owning tenant of a workspace someone else shared with the caller; its text is their data. */
  ownerTenantId?: string;
  uiUrl?: string;
}

export interface InboxPage {
  items: InboxItem[];
  nextCursor: string | null;
  /** Opaque: pass it back as `since`. */
  asOf: string;
}

export interface InboxArgs {
  workspaceId?: string;
  since?: string;
  limit?: number;
  cursor?: string;
}

export interface InboxDeps {
  scopes: () => Promise<DocResult<McpInboxScopes>>;
  /** The workspace-grained resolve `query_markers` uses (the per-workspace map gate included). */
  resolveWorkspace: (workspaceId: string) => Promise<DocResult<DocStore>>;
  /** The document-grained resolve `read_doc` uses. */
  resolveDocument: (workspaceId: string, docPath: string) => Promise<DocResult<DocStore>>;
  /** The calling principal (`principal()`), as `query_markers` reads "me". */
  principal: DocPrincipal;
  /**
   * Ids the door itself stamps on this caller's own writes, when the HOST
   * vouched for them (an authenticated agent identity) — never a declared name.
   */
  writeStampIds: readonly string[];
  uiUrl: (ws: string, docPath: string, markerId: string) => string | undefined;
  defaultLimit: number;
  /** Injectable for tests. */
  now?: () => number;
  budget?: { workspaces?: number; docReads?: number; versionReads?: number; ms?: number };
}

/** scope hash → watermark version (or VISITED, in a cursor). */
type Marks = Map<string, string>;

interface InboxToken {
  /** The scope hash the next poll starts at, or null for the beginning. */
  rotation: string | null;
  marks: Marks;
}

/** The cursor's head (base64url JSON); its marks ride after a `~`. */
interface InboxCursorHead {
  v: 3;
  /** The scope (hash) to resume at. */
  s: string;
  /** The last row examined in that scope: [at, path, markerId]; null = from its start. */
  k: [number, string, string] | null;
  /** A digest of the `since` and the `workspaceId` the cursor was issued for. */
  q: string;
  w: string | null;
  /** The version scope `s` was first read at, when a page ended inside it (its watermark once complete). */
  p: string | null;
  /** The scope hash this traversal started at (the rotation). */
  o: string | null;
}

interface InboxCursor extends InboxCursorHead {
  /** Watermarks of the scopes this traversal has completed (VISITED: nothing waiting). */
  marks: Marks;
}

const badRequest = (detail: string): DocResult<never> => ({ ok: false, error: { code: "bad_request", detail } });

function scopeKey(scope: McpInboxScope): string {
  return `${scope.workspaceId}\u0000${scope.docPath ?? ""}`;
}

export function scopeHash(scope: McpInboxScope): string {
  return createHash("sha256").update(scopeKey(scope), "utf8").digest("base64url").slice(0, HASH_CHARS);
}

/** `version:hash+hash,…`, grouped by version, at most INBOX_MAX_WATERMARKS entries. */
function encodeMarks(marks: Marks): string {
  const groups = new Map<string, string[]>();
  let count = 0;
  for (const [hash, version] of marks) {
    if (count >= INBOX_MAX_WATERMARKS) break;
    const group = groups.get(version);
    if (group === undefined) groups.set(version, [hash]);
    else group.push(hash);
    count += 1;
  }
  return [...groups.entries()].map(([version, hashes]) => `${version}:${hashes.join("+")}`).join(",");
}

function parseMarks(raw: string, allowVisited: boolean): Marks | null {
  if (raw.length > MAX_MARKS_CHARS) return null;
  const marks: Marks = new Map();
  if (raw === "") return marks;
  for (const group of raw.split(",")) {
    const colon = group.indexOf(":");
    if (colon < 0) return null;
    const version = group.slice(0, colon);
    if (!(VERSION_ID.test(version) || (allowVisited && version === VISITED))) return null;
    for (const hash of group.slice(colon + 1).split("+")) {
      if (!HASH.test(hash)) return null;
      marks.set(hash, version);
      if (marks.size > INBOX_MAX_WATERMARKS) return null;
    }
  }
  return marks;
}

function encodeToken(token: InboxToken): string {
  return `i1.${token.rotation ?? ""}.${encodeMarks(token.marks)}`;
}

/** `since`: an `asOf` this tool returned. */
function decodeSince(raw: string): InboxToken | null {
  if (raw.length > MAX_TOKEN_CHARS + 20) return null;
  const first = raw.indexOf(".");
  const second = raw.indexOf(".", first + 1);
  if (first < 0 || second < 0 || raw.slice(0, first) !== "i1") return null;
  const rotation = raw.slice(first + 1, second);
  if (rotation !== "" && !HASH.test(rotation)) return null;
  const marks = parseMarks(raw.slice(second + 1), false);
  return marks === null ? null : { rotation: rotation === "" ? null : rotation, marks };
}

function encodeCursor(cursor: InboxCursor): string {
  const { marks, ...head } = cursor;
  return `${Buffer.from(JSON.stringify(head satisfies InboxCursorHead), "utf8").toString("base64url")}~${encodeMarks(marks)}`;
}

function decodeCursor(raw: string): InboxCursor | null {
  const tilde = raw.indexOf("~");
  if (tilde < 0 || tilde > MAX_CURSOR_HEAD_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw.slice(0, tilde), "base64url").toString("utf8")) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const c = parsed as Record<string, unknown>;
  if (c["v"] !== 3 || Object.keys(c).length !== 7) return null;
  if (typeof c["s"] !== "string" || !HASH.test(c["s"])) return null;
  if (c["o"] !== null && (typeof c["o"] !== "string" || !HASH.test(c["o"]))) return null;
  if (typeof c["q"] !== "string" || c["q"].length > 64) return null;
  if (c["w"] !== null && (typeof c["w"] !== "string" || c["w"].length === 0 || c["w"].length > MAX_WS_CHARS)) return null;
  if (c["p"] !== null && (typeof c["p"] !== "string" || !VERSION_ID.test(c["p"]))) return null;
  const k = c["k"];
  if (k !== null) {
    if (!Array.isArray(k) || k.length !== 3) return null;
    const [at, path, id] = k as unknown[];
    if (typeof at !== "number" || !Number.isFinite(at) || Math.abs(at) > MAX_EPOCH_MS) return null;
    if (typeof path !== "string" || path.length > MAX_PATH_CHARS) return null;
    if (typeof id !== "string" || id.length > MAX_ID_CHARS) return null;
  }
  const marks = parseMarks(raw.slice(tilde + 1), true);
  if (marks === null) return null;
  return { ...(c as unknown as InboxCursorHead), marks };
}

function digest(value: string | undefined): string {
  return value === undefined ? "" : createHash("sha256").update(value, "utf8").digest("base64url").slice(0, 22);
}

/** Cut at `max` UTF-16 units without splitting a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Is `row` strictly after the cursor's last row, in the newest-first order? */
function afterKey(row: { at: number; docPath: string; markerId: string }, k: [number, string, string]): boolean {
  if (row.at !== k[0]) return row.at < k[0];
  if (row.docPath !== k[1]) return row.docPath > k[1];
  return row.markerId > k[2];
}

/** What one scope's read produced. */
interface Collected {
  sources: AgentInboxSource[];
  store: DocStore | null;
  /** The watermark this read may record: never newer than what it enumerated or read. */
  versionId?: string;
  /** False when a sweep failed, a document was skipped, or the scope was refused: the watermark must not advance. */
  complete: boolean;
  /** Per source: the version its sweep named (a reply base). */
  versions: Map<Annotation, string>;
}

export async function readInboxPage(args: InboxArgs, deps: InboxDeps): Promise<DocResult<InboxPage>> {
  const now = deps.now ?? Date.now;
  const started = now();
  const maxWorkspaces = deps.budget?.workspaces ?? INBOX_MAX_WORKSPACE_SWEEPS;
  const maxDocReads = deps.budget?.docReads ?? INBOX_MAX_DOC_READS;
  const maxVersionReads = deps.budget?.versionReads ?? INBOX_MAX_VERSION_READS;
  const budgetMs = deps.budget?.ms ?? INBOX_BUDGET_MS;
  const limit = args.limit ?? deps.defaultLimit;
  const overBudget = (): boolean => now() - started >= budgetMs;

  let since: InboxToken | null = null;
  if (args.since !== undefined) {
    since = decodeSince(args.since);
    if (since === null) return badRequest("since must be an asOf an earlier read_inbox returned, unchanged.");
  }
  let cursor: InboxCursor | null = null;
  if (args.cursor !== undefined) {
    cursor = decodeCursor(args.cursor);
    if (cursor === null) return badRequest("Unknown cursor: pass a nextCursor read_inbox returned, unchanged.");
    if (cursor.q !== digest(args.since) || cursor.w !== (args.workspaceId ?? null)) {
      return badRequest("This cursor was issued for a different since or workspaceId; repeat those with it.");
    }
  }
  // Watermarks of the scopes this traversal has completed.
  const recorded: Marks = new Map(cursor?.marks ?? []);

  const stated = await deps.scopes();
  if (!stated.ok) return stated;

  // "You": the caller under every id the host knows them by, plus the id the
  // door stamps on their own writes (so their own replies count as theirs).
  const ids = new Set<string>([...(stated.value.aliases ?? []), ...deps.writeStampIds]);
  ids.delete(deps.principal.principalId);
  ids.delete("");
  const self: MatchPrincipal = ids.size > 0 ? { ...deps.principal, aliases: [...ids] } : deps.principal;

  // Every scope the credential states now (a document in a workspace swept
  // whole is already in the sweep), named by hash; ordered by hash, rotated
  // to start where the last poll stopped.
  const sweptWhole = new Set(stated.value.scopes.filter((scope) => scope.docPath === undefined).map((scope) => scope.workspaceId));
  const allHashes = new Set<string>();
  const byHash = new Map<string, McpInboxScope>();
  for (const scope of stated.value.scopes) {
    if (scope.docPath !== undefined && sweptWhole.has(scope.workspaceId)) continue;
    const hash = scopeHash(scope);
    allHashes.add(hash);
    if (args.workspaceId !== undefined && scope.workspaceId !== args.workspaceId) continue;
    byHash.set(hash, scope);
  }
  const origin = cursor !== null ? cursor.o : since?.rotation ?? null;
  const rank = (hash: string): [number, string] => [origin !== null && hash < origin ? 1 : 0, hash];
  const before = (a: string, b: string): boolean => {
    const [ra, ha] = rank(a);
    const [rb, hb] = rank(b);
    return ra !== rb ? ra < rb : ha < hb;
  };
  const scopes = [...byHash.entries()].sort(([a], [b]) => (a === b ? 0 : before(a, b) ? -1 : 1));
  let index = cursor === null ? 0 : scopes.findIndex(([hash]) => !before(hash, cursor!.s));
  if (index < 0) index = scopes.length;

  const items: InboxItem[] = [];
  let sweeps = 0;
  let docReads = 0;
  let versionReads = 0;
  let processed = 0;
  /** Rows examined (delivered, or unchanged since the caller's watermark) in this call. */
  let examined = 0;
  let next: { s: string; k: InboxCursorHead["k"]; p: string | null } | null = null;

  // The budget may stop a sweep in progress, but never the first scope of a
  // call: that one always finishes reading, so a slow workspace cannot pin a
  // cursor. Its rows are bounded below like any other's.
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), Math.max(0, budgetMs - (now() - started)));
  try {
    for (; index < scopes.length; index += 1) {
      const [hash, scope] = scopes[index]!;
      const resuming = cursor !== null && hash === cursor.s;
      const resumeKey = resuming ? cursor!.k : null;
      const pending = resuming ? cursor!.p : null;
      const isDoc = scope.docPath !== undefined;
      if (
        processed > 0 &&
        (overBudget() ||
          versionReads >= maxVersionReads ||
          (isDoc ? docReads >= maxDocReads : sweeps >= maxWorkspaces))
      ) {
        next = { s: hash, k: resumeKey, p: pending };
        break;
      }
      const signal = processed > 0 ? deadline.signal : undefined;
      processed += 1;
      const collected = isDoc
        ? (docReads += 1, await readDocumentScope(scope.workspaceId, scope.docPath!, deps))
        : (sweeps += 1, await sweepWorkspaceScope(scope.workspaceId, deps, signal));
      if (collected === "aborted") {
        next = { s: hash, k: resumeKey, p: pending };
        break;
      }

      // Everything waiting here, unfiltered: what the watermark is recorded for.
      const waiting = partitionAgentInbox(collected.sources, self, { now: started });
      const readAt = pending ?? collected.versionId ?? null;

      const watermark = since?.marks.get(hash);
      const changed = changedSinceReader(collected.store, watermark, () => {
        versionReads += 1;
      });
      let lastExamined: AgentInboxRow | undefined;
      let stop = false;
      for (const row of waiting) {
        const markerId = String(row.marker.id);
        if (resumeKey !== null && !afterKey({ at: row.at, docPath: row.docPath, markerId }, resumeKey)) continue;
        // The per-call bounds hold inside a scope too, once the call has made
        // progress: the page ends here and the cursor resumes after the last
        // row examined.
        if (examined > 0 && (overBudget() || (watermark !== undefined && versionReads >= maxVersionReads && !changed.read(row.docPath)))) {
          stop = true;
          break;
        }
        let deliver: boolean;
        if (since === null) {
          // No `since`: everything waiting, answers from the last 14 days.
          deliver = !(row.reason === "answered" && row.at < started - AGENT_INBOX_ANSWERED_WINDOW_MS);
        } else {
          deliver = watermark === undefined || (await changed.check(row));
        }
        if (deliver && items.length >= limit) {
          stop = true;
          break;
        }
        if (deliver) items.push(project(scope, row, collected.versions.get(row.marker), deps));
        lastExamined = row;
        examined += 1;
      }
      if (stop) {
        next = {
          s: hash,
          k: lastExamined === undefined ? resumeKey : [lastExamined.at, lastExamined.docPath, String(lastExamined.marker.id)],
          p: readAt,
        };
        break;
      }
      // This scope is done: everything waiting was delivered (or is unchanged
      // since the caller's watermark). Its watermark advances only on a
      // complete read; otherwise the caller's previous one (or none) stands.
      if (collected.complete) recorded.set(hash, waiting.length > 0 && readAt !== null && VERSION_ID.test(readAt) ? readAt : VISITED);
      if (items.length >= limit) {
        const following = scopes[index + 1];
        next = following === undefined ? null : { s: following[0], k: null, p: null };
        break;
      }
    }
  } finally {
    clearTimeout(timer);
  }

  // The token: what this traversal recorded, plus the caller's earlier
  // watermark for every scope still stated that this traversal did not
  // complete; and where the next poll starts.
  const marks: Marks = new Map();
  for (const [hash, version] of since?.marks ?? []) {
    if (!recorded.has(hash) && allHashes.has(hash)) marks.set(hash, version);
  }
  for (const [hash, version] of recorded) if (version !== VISITED) marks.set(hash, version);
  const asOf = encodeToken({ rotation: next !== null ? next.s : origin, marks });

  increment("mcp.inbox.read", { partial: next === null ? "false" : "true" });
  return {
    ok: true,
    value: {
      items,
      nextCursor:
        next === null
          ? null
          : encodeCursor({ v: 3, s: next.s, k: next.k, q: digest(args.since), w: args.workspaceId ?? null, p: next.p, o: origin, marks: recorded }),
      asOf,
    },
  };
}

/**
 * "Did this row's thread change since `watermark`?" — one read of each
 * document at that version, memoized per path, compared marker by marker. A
 * version the store cannot serve (unknown, another workspace's, outside the
 * owner's history window) and a document that did not exist then both count
 * as changed: delivery is at least once.
 */
function changedSinceReader(
  store: DocStore | null,
  watermark: string | undefined,
  onRead: () => void
): { check: (row: AgentInboxRow) => Promise<boolean>; read: (path: string) => boolean } {
  const past = new Map<string, Promise<Map<string, string> | null>>();
  const check = async (row: AgentInboxRow): Promise<boolean> => {
    if (watermark === undefined) return true;
    if (store === null) return true;
    let states = past.get(row.docPath);
    if (states === undefined) {
      onRead();
      states = (async () => {
        try {
          const read = await store.readVersion(row.docPath, watermark);
          if (!read.ok || read.value.encoding !== "text") return null;
          const markers = supportsMarkers(docFormatForPath(row.docPath)) ? parseMarkers(read.value.content).annotations : [];
          const out = new Map<string, string>();
          for (const marker of markers) out.set(String(marker.id), agentInboxMarkerState(marker));
          return out;
        } catch {
          return null;
        }
      })();
      past.set(row.docPath, states);
    }
    const before = await states;
    if (before === null) return true;
    return before.get(String(row.marker.id)) !== agentInboxMarkerState(row.marker);
  };
  return { check, read: (path) => past.has(path) };
}

const OPEN: MarkersQueryParams = { status: "open" };
const ANSWERED: MarkersQueryParams = { status: "resolved", type: "question" };

async function sweepWorkspaceScope(
  workspaceId: string,
  deps: InboxDeps,
  signal: AbortSignal | undefined
): Promise<Collected | "aborted"> {
  const out: Collected = { sources: [], store: null, complete: false, versions: new Map() };
  const resolved = await deps.resolveWorkspace(workspaceId);
  if (!resolved.ok) return out;
  out.store = resolved.value;
  // A function: the flag flips across the awaits, which narrowing cannot see.
  const aborted = (): boolean => signal?.aborted === true;
  let skipped = false;
  let noVersion = false;
  for (const query of [OPEN, ANSWERED]) {
    if (aborted()) return "aborted";
    const page = await resolved.value.queryMarkers(query, deps.principal, {
      withVersionId: true,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!page.ok) {
      if (aborted()) return "aborted";
      increment("mcp.inbox.scope_failed", { scope: "workspace" });
      // Partial: the watermark must not advance on it.
      return out;
    }
    if (page.value.skippedDocs !== undefined && page.value.skippedDocs > 0) skipped = true;
    const versionId = page.value.versionId;
    // The watermark is the OPEN sweep's version only: it runs first, and its
    // version was read before its enumeration. The answered sweep's version
    // is later, and recording it would put the open sweep's misses behind it.
    if (query === OPEN) {
      if (versionId === undefined) noVersion = true;
      else out.versionId = versionId;
    }
    for (const item of page.value.items) {
      out.sources.push({ docPath: item.docPath, marker: item.marker });
      if (versionId !== undefined) out.versions.set(item.marker, versionId);
    }
  }
  out.complete = !skipped;
  if (noVersion) delete out.versionId;
  return out;
}

async function readDocumentScope(workspaceId: string, docPath: string, deps: InboxDeps): Promise<Collected> {
  const out: Collected = { sources: [], store: null, complete: false, versions: new Map() };
  const resolved = await deps.resolveDocument(workspaceId, docPath);
  if (!resolved.ok) return out;
  out.store = resolved.value;
  const read = await resolved.value.read(docPath);
  if (!read.ok) {
    increment("markers.query.doc_skipped");
    return out;
  }
  out.complete = true;
  if (read.value.encoding !== "text") return out;
  // One read: the document's whole state is exactly at this version.
  out.versionId = read.value.versionId;
  for (const marker of read.value.markers) {
    out.sources.push({ docPath, marker });
    out.versions.set(marker, read.value.versionId);
  }
  return out;
}

function project(scope: McpInboxScope, row: AgentInboxRow, versionId: string | undefined, deps: InboxDeps): InboxItem {
  const markerId = String(row.marker.id);
  const anchor = row.marker.anchor;
  const uiUrl = deps.uiUrl(scope.workspaceId, row.docPath, markerId);
  return {
    ws: scope.workspaceId,
    path: row.docPath,
    markerId,
    type: String(row.marker.type),
    reason: row.reason,
    at: new Date(row.at).toISOString(),
    from: {
      name: row.subject.author ?? "",
      ...(row.subject.principalKind !== undefined ? { principalKind: row.subject.principalKind } : {}),
    },
    text: cut(row.subject.text, INBOX_TEXT_MAX),
    ...(typeof anchor === "string" && anchor !== "" ? { quote: cut(anchor, INBOX_QUOTE_MAX) } : {}),
    ...(versionId !== undefined ? { versionId } : {}),
    ...(scope.ownerTenantId !== undefined ? { ownerTenantId: scope.ownerTenantId } : {}),
    ...(uiUrl !== undefined ? { uiUrl } : {}),
  };
}
