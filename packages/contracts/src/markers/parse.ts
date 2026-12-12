import type {
  Annotation,
  MarkerReply,
  MarkerType,
  MarkerStatus,
  PrincipalKind,
  PrincipalRef,
  ParsedDocument,
  CommentPayload,
  QuestionPayload,
  ThreadContextStamp,
  AnswerPayload,
  SuggestionPayload,
  ApprovalPayload,
  ApprovalRequestPayload,
  ApprovalDecision,
  MarkerPayload,
  SuggestionOp,
} from "./types.js";
import type { CommentRegion } from "./anchor.js";
import { markerTypeTakesRequirement, normalizeRequirement } from "./requirement.js";
import { DRAFTMESH_MARKER_TOKEN, nextCommentRegion } from "./comment-scan.js";

export { DRAFTMESH_MARKER_TOKEN };

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

// ---------------------------------------------------------------------------
// Helpers (mirrored from apps/server/src/parse.ts style)
// ---------------------------------------------------------------------------

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function requireString(obj: Record<string, unknown>, key: string): string | null {
  const val = obj[key];
  if (typeof val !== "string") return null;
  return val;
}

function checkUnknownKeys(obj: Record<string, unknown>, allowed: Set<string>): string | null {
  for (const k of Object.keys(obj)) {
    if (!allowed.has(k)) return k;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Payload validators
// ---------------------------------------------------------------------------

const MARKER_TYPES: ReadonlySet<string> = new Set(["comment", "question", "answer", "suggestion", "approval", "approval_request"]);
const PRINCIPAL_KINDS: ReadonlySet<string> = new Set(["user", "service_account", "agent"]);
const MARKER_STATUSES: ReadonlySet<string> = new Set(["open", "resolved"]);
const SUGGESTION_OPS: ReadonlySet<string> = new Set(["replace", "insert", "delete"]);

const ENVELOPE_KEYS = new Set([
  "type", "id", "author", "principalId", "principalKind",
  "timestamp", "anchor", "status", "replies", "payload",
  "mentions", "assignedTo",
  // Phase 4. Neither ever fails a marker: `requires` is normalized fail-closed
  // (and dropped on a type that takes none), `onBehalfOf` kept only when valid.
  "requires", "onBehalfOf",
]);

const REPLY_KEYS = new Set(["id", "author", "principalId", "principalKind", "timestamp", "text", "mentions", "onBehalfOf"]);

const PRINCIPAL_REF_KEYS = new Set(["name", "principalId", "principalKind", "groupId"]);

/** Lenient ref validator for the document trust boundary: any malformed ref
 *  returns null and is dropped individually — the marker itself survives.
 *  `allowGroup` is true only for `mentions[]`: a group ref (`groupId` set,
 *  XOR with principalId/principalKind) anywhere else is dropped. */
function tryValidatePrincipalRef(raw: unknown, allowGroup: boolean): PrincipalRef | null {
  if (!isPlainObject(raw)) return null;
  if (checkUnknownKeys(raw, PRINCIPAL_REF_KEYS) !== null) return null;
  const name = raw["name"];
  if (typeof name !== "string" || name === "") return null;
  const ref: PrincipalRef = { name };
  const principalId = raw["principalId"];
  if (principalId !== undefined) {
    if (typeof principalId !== "string" || principalId === "") return null;
    ref.principalId = principalId;
  }
  const principalKind = raw["principalKind"];
  if (principalKind !== undefined) {
    if (typeof principalKind !== "string" || !PRINCIPAL_KINDS.has(principalKind)) return null;
    ref.principalKind = principalKind as PrincipalKind;
  }
  const groupId = raw["groupId"];
  if (groupId !== undefined) {
    if (!allowGroup) return null;
    if (typeof groupId !== "string" || groupId === "") return null;
    if (ref.principalId !== undefined || ref.principalKind !== undefined) return null;
    ref.groupId = groupId;
  }
  return ref;
}

/** Non-array → absent; invalid entries dropped; empty result → absent. */
function validateMentions(raw: unknown): PrincipalRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const refs: PrincipalRef[] = [];
  for (const r of raw) {
    const ref = tryValidatePrincipalRef(r, true);
    if (ref !== null) refs.push(ref);
  }
  return refs.length > 0 ? refs : undefined;
}

const BLOCK_HASH_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * #741 D13: the host-owned context stamp on a comment or question. Unlike
 * every other optional payload field, a malformed value is DROPPED rather than
 * failing the marker — the stamp is advisory display state, and a foreign or
 * hand-edited marker must keep parsing (an absent stamp just shows no state).
 */
function readThreadContextStamp(p: Record<string, unknown>): ThreadContextStamp {
  const stamp: ThreadContextStamp = {};
  const versionId = p["versionId"];
  if (typeof versionId === "string" && versionId !== "") stamp.versionId = versionId;
  const blockHash = p["blockHash"];
  if (typeof blockHash === "string" && BLOCK_HASH_RE.test(blockHash)) stamp.blockHash = blockHash;
  return stamp;
}

function validateCommentPayload(p: Record<string, unknown>): ParseResult<CommentPayload> {
  const text = requireString(p, "text");
  if (text === null) return { ok: false, error: 'payload.text must be a string' };
  return { ok: true, value: { text, ...readThreadContextStamp(p) } };
}

function validateQuestionPayload(p: Record<string, unknown>): ParseResult<QuestionPayload> {
  const prompt = requireString(p, "prompt");
  if (prompt === null) return { ok: false, error: 'payload.prompt must be a string' };
  const result: QuestionPayload = { prompt };
  const rawOptions = p["options"];
  if (rawOptions !== undefined) {
    if (!Array.isArray(rawOptions)) return { ok: false, error: 'payload.options must be an array' };
    const options: string[] = [];
    for (const o of rawOptions) {
      if (typeof o !== "string") return { ok: false, error: 'payload.options items must be strings' };
      options.push(o);
    }
    result.options = options;
  }
  const kind = p["kind"];
  if (kind !== undefined) {
    if (typeof kind !== "string") return { ok: false, error: 'payload.kind must be a string' };
    result.kind = kind;
  }
  return { ok: true, value: { ...result, ...readThreadContextStamp(p) } };
}

function validateAnswerPayload(p: Record<string, unknown>): ParseResult<AnswerPayload> {
  const questionId = requireString(p, "questionId");
  if (questionId === null) return { ok: false, error: 'payload.questionId must be a string' };
  const result: AnswerPayload = { questionId };
  const rawSelected = p["selected"];
  if (rawSelected !== undefined) {
    if (!Array.isArray(rawSelected)) return { ok: false, error: 'payload.selected must be an array' };
    const selected: string[] = [];
    for (const s of rawSelected) {
      if (typeof s !== "string") return { ok: false, error: 'payload.selected items must be strings' };
      selected.push(s);
    }
    result.selected = selected;
  }
  const free = p["free"];
  if (free !== undefined) {
    if (typeof free !== "string") return { ok: false, error: 'payload.free must be a string' };
    result.free = free;
  }
  const kind = p["kind"];
  if (kind !== undefined) {
    if (typeof kind !== "string") return { ok: false, error: 'payload.kind must be a string' };
    result.kind = kind;
  }
  return { ok: true, value: result };
}

function validateSuggestionPayload(p: Record<string, unknown>): ParseResult<SuggestionPayload> {
  const op = p["op"];
  if (typeof op !== "string" || !SUGGESTION_OPS.has(op)) {
    return { ok: false, error: 'payload.op must be replace|insert|delete' };
  }
  const result: SuggestionPayload = { op: op as SuggestionOp };
  const anchorByteOffset = p["anchorByteOffset"];
  if (anchorByteOffset !== undefined) {
    if (typeof anchorByteOffset !== "number") return { ok: false, error: 'payload.anchorByteOffset must be a number' };
    result.anchorByteOffset = anchorByteOffset;
  }
  const replacement = p["replacement"];
  if (replacement !== undefined) {
    if (typeof replacement !== "string") return { ok: false, error: 'payload.replacement must be a string' };
    result.replacement = replacement;
  }
  const text = p["text"];
  if (text !== undefined) {
    if (typeof text !== "string") return { ok: false, error: 'payload.text must be a string' };
    result.text = text;
  }
  return { ok: true, value: result };
}

const APPROVAL_DECISIONS: ReadonlySet<string> = new Set(["approved", "changes_requested"]);

function validateApprovalPayload(p: Record<string, unknown>): ParseResult<ApprovalPayload> {
  const decision = p["decision"];
  if (typeof decision !== "string" || !APPROVAL_DECISIONS.has(decision)) {
    return { ok: false, error: 'payload.decision must be approved|changes_requested' };
  }
  const contentHash = requireString(p, "contentHash");
  if (contentHash === null || contentHash === "") {
    return { ok: false, error: 'payload.contentHash must be a non-empty string' };
  }
  const result: ApprovalPayload = { decision: decision as ApprovalDecision, contentHash };
  const versionId = p["versionId"];
  if (versionId !== undefined) {
    if (typeof versionId !== "string") return { ok: false, error: 'payload.versionId must be a string' };
    result.versionId = versionId;
  }
  const note = p["note"];
  if (note !== undefined) {
    if (typeof note !== "string") return { ok: false, error: 'payload.note must be a string' };
    result.note = note;
  }
  // Issue #887 D10.2: the reviewer-seat stamp. Only the literal "reviewer" is
  // a value; anything else present is malformed rather than silently dropped,
  // so a hand-edited marker cannot pass as some other seat.
  const seat = p["seat"];
  if (seat !== undefined) {
    if (seat !== "reviewer") return { ok: false, error: 'payload.seat must be "reviewer"' };
    result.seat = seat;
  }
  return { ok: true, value: result };
}

/** Mirrors validateApprovalPayload minus the required-decision branch: every
 *  field is optional here so a foreign marker degrades gracefully, but a field
 *  that IS present must still hold the shape the server would have stamped. */
const CALENDAR_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Is `value` a real calendar date spelled `YYYY-MM-DD` (issue #469)? The shape
 * alone is not enough: "2026-02-30" matches the pattern and names no day, and a
 * due date nobody can reach is not a due date. Checked against the proleptic
 * Gregorian calendar through `Date.UTC`, which normalizes an out-of-range day
 * into the next month — a round trip that changes the month is the tell.
 * Exported so every write door (the web composer, the MCP tool) validates with
 * the one rule the parser enforces on read.
 */
export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = CALENDAR_DATE_RE.exec(value);
  if (m === null) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function validateApprovalRequestPayload(p: Record<string, unknown>): ParseResult<ApprovalRequestPayload> {
  const result: ApprovalRequestPayload = {};
  const contentHash = p["contentHash"];
  if (contentHash !== undefined) {
    if (typeof contentHash !== "string" || contentHash === "") {
      return { ok: false, error: 'payload.contentHash must be a non-empty string' };
    }
    result.contentHash = contentHash;
  }
  const versionId = p["versionId"];
  if (versionId !== undefined) {
    if (typeof versionId !== "string") return { ok: false, error: 'payload.versionId must be a string' };
    result.versionId = versionId;
  }
  const note = p["note"];
  if (note !== undefined) {
    if (typeof note !== "string") return { ok: false, error: 'payload.note must be a string' };
    result.note = note;
  }
  // Issue #469: optional sign-off due date. Same posture as every other field
  // here — present-but-malformed fails validation rather than being dropped,
  // so a write door can never store a date the reader would silently ignore.
  const dueDate = p["dueDate"];
  if (dueDate !== undefined) {
    if (!isCalendarDate(dueDate)) {
      return { ok: false, error: 'payload.dueDate must be a calendar date "YYYY-MM-DD"' };
    }
    result.dueDate = dueDate;
  }
  return { ok: true, value: result };
}

function validatePayload(type: MarkerType, rawPayload: unknown): ParseResult<MarkerPayload> {
  if (!isPlainObject(rawPayload)) return { ok: false, error: 'payload must be a plain object' };
  switch (type) {
    case "comment":    return validateCommentPayload(rawPayload);
    case "question":   return validateQuestionPayload(rawPayload);
    case "answer":     return validateAnswerPayload(rawPayload);
    case "suggestion": return validateSuggestionPayload(rawPayload);
    case "approval":   return validateApprovalPayload(rawPayload);
    case "approval_request": return validateApprovalRequestPayload(rawPayload);
  }
}

function validateReply(raw: unknown): ParseResult<MarkerReply> {
  if (!isPlainObject(raw)) return { ok: false, error: 'reply must be a plain object' };
  const unknown = checkUnknownKeys(raw, REPLY_KEYS);
  if (unknown !== null) return { ok: false, error: `reply unknown key: "${unknown}"` };
  const text = requireString(raw, "text");
  if (text === null) return { ok: false, error: 'reply.text must be a string' };
  const rawAuthor = raw["author"];
  const author: string | null =
    rawAuthor === undefined || rawAuthor === null ? null :
    typeof rawAuthor === "string" ? rawAuthor : null;
  const reply: MarkerReply = { author, text };
  const id = raw["id"];
  if (id !== undefined && typeof id === "string") reply.id = id;
  const principalId = raw["principalId"];
  if (principalId !== undefined && typeof principalId === "string") reply.principalId = principalId;
  const principalKind = raw["principalKind"];
  if (principalKind !== undefined && typeof principalKind === "string" && PRINCIPAL_KINDS.has(principalKind)) {
    reply.principalKind = principalKind as PrincipalKind;
  }
  const timestamp = raw["timestamp"];
  if (timestamp !== undefined && typeof timestamp === "string") reply.timestamp = timestamp;
  const mentions = validateMentions(raw["mentions"]);
  if (mentions !== undefined) reply.mentions = mentions;
  const onBehalfOf = tryValidatePrincipalRef(raw["onBehalfOf"], false);
  if (onBehalfOf !== null) reply.onBehalfOf = onBehalfOf;
  return { ok: true, value: reply };
}

// ---------------------------------------------------------------------------
// Trust-boundary envelope validator (exported)
// ---------------------------------------------------------------------------

export type AnnotationWithoutOffset = Omit<Annotation, "spliceByteOffset">;

export function tryParseMarkerEnvelope(raw: unknown): ParseResult<AnnotationWithoutOffset> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'marker must be a non-null plain object' };
  }

  const unknown = checkUnknownKeys(raw, ENVELOPE_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const type = raw["type"];
  if (typeof type !== "string" || !MARKER_TYPES.has(type)) {
    return { ok: false, error: 'type must be comment|question|answer|suggestion|approval|approval_request' };
  }

  const id = requireString(raw, "id");
  if (id === null || id === "") {
    return { ok: false, error: 'id must be a non-empty string' };
  }

  const payloadResult = validatePayload(type as MarkerType, raw["payload"]);
  if (!payloadResult.ok) return payloadResult;

  const annotation: AnnotationWithoutOffset = {
    type: type as MarkerType,
    id,
    author: null,
    status: "open",
    replies: [],
    payload: payloadResult.value,
  };

  const rawAuthor = raw["author"];
  if (rawAuthor !== undefined) {
    if (rawAuthor === null) {
      annotation.author = null;
    } else if (typeof rawAuthor === "string") {
      annotation.author = rawAuthor;
    } else {
      return { ok: false, error: 'author must be a string or null' };
    }
  }

  const principalId = raw["principalId"];
  if (principalId !== undefined) {
    if (typeof principalId !== "string") return { ok: false, error: 'principalId must be a string' };
    annotation.principalId = principalId;
  }

  const principalKind = raw["principalKind"];
  if (principalKind !== undefined) {
    if (typeof principalKind !== "string" || !PRINCIPAL_KINDS.has(principalKind)) {
      return { ok: false, error: 'principalKind must be user|service_account|agent' };
    }
    annotation.principalKind = principalKind as PrincipalKind;
  }

  const timestamp = raw["timestamp"];
  if (timestamp !== undefined) {
    if (typeof timestamp !== "string") return { ok: false, error: 'timestamp must be a string' };
    annotation.timestamp = timestamp;
  }

  const anchor = raw["anchor"];
  if (anchor !== undefined) {
    if (typeof anchor !== "string") return { ok: false, error: 'anchor must be a string' };
    annotation.anchor = anchor;
  }

  const status = raw["status"];
  if (status !== undefined) {
    if (typeof status !== "string" || !MARKER_STATUSES.has(status)) {
      return { ok: false, error: 'status must be open|resolved' };
    }
    annotation.status = status as MarkerStatus;
  }

  const rawReplies = raw["replies"];
  if (rawReplies !== undefined) {
    if (!Array.isArray(rawReplies)) return { ok: false, error: 'replies must be an array' };
    const replies: MarkerReply[] = [];
    for (const r of rawReplies) {
      const rResult = validateReply(r);
      if (!rResult.ok) return rResult;
      replies.push(rResult.value);
    }
    annotation.replies = replies;
  }

  const mentions = validateMentions(raw["mentions"]);
  if (mentions !== undefined) annotation.mentions = mentions;

  const rawAssignedTo = raw["assignedTo"];
  if (rawAssignedTo !== undefined) {
    const assignedTo = tryValidatePrincipalRef(rawAssignedTo, false);
    if (assignedTo !== null) annotation.assignedTo = assignedTo;
    // invalid assignedTo (a group ref included) is dropped silently — graceful degradation
  }

  // Phase 4: FAIL-CLOSED. A present value that is not a known requirement
  // reads as "human", never as "no requirement". Accepted and dropped on a
  // type that takes none, so such a marker still parses.
  if (markerTypeTakesRequirement(annotation.type)) {
    const requires = normalizeRequirement(raw["requires"]);
    if (requires !== undefined) annotation.requires = requires;
  }

  // Phase 4: the person an agent author works for. Invalid → dropped.
  const onBehalfOf = tryValidatePrincipalRef(raw["onBehalfOf"], false);
  if (onBehalfOf !== null) annotation.onBehalfOf = onBehalfOf;

  return { ok: true, value: annotation };
}

// ---------------------------------------------------------------------------
// Token detection constants (no catastrophic-backtracking regexes)
// ---------------------------------------------------------------------------

// `DRAFTMESH_MARKER_TOKEN` (re-exported above) opens the canonical envelope,
// INCLUDING the `{` that starts its JSON body. A caller that rewrites a
// marker's own bytes in place (engine `marker-ops`) must recognize and re-emit
// exactly the form this parser accepts; two spellings would drift. It and the
// other four tokens are also listed in `comment-scan.ts` (`MARKER_OPEN_TOKENS`),
// which decides where a region starts: keep the two in step.

const TOKEN_DRAFTMESH = DRAFTMESH_MARKER_TOKEN;
const TOKEN_COMMENT = "@comment{";
const TOKEN_ANSWER = "DRAFTMESH_ANSWER:";
const TOKEN_QUESTION = "DRAFTMESH_QUESTION:";
const TOKEN_SUGGESTION = "DRAFTMESH_SUGGESTION:";

// ---------------------------------------------------------------------------
// Lenient payload extractors for legacy / md-redline forms
// ---------------------------------------------------------------------------

function tryParseJson(inner: string): unknown | null {
  try {
    return JSON.parse(inner) as unknown;
  } catch {
    return null;
  }
}

/**
 * Extract the JSON object starting at the '{' that ends the token.
 * The token itself includes the opening '{', so we slice from token.length - 1
 * to re-include that brace.
 */
function extractJsonAfterToken(body: string, token: string): unknown | null {
  const idx = body.indexOf(token);
  if (idx === -1) return null;
  // token ends with '{'; re-include it in the JSON string
  return tryParseJson(body.slice(idx + token.length - 1).trim());
}

/**
 * For legacy DRAFTMESH_* comments the colon form puts a space after "TOKEN: ".
 * The JSON is everything after "TOKEN: ".
 */
function extractJsonAfterColon(body: string, prefix: string): unknown | null {
  const idx = body.indexOf(prefix);
  if (idx === -1) return null;
  return tryParseJson(body.slice(idx + prefix.length).trim());
}

// ---------------------------------------------------------------------------
// md-redline `@comment{…}` mapper
// ---------------------------------------------------------------------------

function mapMdRedline(body: string, offset: number): Annotation | null {
  const raw = extractJsonAfterToken(body, TOKEN_COMMENT);
  if (!isPlainObject(raw)) return null;
  const text = requireString(raw, "text");
  if (text === null) return null; // missing text = degrade
  const id = requireString(raw, "id") ?? `mdredline-${offset}`;
  const annotation: Annotation = {
    type: "comment",
    id,
    author: null,
    status: "open",
    replies: [],
    payload: { text },
    spliceByteOffset: offset,
  };
  const author = raw["author"];
  if (typeof author === "string") annotation.author = author;
  const anchor = raw["anchor"];
  if (typeof anchor === "string") annotation.anchor = anchor;
  const timestamp = raw["timestamp"];
  if (typeof timestamp === "string") annotation.timestamp = timestamp;
  const status = raw["status"];
  if (typeof status === "string" && MARKER_STATUSES.has(status)) {
    annotation.status = status as MarkerStatus;
  }
  const rawReplies = raw["replies"];
  if (Array.isArray(rawReplies)) {
    const replies: MarkerReply[] = [];
    for (const r of rawReplies) {
      const rResult = validateReply(r);
      if (rResult.ok) replies.push(rResult.value);
    }
    annotation.replies = replies;
  }
  return annotation;
}

// ---------------------------------------------------------------------------
// Legacy DRAFTMESH_* mapper
// ---------------------------------------------------------------------------

type LegacyType = "answer" | "question" | "suggestion";

function mapLegacy(body: string, legacyType: LegacyType, prefix: string, offset: number): Annotation | null {
  const raw = extractJsonAfterColon(body, prefix);
  if (!isPlainObject(raw)) return null;
  const payloadResult = validatePayload(legacyType, raw);
  if (!payloadResult.ok) return null;
  const id = requireString(raw, "id") ?? `legacy-${offset}`;
  const annotation: Annotation = {
    type: legacyType,
    id,
    author: null,
    status: "open",
    replies: [],
    payload: payloadResult.value,
    spliceByteOffset: offset,
  };
  const author = raw["author"];
  if (typeof author === "string") annotation.author = author;
  return annotation;
}

// ---------------------------------------------------------------------------
// Plain comment mapper
// ---------------------------------------------------------------------------

function mapPlain(body: string, offset: number): Annotation {
  return {
    type: "comment",
    id: `plain-${offset}`,
    author: null,
    status: "open",
    replies: [],
    payload: { text: body.trim() },
    spliceByteOffset: offset,
  };
}

// ---------------------------------------------------------------------------
// Marker span locator
// ---------------------------------------------------------------------------

/**
 * The spans of every DRAFTMESH-SHAPED HTML comment in the source, in document
 * order — the canonical `@draftmesh{…}` form plus the legacy/md-redline tokens.
 *
 * Deliberately NARROWER than `findCommentRegions` (anchor.ts), which returns
 * every `<!--`…`-->` region: an ordinary human HTML comment is prose the author
 * wrote and callers such as workspace search must keep treating it as prose.
 * Only DraftMesh's own serialized payloads (comment bodies, replies, quotes,
 * author names) are located here.
 *
 * The scan is `parseMarkers`'s own (`nextCommentRegion`) — same pairing, same
 * stop on an unclosed comment — so the two can never disagree about span
 * boundaries.
 * A malformed marker (one `parseMarkers` counts as degraded and drops) is still
 * a marker span: its raw payload text is reported here.
 */
export function findMarkerRegions(source: string): CommentRegion[] {
  const regions: CommentRegion[] = [];
  let pos = 0;
  while (pos < source.length) {
    const region = nextCommentRegion(source, pos);
    if (region === null) break; // no further comment, or an unclosed one — stop scanning
    const openIdx = region.start;
    const closeIdx = region.end - 3;
    const inner = source.slice(openIdx + 4, closeIdx).trim();
    if (
      inner.startsWith(TOKEN_DRAFTMESH) ||
      inner.startsWith(TOKEN_COMMENT) ||
      inner.startsWith(TOKEN_ANSWER) ||
      inner.startsWith(TOKEN_QUESTION) ||
      inner.startsWith(TOKEN_SUGGESTION)
    ) {
      regions.push({ start: openIdx, end: closeIdx + 3 });
    }
    pos = closeIdx + 3;
  }
  return regions;
}

// ---------------------------------------------------------------------------
// Main parse function — single linear scan
// ---------------------------------------------------------------------------

export function parseMarkers(source: string): ParsedDocument {
  const annotations: Annotation[] = [];
  let degradedCount = 0;
  let duplicateIdCount = 0;
  const seenIds = new Set<string>();

  let pos = 0;

  while (pos < source.length) {
    const region = nextCommentRegion(source, pos);
    if (region === null) break; // no further comment, or an unclosed one — stop scanning
    const openIdx = region.start;
    const closeIdx = region.end - 3;

    const innerRaw = source.slice(openIdx + 4, closeIdx);
    const inner = innerRaw.trim();
    pos = closeIdx + 3;

    // Determine which token starts this comment (if any recognized one)
    let annotation: Annotation | null = null;
    let isDraftmeshShaped = false;

    if (inner.startsWith(TOKEN_DRAFTMESH)) {
      isDraftmeshShaped = true;
      // Canonical: @draftmesh{ <json> }
      // The JSON object starts at the '{' of the token
      const jsonStr = inner.slice(TOKEN_DRAFTMESH.length - 1); // include the '{'
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonStr);
      } catch {
        degradedCount++;
        continue;
      }
      const result = tryParseMarkerEnvelope(parsed);
      if (!result.ok) {
        degradedCount++;
        continue;
      }
      annotation = { ...result.value, spliceByteOffset: openIdx };
    } else if (inner.startsWith(TOKEN_COMMENT)) {
      isDraftmeshShaped = true;
      annotation = mapMdRedline(inner, openIdx);
      if (annotation === null) {
        degradedCount++;
        continue;
      }
    } else if (inner.startsWith(TOKEN_ANSWER)) {
      isDraftmeshShaped = true;
      annotation = mapLegacy(inner, "answer", TOKEN_ANSWER, openIdx);
      if (annotation === null) {
        degradedCount++;
        continue;
      }
    } else if (inner.startsWith(TOKEN_QUESTION)) {
      isDraftmeshShaped = true;
      annotation = mapLegacy(inner, "question", TOKEN_QUESTION, openIdx);
      if (annotation === null) {
        degradedCount++;
        continue;
      }
    } else if (inner.startsWith(TOKEN_SUGGESTION)) {
      isDraftmeshShaped = true;
      annotation = mapLegacy(inner, "suggestion", TOKEN_SUGGESTION, openIdx);
      if (annotation === null) {
        degradedCount++;
        continue;
      }
    } else {
      // Plain human comment — not a DraftMesh token, valid annotation
      isDraftmeshShaped = false;
      annotation = mapPlain(inner, openIdx);
    }

    void isDraftmeshShaped; // used only for flow control above

    if (seenIds.has(annotation.id)) {
      duplicateIdCount++;
    }
    seenIds.add(annotation.id);
    annotations.push(annotation);
  }

  return { annotations, degradedCount, duplicateIdCount };
}
