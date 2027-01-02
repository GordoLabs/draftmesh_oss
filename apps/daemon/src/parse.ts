import { isAbsolute } from "node:path";
import { WORKSPACE_NAME_MAX_LENGTH } from "@draftmesh/server/parse";
import type {
  MarkerType,
  MarkerStatus,
  MarkerPayload,
  PrincipalKind,
  PrincipalRef,
  ConflictResolutionVerb,
  SearchMode,
  SearchRequestBody,
  WorkspaceMapDescribeBody,
} from "@draftmesh/contracts";
import {
  tryParseMarkerEnvelope,
  isWebTelemetryEventName,
  DIAGNOSTICS_MAX_BATCH_EVENTS,
  DIAGNOSTICS_MAX_TAG_KEYS,
  DIAGNOSTICS_MAX_TAG_VALUE_CHARS,
  DIAGNOSTICS_TAG_KEY_PATTERN,
  DIAGNOSTICS_EVENT_AT_PATTERN,
  DIAGNOSTICS_TAG_VALUE_PATTERN,
  DIAGNOSTICS_DEFAULT_LIMIT,
  DIAGNOSTICS_MAX_LIMIT,
  DIAGNOSTIC_RECORD_KINDS,
  isDiagnosticRecordKind,
  isMarkerRequirement,
  normalizeRejectReason,
} from "@draftmesh/contracts";
import type { DiagnosticRecordKindName } from "@draftmesh/contracts";
import type {
  WebTelemetryBatchWire,
  WebTelemetryEventWire,
} from "@draftmesh/contracts";
import type {
  AddMarkerBody,
  ApprovalBody,
  MarkersQueryParams,
  PatchMarkerBody,
  RenameBody,
  SaveDocBody,
} from "@draftmesh/engine/docs/doc-store";
import { isValidEmbedImageAlt, isValidEmbedImageSrc } from "@draftmesh/engine/docs/image-embed";

// Doc-op body shapes moved to the shared DocStore seam (CWEB-001) so all
// implementations share one vocabulary; re-exported so existing imports of
// this module keep working.
export type { AddMarkerBody, ApprovalBody, MarkersQueryParams, PatchMarkerBody, RenameBody, SaveDocBody };

const RESOLUTION_VERB_SET: ReadonlySet<string> = new Set<ConflictResolutionVerb>([
  "take_ours",
  "take_theirs",
  "take_both_ours_first",
  "take_both_theirs_first",
  "custom",
]);

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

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

const WRITE_BODY_KEYS = new Set([
  "content",
  "contentBase64",
  "baseVersionId",
  "preserveMarkers",
  "author",
  "principalKind",
  "principalId",
]);

export function tryParseWriteBody(raw: unknown): ParseResult<SaveDocBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, WRITE_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  // Shape-only here: EXACTLY ONE of content/contentBase64, each a string when
  // present. Which one this path accepts — and base64 validity — is the
  // store's resolveSaveContent rule (issue #139), not the parser's.
  const rawContent = raw["content"];
  if (rawContent !== undefined && typeof rawContent !== "string") {
    return { ok: false, error: '"content" must be a string' };
  }
  const rawContentBase64 = raw["contentBase64"];
  if (rawContentBase64 !== undefined && typeof rawContentBase64 !== "string") {
    return { ok: false, error: '"contentBase64" must be a string' };
  }
  const preserveMarkers = raw["preserveMarkers"];
  if (preserveMarkers !== undefined && typeof preserveMarkers !== "boolean") {
    return { ok: false, error: '"preserveMarkers" must be a boolean' };
  }
  if ((rawContent === undefined) === (rawContentBase64 === undefined)) {
    return { ok: false, error: 'exactly one of "content" or "contentBase64" must be present' };
  }

  const baseVersionId = requireString(raw, "baseVersionId");
  if (baseVersionId === null) {
    return { ok: false, error: '"baseVersionId" must be a string' };
  }

  const result: SaveDocBody = {
    ...(rawContent !== undefined ? { content: rawContent } : {}),
    ...(rawContentBase64 !== undefined ? { contentBase64: rawContentBase64 } : {}),
    ...(preserveMarkers !== undefined ? { preserveMarkers } : {}),
    baseVersionId,
  };

  // Optional identity fields — additive, the ONE parser the marker, reply and
  // summary bodies share. Author lands only in version metadata, never in
  // the portable .md/marker format.
  const who = tryParseSuppliedAuthor(raw);
  if (!who.ok) return who;
  Object.assign(result, who.value);

  return { ok: true, value: result };
}

const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;

export function parseListQuery(
  searchParams: URLSearchParams
): ParseResult<{ pageSize: number; cursor: string | null }> {
  const rawPageSize = searchParams.get("pageSize");
  let pageSize = DEFAULT_PAGE_SIZE;

  if (rawPageSize !== null) {
    const parsed = Number(rawPageSize);
    if (!Number.isInteger(parsed) || parsed < 1) {
      return { ok: false, error: '"pageSize" must be a positive integer' };
    }
    pageSize = Math.min(parsed, MAX_PAGE_SIZE);
  }

  const rawCursor = searchParams.get("cursor");
  const cursor = rawCursor === null ? null : rawCursor;

  return { ok: true, value: { pageSize, cursor } };
}

// ---------------------------------------------------------------------------
// Workspace lifecycle validators
// ---------------------------------------------------------------------------

const REGISTER_WORKSPACE_BODY_KEYS = new Set(["path", "kind"]);

export function tryParseRegisterWorkspaceBody(
  raw: unknown
): ParseResult<{ path: string; kind?: { value: unknown } }> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, REGISTER_WORKSPACE_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const path = requireString(raw, "path");
  if (path === null || path === "") {
    return { ok: false, error: '"path" must be a non-empty string' };
  }

  // #257 D1: the kind a person picked in the "Register a folder" dialog.
  // Carried through UNVALIDATED and wrapped, because the two failure modes
  // must land on different wire codes: an absent key is a plain registration,
  // while a present-but-bogus one is `kind_invalid` (400), not the generic
  // `bad_request` this parser's string errors all collapse to. The wrapper is
  // what distinguishes "absent" from "present and null" — and `null` is legal
  // here, meaning "register it untyped".
  return { ok: true, value: { path, ...("kind" in raw ? { kind: { value: raw["kind"] } } : {}) } };
}

/**
 * Ceiling on the origin-path hint, in JS string length. Comfortably above any
 * real path (POSIX PATH_MAX is 4096 BYTES, Windows long paths 32767 chars, but
 * a user-chosen upload folder is nowhere near either) while keeping the value
 * bounded for a DB row and a log line.
 */
const ORIGIN_PATH_MAX_LENGTH = 1024;

const CREATE_WORKSPACE_BODY_KEYS = new Set(["name", "originPath", "kind", "partOf", "datastore"]);

/** The longest datastore id a create body may name (minted ids are far shorter). */
const CREATE_DATASTORE_ID_MAX = 64;

/**
 * Issue #257 D1/D5: how many `partOf` parents one create body may name. The
 * same cap the manifest writer applies (workspaces/persistence.ts), restated
 * here so a hostile body is bounded at the door rather than at the store.
 */
const CREATE_PART_OF_MAX = 64;

/**
 * POST /v1/workspaces on the CLOUD host: `{ name }` (ADR-018 decision 1).
 *
 * Deliberately disjoint from `tryParseRegisterWorkspaceBody`: the strict
 * unknown-key check means a local-shaped `{ path }` body sent to the cloud
 * host is a 400 rather than a silently-ignored field, and vice versa. The
 * route picks exactly one of the two parsers by host, never both.
 *
 * The TRIMMED name is returned — it is what gets stored, so the value the
 * directory renders can never carry leading or trailing whitespace.
 *
 * The length cap is `WORKSPACE_NAME_MAX_LENGTH`, the SAME constant
 * /sync/update-workspace (rename) enforces, with the same trim-then-measure
 * order. Reused rather than restated so the two can never drift into a state
 * where a user can create a name they are not allowed to rename back to.
 */
export function tryParseCreateWorkspaceBody(
  raw: unknown
): ParseResult<{
  name: string;
  originPath?: string;
  /**
   * Issue #257 D5: the kind the cloud workspace is created AS, WRAPPED and
   * deliberately UNVALIDATED — exactly as the PATCH and register parsers do
   * it. The wrapper is what lets the route answer `kind_invalid` (400) for a
   * bogus kind and `bad_request` (400) for a malformed body; validating here
   * would collapse the two into one indistinguishable refusal.
   */
  kind?: { value: unknown };
  /** Issue #257 D5: workspace ids the new one is `part_of`. Ownership of each
   * is the cloud store's to enforce (D4) — this only checks the shape. */
  partOf?: string[];
  /** Named datastores: the id of the datastore the new workspace is stored on. Only ever a lookup
   * key — the host resolves it (absent or "default" = the server's default store). */
  datastore?: string;
}> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, CREATE_WORKSPACE_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const name = requireString(raw, "name");
  if (name === null) {
    return { ok: false, error: '"name" must be a non-empty string' };
  }

  const trimmed = name.trim();
  if (trimmed === "") {
    return { ok: false, error: '"name" must be a non-empty string' };
  }
  if (trimmed.length > WORKSPACE_NAME_MAX_LENGTH) {
    return {
      ok: false,
      error: `"name" must be at most ${WORKSPACE_NAME_MAX_LENGTH} characters after trimming`,
    };
  }

  // Optional origin-path hint (ADR-018): where on the creating machine this
  // workspace's folder lives. Absent is the norm and always valid. Issue
  // #1079: the cloud create route parses it but no longer stores it, so an
  // old client's body still succeeds while no cookie session can plant a
  // path every owner's daemon would read back.
  //
  // Validated only for what is true on EVERY platform — present, not blank,
  // NUL-free, bounded. Deliberately NOT checked for absoluteness or separator
  // style: this daemon may be a Linux cloud host receiving a Windows path it
  // has no business judging. The daemon that later tries to bind the folder
  // validates it for its own OS, where the answer is knowable.
  let originPath: string | undefined;
  const rawOriginPath = raw["originPath"];
  if (rawOriginPath !== undefined) {
    if (typeof rawOriginPath !== "string") {
      return { ok: false, error: '"originPath" must be a string' };
    }
    if (rawOriginPath.trim() === "") {
      return { ok: false, error: '"originPath" must be a non-empty path' };
    }
    // A NUL terminates a path in every OS syscall — accepting one would store
    // a value that silently truncates the moment anything tries to use it.
    if (rawOriginPath.includes("\0")) {
      return { ok: false, error: '"originPath" must not contain a NUL byte' };
    }
    if (rawOriginPath.length > ORIGIN_PATH_MAX_LENGTH) {
      return {
        ok: false,
        error: `"originPath" must be at most ${ORIGIN_PATH_MAX_LENGTH} characters`,
      };
    }
    // Stored VERBATIM — untrimmed, unnormalized. A trailing space is a legal
    // POSIX filename character, so "cleaning" the path could break it.
    originPath = rawOriginPath;
  }

  // Issue #257 D5: an optional kind and an optional list of parent projects.
  // Absent is the norm and is not the same as empty — an omitted `partOf`
  // asks for no links at all, and the route forwards neither field when the
  // body did not carry it, so a pre-#257 body is handled byte-identically.
  const out: { name: string; originPath?: string; kind?: { value: unknown }; partOf?: string[]; datastore?: string } = {
    name: trimmed,
  };
  if (originPath !== undefined) out.originPath = originPath;
  if (Object.prototype.hasOwnProperty.call(raw, "kind")) out.kind = { value: raw["kind"] };

  const rawPartOf = raw["partOf"];
  if (rawPartOf !== undefined) {
    if (!Array.isArray(rawPartOf)) {
      return { ok: false, error: '"partOf" must be an array of workspace ids' };
    }
    if (rawPartOf.length > CREATE_PART_OF_MAX) {
      return { ok: false, error: `"partOf" must name at most ${CREATE_PART_OF_MAX} workspaces` };
    }
    const ids: string[] = [];
    for (const entry of rawPartOf) {
      if (typeof entry !== "string" || entry.trim() === "") {
        return { ok: false, error: '"partOf" entries must be non-empty strings' };
      }
      ids.push(entry);
    }
    out.partOf = ids;
  }

  const rawDatastore = raw["datastore"];
  if (rawDatastore !== undefined) {
    if (typeof rawDatastore !== "string" || rawDatastore === "" || rawDatastore.length > CREATE_DATASTORE_ID_MAX) {
      return { ok: false, error: `"datastore" must be a non-empty string of at most ${CREATE_DATASTORE_ID_MAX} characters` };
    }
    out.datastore = rawDatastore;
  }

  return { ok: true, value: out };
}

const ATTACH_CLOUD_BODY_KEYS = new Set(["cloudWorkspaceId", "path"]);

export function tryParseAttachCloudBody(
  raw: unknown
): ParseResult<{ cloudWorkspaceId: string; path: string }> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, ATTACH_CLOUD_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const cloudWorkspaceId = requireString(raw, "cloudWorkspaceId");
  if (cloudWorkspaceId === null || cloudWorkspaceId === "") {
    return { ok: false, error: '"cloudWorkspaceId" must be a non-empty string' };
  }

  const path = requireString(raw, "path");
  if (path === null || path === "") {
    return { ok: false, error: '"path" must be a non-empty string' };
  }

  return { ok: true, value: { cloudWorkspaceId, path } };
}

const PATCH_WORKSPACE_BODY_KEYS = new Set([
  "syncEnabled",
  "kind",
  // Phase 4: the local-assistant switches are gone (draftmesh.policy.yml
  // governs agents); a body carrying one is an unknown-key 400.
  // Issue #707: the skill install gate, wrapped like `kind`.
  "skillInstallGate",
]);

/**
 * PATCH /v1/workspaces/{ws} body (issue #257 D1) — the sync toggle
 * widened to carry the workspace's kind.
 *
 * EVERY field is optional, but at least one must be present: an empty body
 * used to be a 400 (`syncEnabled` was required) and stays one, so a client
 * that sends `{}` still learns it asked for nothing rather than getting a
 * silent 200.
 *
 * `kind` comes back WRAPPED and unvalidated, exactly as the register body
 * carries it: presence is what the wrapper encodes (a present `null` clears
 * the kind, an absent key leaves it alone), and validating the value here
 * would collapse `kind_invalid` into this parser's single `bad_request`.
 *
 * Issue #707: `skillInstallGate` comes back wrapped the same way, for the
 * same reason — a present `null` clears the fact, and
 * the route validates the value and answers its own tagged refusal.
 */
export function tryParsePatchWorkspaceBody(
  raw: unknown
): ParseResult<{
  syncEnabled?: boolean;
  kind?: { value: unknown };
  skillInstallGate?: { value: unknown };
}> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, PATCH_WORKSPACE_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const out: {
    syncEnabled?: boolean;
    kind?: { value: unknown };
    skillInstallGate?: { value: unknown };
  } = {};

  if ("syncEnabled" in raw) {
    const syncEnabled = raw["syncEnabled"];
    if (typeof syncEnabled !== "boolean") {
      return { ok: false, error: '"syncEnabled" must be a boolean' };
    }
    out.syncEnabled = syncEnabled;
  }

  if ("kind" in raw) out.kind = { value: raw["kind"] };
  if ("skillInstallGate" in raw) out.skillInstallGate = { value: raw["skillInstallGate"] };

  if (
    out.syncEnabled === undefined &&
    out.kind === undefined &&
    out.skillInstallGate === undefined
  ) {
    return {
      ok: false,
      error: 'body must set "syncEnabled", "kind" and/or "skillInstallGate"',
    };
  }

  return { ok: true, value: out };
}

// ---------------------------------------------------------------------------
// Rollback validator
// ---------------------------------------------------------------------------

const ROLLBACK_BODY_KEYS = new Set(["versionId"]);

export interface RollbackBody {
  /** Opaque version token to restore (rollback-as-new-version). */
  versionId: string;
}

export function tryParseRollbackBody(raw: unknown): ParseResult<RollbackBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, ROLLBACK_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const versionId = requireString(raw, "versionId");
  if (versionId === null || versionId === "") {
    return { ok: false, error: '"versionId" must be a non-empty string' };
  }

  return { ok: true, value: { versionId } };
}

// ---------------------------------------------------------------------------
// Embed-image validator (issue #478, spec phone-image-upload D5)
// ---------------------------------------------------------------------------

const EMBED_IMAGE_BODY_KEYS = new Set(["baseVersionId", "src", "alt", "after"]);
const EMBED_IMAGE_AFTER_KEYS = new Set(["quote", "spliceByteOffset"]);

export interface EmbedImageBody {
  /** The version the client read — REQUIRED: an embed never creates a document. */
  baseVersionId: string;
  /** `images/<name>.(png|jpg|gif|webp)`, the shape `uploadImageAsset` returns. */
  src: string;
  /** 0–120 characters, none of `[ ] \ < >` or line breaks (isValidEmbedImageAlt). */
  alt: string;
  /**
   * The passage to follow (the phone's AnchorHint). An empty or whitespace
   * quote is ACCEPTED here and answered 409 anchor_not_found by the planner —
   * that is the contract's answer for it, not a malformed body.
   */
  after?: { quote: string; spliceByteOffset: number };
}

export function tryParseEmbedImageBody(raw: unknown): ParseResult<EmbedImageBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, EMBED_IMAGE_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const baseVersionId = requireString(raw, "baseVersionId");
  if (baseVersionId === null || baseVersionId === "") {
    return { ok: false, error: '"baseVersionId" must be a non-empty string' };
  }

  const src = requireString(raw, "src");
  if (src === null || !isValidEmbedImageSrc(src)) {
    return { ok: false, error: '"src" must be an images/ path ending .png, .jpg, .gif or .webp' };
  }

  const alt = requireString(raw, "alt");
  if (alt === null || !isValidEmbedImageAlt(alt)) {
    return { ok: false, error: '"alt" must be at most 120 characters with no [ ] \\ < > or line breaks' };
  }

  const result: EmbedImageBody = { baseVersionId, src, alt };

  const rawAfter = raw["after"];
  if (rawAfter !== undefined) {
    if (!isPlainObject(rawAfter)) {
      return { ok: false, error: '"after" must be a plain object' };
    }
    const unknownAfter = checkUnknownKeys(rawAfter, EMBED_IMAGE_AFTER_KEYS);
    if (unknownAfter !== null) {
      return { ok: false, error: `after unknown key: "${unknownAfter}"` };
    }
    const quote = requireString(rawAfter, "quote");
    if (quote === null) {
      return { ok: false, error: '"after.quote" must be a string' };
    }
    const rawOffset = rawAfter["spliceByteOffset"];
    if (typeof rawOffset !== "number" || !Number.isInteger(rawOffset) || rawOffset < 0) {
      return { ok: false, error: '"after.spliceByteOffset" must be a non-negative integer' };
    }
    result.after = { quote, spliceByteOffset: rawOffset };
  }

  return { ok: true, value: result };
}

// ---------------------------------------------------------------------------
// Sign-in validator (DENG-002)
// ---------------------------------------------------------------------------

const SIGN_IN_BODY_KEYS = new Set(["credential"]);

export interface SignInBody {
  /** Opaque credential passed verbatim to engine.signIn — never parsed/logged. */
  credential: string;
}

export function tryParseSignInBody(raw: unknown): ParseResult<SignInBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, SIGN_IN_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const credential = requireString(raw, "credential");
  if (credential === null || credential === "") {
    return { ok: false, error: '"credential" must be a non-empty string' };
  }

  return { ok: true, value: { credential } };
}

// ---------------------------------------------------------------------------
// Resolve-conflict validator (DENG-003)
//
// Shallow trust-boundary validation only: the body must be { resolution } where
// resolution is { doc_path: string, choices: [...] }. Deep region/choice
// validation (verbs, completeness, duplicates) is delegated to the engine's
// validateResolution inside applyResolution.
// ---------------------------------------------------------------------------

const RESOLVE_BODY_KEYS = new Set(["resolution"]);
const RESOLUTION_KEYS = new Set(["doc_path", "choices"]);
const RESOLUTION_CHOICE_KEYS = new Set(["conflict_id", "verb", "custom_text"]);

export interface ResolveChoice {
  conflict_id: string;
  verb: ConflictResolutionVerb;
  custom_text?: string;
}

export interface ResolveResolution {
  doc_path: string;
  choices: ResolveChoice[];
}

export interface ResolveBody {
  resolution: ResolveResolution;
}

export function tryParseResolveBody(raw: unknown): ParseResult<ResolveBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, RESOLVE_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const rawResolution = raw["resolution"];
  if (!isPlainObject(rawResolution)) {
    return { ok: false, error: '"resolution" must be a plain object' };
  }

  const unknownRes = checkUnknownKeys(rawResolution, RESOLUTION_KEYS);
  if (unknownRes !== null) {
    return { ok: false, error: `resolution unknown key: "${unknownRes}"` };
  }

  const docPath = requireString(rawResolution, "doc_path");
  if (docPath === null) {
    return { ok: false, error: '"resolution.doc_path" must be a string' };
  }

  const rawChoices = rawResolution["choices"];
  if (!Array.isArray(rawChoices)) {
    return { ok: false, error: '"resolution.choices" must be an array' };
  }

  const choices: ResolveChoice[] = [];
  for (let i = 0; i < rawChoices.length; i++) {
    const rawChoice = rawChoices[i];
    if (!isPlainObject(rawChoice)) {
      return { ok: false, error: `resolution.choices[${i}] must be a plain object` };
    }
    const unknownChoice = checkUnknownKeys(rawChoice, RESOLUTION_CHOICE_KEYS);
    if (unknownChoice !== null) {
      return { ok: false, error: `resolution.choices[${i}] unknown key: "${unknownChoice}"` };
    }
    const conflictId = requireString(rawChoice, "conflict_id");
    if (conflictId === null) {
      return { ok: false, error: `resolution.choices[${i}].conflict_id must be a string` };
    }
    const verb = requireString(rawChoice, "verb");
    if (verb === null || !RESOLUTION_VERB_SET.has(verb)) {
      return { ok: false, error: `resolution.choices[${i}].verb must be a valid resolution verb` };
    }
    const choice: ResolveChoice = { conflict_id: conflictId, verb: verb as ConflictResolutionVerb };
    if ("custom_text" in rawChoice) {
      const ct = rawChoice["custom_text"];
      if (typeof ct !== "string") {
        return { ok: false, error: `resolution.choices[${i}].custom_text must be a string` };
      }
      choice.custom_text = ct;
    }
    choices.push(choice);
  }

  return { ok: true, value: { resolution: { doc_path: docPath, choices } } };
}

// ---------------------------------------------------------------------------
// Marker mutation validators
// ---------------------------------------------------------------------------

// Maximum length for untrusted strings that flow into git commit author fields.
const MAX_PRINCIPAL_FIELD_LENGTH = 512;
// Reject any C0 control character (U+0000–U+001F) and DEL (U+007F) — these
// include newlines and carriage returns, which would corrupt a git author line.
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** Returns false if the string contains control characters or exceeds the length cap. */
function isValidPrincipalField(s: string): boolean {
  return s.length <= MAX_PRINCIPAL_FIELD_LENGTH && !CONTROL_CHAR_RE.test(s);
}

const PRINCIPAL_REF_KEYS = new Set(["name", "principalId", "principalKind", "groupId"]);

/** Strict PrincipalRef body validator — HTTP boundary: malformed refs → error.
 *  `allowGroup` is true only for mentions[]: a group ref (`groupId` set, XOR
 *  with principalId/principalKind) anywhere else — assignedTo — is a 400. */
function tryParsePrincipalRef(raw: unknown, label: string, allowGroup: boolean): ParseResult<PrincipalRef> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: `"${label}" must be a plain object` };
  }
  const unknown = checkUnknownKeys(raw, PRINCIPAL_REF_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `${label} unknown key: "${unknown}"` };
  }
  const name = requireString(raw, "name");
  if (name === null || name === "") {
    return { ok: false, error: `"${label}.name" must be a non-empty string` };
  }
  if (!isValidPrincipalField(name)) {
    return { ok: false, error: `"${label}.name" must not contain control characters and must be ≤512 chars` };
  }
  const ref: PrincipalRef = { name };
  const principalId = raw["principalId"];
  if (principalId !== undefined) {
    if (typeof principalId !== "string" || principalId === "" || !isValidPrincipalField(principalId)) {
      return { ok: false, error: `"${label}.principalId" must be a non-empty string without control characters, ≤512 chars` };
    }
    ref.principalId = principalId;
  }
  const principalKind = raw["principalKind"];
  if (principalKind !== undefined) {
    if (typeof principalKind !== "string" || !PRINCIPAL_KINDS.has(principalKind)) {
      return { ok: false, error: `"${label}.principalKind" must be user|service_account|agent` };
    }
    ref.principalKind = principalKind as PrincipalKind;
  }
  const groupId = raw["groupId"];
  if (groupId !== undefined) {
    if (!allowGroup) {
      return { ok: false, error: `"${label}" must not be a group ref (groupId is only valid in mentions)` };
    }
    if (typeof groupId !== "string" || groupId === "" || !isValidPrincipalField(groupId)) {
      return { ok: false, error: `"${label}.groupId" must be a non-empty string without control characters, ≤512 chars` };
    }
    if (ref.principalId !== undefined || ref.principalKind !== undefined) {
      return { ok: false, error: `"${label}" must not combine groupId with principalId/principalKind` };
    }
    ref.groupId = groupId;
  }
  return { ok: true, value: ref };
}

function tryParseMentions(raw: unknown, label: string): ParseResult<PrincipalRef[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, error: `"${label}" must be an array` };
  }
  const refs: PrincipalRef[] = [];
  for (const r of raw) {
    const res = tryParsePrincipalRef(r, `${label}[]`, true);
    if (!res.ok) return res;
    refs.push(res.value);
  }
  return { ok: true, value: refs };
}

// The types a client may CREATE. "approval" stays out: a decision record is
// POST /approvals-only, because computeApproval owns latest-wins and the
// content-hash invariant.
const MARKER_TYPES: ReadonlySet<string> = new Set([
  "comment",
  "question",
  "answer",
  "suggestion",
  "approval_request",
]);

// Deliberately wider than the create set: a recorded approval is queryable even
// though it cannot be created through the marker route.
const MARKERS_QUERY_TYPES: ReadonlySet<string> = new Set([...MARKER_TYPES, "approval"]);
const PRINCIPAL_KINDS: ReadonlySet<string> = new Set([
  "user",
  "service_account",
  "agent",
]);

type SuppliedAuthor = { author?: string | null; principalKind?: PrincipalKind; principalId?: string };

/**
 * The optional supplied-author trio — `author`, `principalKind`,
 * `principalId` — shared by the save, marker, reply and summary bodies, so the
 * four routes cannot drift in what they accept. `prefix` is the field label
 * in the error strings (`"addReply."` for the nested reply object). Every
 * field is optional and additive; `author: null` is an explicit "anonymous".
 */
function tryParseSuppliedAuthor(raw: Record<string, unknown>, prefix = ""): ParseResult<SuppliedAuthor> {
  const out: SuppliedAuthor = {};
  const rawAuthor = raw["author"];
  if (rawAuthor !== undefined) {
    if (rawAuthor === null) {
      out.author = null;
    } else if (typeof rawAuthor === "string") {
      if (!isValidPrincipalField(rawAuthor)) {
        return { ok: false, error: `"${prefix}author" must not contain control characters and must be ≤512 chars` };
      }
      out.author = rawAuthor;
    } else {
      return { ok: false, error: `"${prefix}author" must be a string or null` };
    }
  }
  const rawPrincipalKind = raw["principalKind"];
  if (rawPrincipalKind !== undefined) {
    if (typeof rawPrincipalKind !== "string" || !PRINCIPAL_KINDS.has(rawPrincipalKind)) {
      return { ok: false, error: `"${prefix}principalKind" must be user|service_account|agent` };
    }
    out.principalKind = rawPrincipalKind as PrincipalKind;
  }
  const rawPrincipalId = raw["principalId"];
  if (rawPrincipalId !== undefined) {
    if (typeof rawPrincipalId !== "string" || rawPrincipalId.length === 0) {
      return { ok: false, error: `"${prefix}principalId" must be a non-empty string` };
    }
    if (!isValidPrincipalField(rawPrincipalId)) {
      return { ok: false, error: `"${prefix}principalId" must not contain control characters and must be ≤512 chars` };
    }
    out.principalId = rawPrincipalId;
  }
  return { ok: true, value: out };
}
const MARKER_STATUSES: ReadonlySet<string> = new Set(["open", "resolved"]);

const ADD_MARKER_BODY_KEYS = new Set([
  "baseVersionId",
  "type",
  "anchor",
  "payload",
  "author",
  "principalKind",
  "principalId",
  "mentions",
  "assignedTo",
  // Phase 4: the request-level requirement ("human" | "addressee"). Whether
  // the marker type may carry it is the engine's check, not this parser's.
  "requires",
]);
const ANCHOR_KEYS = new Set(["quote", "spliceByteOffset"]);

const DESCRIBE_BODY_KEYS = new Set(["contentHash", "summary", "author", "principalKind", "principalId"]);

/**
 * PUT …/docs/{path}/summary (issue #246, slice 5). Shape only: the summary's
 * own rules (plain text, length, control characters) and the hash check are
 * the engine's `parseDescribeDocRequest` / `describeDoc`, shared with the
 * MCP tool. The optional author trio goes through the one parser the marker
 * and save paths use.
 */
export function tryParseDescribeBody(raw: unknown): ParseResult<WorkspaceMapDescribeBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }
  const unknown = checkUnknownKeys(raw, DESCRIBE_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }
  const contentHash = requireString(raw, "contentHash");
  if (contentHash === null) {
    return { ok: false, error: '"contentHash" must be a string' };
  }
  const summary = requireString(raw, "summary");
  if (summary === null) {
    return { ok: false, error: '"summary" must be a string' };
  }
  const result: WorkspaceMapDescribeBody = { contentHash, summary };

  const who = tryParseSuppliedAuthor(raw);
  if (!who.ok) return who;
  Object.assign(result, who.value);
  return { ok: true, value: result };
}

export function tryParseAddMarkerBody(raw: unknown): ParseResult<AddMarkerBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, ADD_MARKER_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const baseVersionId = requireString(raw, "baseVersionId");
  if (baseVersionId === null) {
    return { ok: false, error: '"baseVersionId" must be a string' };
  }

  const type = raw["type"];
  if (typeof type !== "string" || !MARKER_TYPES.has(type)) {
    return { ok: false, error: '"type" must be comment|question|answer|suggestion|approval_request' };
  }

  const rawAnchor = raw["anchor"];
  if (!isPlainObject(rawAnchor)) {
    return { ok: false, error: '"anchor" must be a plain object' };
  }
  const unknownAnchor = checkUnknownKeys(rawAnchor, ANCHOR_KEYS);
  if (unknownAnchor !== null) {
    return { ok: false, error: `anchor unknown key: "${unknownAnchor}"` };
  }
  const quote = requireString(rawAnchor, "quote");
  if (quote === null) {
    return { ok: false, error: '"anchor.quote" must be a string' };
  }
  const rawSpliceOffset = rawAnchor["spliceByteOffset"];
  if (
    typeof rawSpliceOffset !== "number" ||
    !Number.isInteger(rawSpliceOffset) ||
    rawSpliceOffset < 0
  ) {
    return { ok: false, error: '"anchor.spliceByteOffset" must be a non-negative integer' };
  }

  // Validate payload by delegating to contracts — build a minimal envelope
  const payloadEnv = { type, id: "pending", payload: raw["payload"] };
  const envelopeResult = tryParseMarkerEnvelope(payloadEnv);
  if (!envelopeResult.ok) {
    return { ok: false, error: envelopeResult.error };
  }
  const validatedPayload = envelopeResult.value.payload;

  const result: AddMarkerBody = {
    baseVersionId,
    type: type as MarkerType,
    anchor: { quote, spliceByteOffset: rawSpliceOffset },
    payload: validatedPayload,
  };

  const who = tryParseSuppliedAuthor(raw);
  if (!who.ok) return who;
  Object.assign(result, who.value);

  const rawMentions = raw["mentions"];
  if (rawMentions !== undefined) {
    const mres = tryParseMentions(rawMentions, "mentions");
    if (!mres.ok) return mres;
    result.mentions = mres.value;
  }

  const rawAssignedTo = raw["assignedTo"];
  if (rawAssignedTo !== undefined) {
    const ares = tryParsePrincipalRef(rawAssignedTo, "assignedTo", false);
    if (!ares.ok) return ares;
    result.assignedTo = ares.value;
  }

  if ("requires" in raw) {
    const rawRequires = raw["requires"];
    if (!isMarkerRequirement(rawRequires)) {
      return { ok: false, error: '"requires" must be human|addressee' };
    }
    result.requires = rawRequires;
  }

  return { ok: true, value: result };
}

const PATCH_MARKER_BODY_KEYS = new Set([
  "baseVersionId", "addReply", "status", "payload", "assignedTo", "action", "reason", "editReply", "withdrawReply",
  // Phase 4: raise, lower or (null) lift the marker's requirement.
  "requires",
]);
const ADD_REPLY_KEYS = new Set(["text", "author", "principalKind", "principalId", "mentions"]);
// #1188: no author keys. Who wrote the reply is the stored stamp's to say,
// and the engine checks it against the host-vouched caller, never the wire.
const EDIT_REPLY_KEYS = new Set(["replyId", "text", "mentions"]);
const WITHDRAW_REPLY_KEYS = new Set(["replyId"]);
const SUGGESTION_ACTIONS: ReadonlySet<string> = new Set(["accept", "reject"]);

export function tryParsePatchMarkerBody(raw: unknown): ParseResult<PatchMarkerBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, PATCH_MARKER_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const baseVersionId = requireString(raw, "baseVersionId");
  if (baseVersionId === null) {
    return { ok: false, error: '"baseVersionId" must be a string' };
  }

  const result: PatchMarkerBody = { baseVersionId };

  const rawAddReply = raw["addReply"];
  if (rawAddReply !== undefined) {
    if (!isPlainObject(rawAddReply)) {
      return { ok: false, error: '"addReply" must be a plain object' };
    }
    const unknownReply = checkUnknownKeys(rawAddReply, ADD_REPLY_KEYS);
    if (unknownReply !== null) {
      return { ok: false, error: `addReply unknown key: "${unknownReply}"` };
    }
    const text = requireString(rawAddReply, "text");
    if (text === null) {
      return { ok: false, error: '"addReply.text" must be a string' };
    }
    const replyObj: NonNullable<PatchMarkerBody["addReply"]> = { text };

    const who = tryParseSuppliedAuthor(rawAddReply, "addReply.");
    if (!who.ok) return who;
    Object.assign(replyObj, who.value);

    const rawReplyMentions = rawAddReply["mentions"];
    if (rawReplyMentions !== undefined) {
      const mres = tryParseMentions(rawReplyMentions, "addReply.mentions");
      if (!mres.ok) return mres;
      replyObj.mentions = mres.value;
    }

    result.addReply = replyObj;
  }

  const rawStatus = raw["status"];
  if (rawStatus !== undefined) {
    if (typeof rawStatus !== "string" || !MARKER_STATUSES.has(rawStatus)) {
      return { ok: false, error: '"status" must be open|resolved' };
    }
    result.status = rawStatus as MarkerStatus;
  }

  const rawPayload = raw["payload"];
  if (rawPayload !== undefined) {
    if (!isPlainObject(rawPayload)) {
      return { ok: false, error: '"payload" must be a plain object' };
    }
    // Type-specific payload validation happens in the handler (marker type is known there)
    result.payload = rawPayload as unknown as MarkerPayload;
  }

  const rawAssignedTo = raw["assignedTo"];
  if (rawAssignedTo !== undefined) {
    if (rawAssignedTo === null) {
      result.assignedTo = null;
    } else {
      const ares = tryParsePrincipalRef(rawAssignedTo, "assignedTo", false);
      if (!ares.ok) return ares;
      result.assignedTo = ares.value;
    }
  }

  // Phase 4: `requires` — "human" | "addressee" raises or lowers, a present
  // `null` lifts. The policy decorator judges who may lower or lift.
  if ("requires" in raw) {
    const rawRequires = raw["requires"];
    if (rawRequires !== null && !isMarkerRequirement(rawRequires)) {
      return { ok: false, error: '"requires" must be human|addressee|null' };
    }
    result.requires = rawRequires;
  }

  const rawAction = raw["action"];
  if (rawAction !== undefined) {
    if (typeof rawAction !== "string" || !SUGGESTION_ACTIONS.has(rawAction)) {
      return { ok: false, error: '"action" must be accept|reject' };
    }
    if (result.addReply !== undefined || result.status !== undefined || result.payload !== undefined || result.assignedTo !== undefined || result.requires !== undefined) {
      return { ok: false, error: "action cannot be combined with other operations" };
    }
    result.action = rawAction as "accept" | "reject";
  }

  // Reject only (#1171): the decider's optional reason. A non-string or
  // over-cap reason is refused. Whitespace-only means absent (as on the MCP
  // door); a real reason without an action, or with an accept, is refused —
  // not ignored — so a caller learns.
  if (raw["reason"] !== undefined) {
    const reason = normalizeRejectReason(raw["reason"]);
    if (!reason.ok) return { ok: false, error: `"reason": ${reason.error}` };
    if (reason.value !== undefined) {
      if (result.action === undefined) {
        return { ok: false, error: '"reason" requires "action": "reject"' };
      }
      if (result.action !== "reject") {
        return { ok: false, error: '"reason" applies only to reject' };
      }
      result.reason = reason.value;
    }
  }

  // #1188: editReply / withdrawReply — the caller's own reply, by its id.
  const rawEditReply = raw["editReply"];
  if (rawEditReply !== undefined) {
    if (!isPlainObject(rawEditReply)) {
      return { ok: false, error: '"editReply" must be a plain object' };
    }
    const unknownEdit = checkUnknownKeys(rawEditReply, EDIT_REPLY_KEYS);
    if (unknownEdit !== null) {
      return { ok: false, error: `editReply unknown key: "${unknownEdit}"` };
    }
    const replyId = requireString(rawEditReply, "replyId");
    if (replyId === null || replyId === "") {
      return { ok: false, error: '"editReply.replyId" must be a non-empty string' };
    }
    const text = requireString(rawEditReply, "text");
    if (text === null) {
      return { ok: false, error: '"editReply.text" must be a string' };
    }
    const editObj: NonNullable<PatchMarkerBody["editReply"]> = { replyId, text };
    const rawEditMentions = rawEditReply["mentions"];
    if (rawEditMentions !== undefined) {
      const mres = tryParseMentions(rawEditMentions, "editReply.mentions");
      if (!mres.ok) return mres;
      editObj.mentions = mres.value;
    }
    result.editReply = editObj;
  }

  const rawWithdrawReply = raw["withdrawReply"];
  if (rawWithdrawReply !== undefined) {
    if (!isPlainObject(rawWithdrawReply)) {
      return { ok: false, error: '"withdrawReply" must be a plain object' };
    }
    const unknownWithdraw = checkUnknownKeys(rawWithdrawReply, WITHDRAW_REPLY_KEYS);
    if (unknownWithdraw !== null) {
      return { ok: false, error: `withdrawReply unknown key: "${unknownWithdraw}"` };
    }
    const replyId = requireString(rawWithdrawReply, "replyId");
    if (replyId === null || replyId === "") {
      return { ok: false, error: '"withdrawReply.replyId" must be a non-empty string' };
    }
    result.withdrawReply = { replyId };
  }

  // Each stands alone: an edit or a withdraw names one reply and changes
  // nothing else, so combining it with another mutation (or with the other
  // one) is refused rather than half-applied. `reason` is checked on its raw
  // presence: a reason only ever rides an action.
  if (result.editReply !== undefined || result.withdrawReply !== undefined) {
    if (
      (result.editReply !== undefined && result.withdrawReply !== undefined) ||
      result.addReply !== undefined ||
      result.status !== undefined ||
      result.payload !== undefined ||
      result.assignedTo !== undefined ||
      result.requires !== undefined ||
      result.action !== undefined ||
      raw["reason"] !== undefined
    ) {
      return { ok: false, error: "editReply and withdrawReply cannot be combined with other operations" };
    }
  }

  // At least one of addReply / status / payload / assignedTo / requires /
  // action / editReply / withdrawReply must be present
  if (
    result.addReply === undefined &&
    result.status === undefined &&
    result.payload === undefined &&
    result.assignedTo === undefined &&
    result.requires === undefined &&
    result.action === undefined &&
    result.editReply === undefined &&
    result.withdrawReply === undefined
  ) {
    return {
      ok: false,
      error: "at least one of addReply, status, payload, assignedTo, requires, action, editReply, or withdrawReply must be present",
    };
  }

  return { ok: true, value: result };
}

// ---------------------------------------------------------------------------
// Approval POST body parser (feat-2026-07-16-signoff)
// ---------------------------------------------------------------------------
// Approvals (feat-2026-07-16-signoff). `author` / `principalKind` /
// `principalId` are in the allowed-keys set so a client that sends them is
// not 400'd — but they are DELIBERATELY never read: an approval's author is
// always the daemon's resolved local principal (spec D5 / AC7). "Ignores any
// author on the wire" means ignore, not reject.
const APPROVAL_BODY_KEYS = new Set([
  "decision", "note", "baseVersionId", "author", "principalKind", "principalId",
]);
const APPROVAL_DECISIONS: ReadonlySet<string> = new Set(["approved", "changes_requested"]);

export function tryParseApprovalBody(raw: unknown): ParseResult<ApprovalBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }
  const unknown = checkUnknownKeys(raw, APPROVAL_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }
  const decision = raw["decision"];
  if (typeof decision !== "string" || !APPROVAL_DECISIONS.has(decision)) {
    return { ok: false, error: '"decision" must be approved|changes_requested' };
  }
  const baseVersionId = requireString(raw, "baseVersionId");
  if (baseVersionId === null) {
    return { ok: false, error: '"baseVersionId" must be a string' };
  }
  const result: ApprovalBody = { decision: decision as ApprovalBody["decision"], baseVersionId };
  const note = raw["note"];
  if (note !== undefined) {
    if (typeof note !== "string") return { ok: false, error: '"note" must be a string' };
    result.note = note;
  }
  return { ok: true, value: result };
}

// ---------------------------------------------------------------------------
// Markers cross-doc query validator (threaded-replies spec 2026-07-04)
// ---------------------------------------------------------------------------

const MARKERS_QUERY_KEYS = new Set(["assignedTo", "mentions", "status", "type"]);

export function tryParseMarkersQuery(params: URLSearchParams): ParseResult<MarkersQueryParams> {
  for (const key of params.keys()) {
    if (!MARKERS_QUERY_KEYS.has(key)) {
      return { ok: false, error: `unknown query param: "${key}"` };
    }
  }
  const result: MarkersQueryParams = {};
  const assignedTo = params.get("assignedTo");
  if (assignedTo !== null) {
    if (assignedTo === "" || !isValidPrincipalField(assignedTo)) {
      return { ok: false, error: '"assignedTo" must be a non-empty principalId or "me"' };
    }
    result.assignedTo = assignedTo;
  }
  const mentions = params.get("mentions");
  if (mentions !== null) {
    if (mentions === "" || !isValidPrincipalField(mentions)) {
      return { ok: false, error: '"mentions" must be a non-empty principalId or "me"' };
    }
    result.mentions = mentions;
  }
  const status = params.get("status");
  if (status !== null) {
    if (!MARKER_STATUSES.has(status)) {
      return { ok: false, error: '"status" must be open|resolved' };
    }
    result.status = status as MarkerStatus;
  }
  const type = params.get("type");
  if (type !== null) {
    if (!MARKERS_QUERY_TYPES.has(type)) {
      return { ok: false, error: '"type" must be comment|question|answer|suggestion|approval_request|approval' };
    }
    result.type = type as MarkerType;
  }
  return { ok: true, value: result };
}

// ---------------------------------------------------------------------------
// Workspace search body validator (SEARCH-001 Phase A)
// ---------------------------------------------------------------------------
// SHAPE ONLY, deliberately. `searchDocs` (packages/engine/src/docs/search.ts)
// already owns the RANGE rules — it trims `query` before measuring it and
// validates `limit` as an integer in 1..200 — and duplicating them here would
// create a second, subtly different gate: a raw 513-character query ending in
// whitespace trims to 512 and the engine accepts it, so a raw-length check
// here would 400 a request the engine considers valid. Both layers answer 400
// either way, so the only reachable bug is this parser rejecting something the
// engine would have taken. It therefore checks types and key names only and
// lets the engine produce the range errors (with its own `detail` string).
//
// `mode` is the one exception: an unknown mode is a key-vocabulary question,
// which is this module's job, and rejecting it here keeps the parsed value
// honestly typed as SearchMode. A VALID-but-unwired mode ("semantic") passes
// straight through so the engine can answer "semantic search is not available".

const SEARCH_BODY_KEYS = new Set(["query", "mode", "limit", "folder", "correctTypos"]);
const SEARCH_MODES: ReadonlySet<string> = new Set<SearchMode>(["name", "text", "semantic"]);

export function tryParseSearchBody(raw: unknown): ParseResult<SearchRequestBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, SEARCH_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const query = requireString(raw, "query");
  if (query === null) {
    return { ok: false, error: '"query" must be a string' };
  }

  const mode = raw["mode"];
  if (typeof mode !== "string" || !SEARCH_MODES.has(mode)) {
    return { ok: false, error: '"mode" must be name|text|semantic' };
  }

  const result: SearchRequestBody = { query, mode: mode as SearchMode };

  const limit = raw["limit"];
  if (limit !== undefined) {
    // Type only — the engine decides whether the NUMBER is in range.
    if (typeof limit !== "number") {
      return { ok: false, error: '"limit" must be a number' };
    }
    result.limit = limit;
  }

  const folder = raw["folder"];
  if (folder !== undefined) {
    if (typeof folder !== "string") return { ok: false, error: '"folder" must be a string' };
    result.folder = folder;
  }

  const correctTypos = raw["correctTypos"];
  if (correctTypos !== undefined) {
    if (typeof correctTypos !== "boolean") return { ok: false, error: '"correctTypos" must be a boolean' };
    result.correctTypos = correctTypos;
  }

  return { ok: true, value: result };
}

// ---------------------------------------------------------------------------
// Rename validator
// ---------------------------------------------------------------------------

const RENAME_BODY_KEYS = new Set(["from", "to", "baseVersionId"]);

export function tryParseRenameBody(raw: unknown): ParseResult<RenameBody> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, RENAME_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const from = requireString(raw, "from");
  if (from === null || from === "") {
    return { ok: false, error: '"from" must be a non-empty string' };
  }

  const to = requireString(raw, "to");
  if (to === null || to === "") {
    return { ok: false, error: '"to" must be a non-empty string' };
  }

  const baseVersionId = requireString(raw, "baseVersionId");
  if (baseVersionId === null) {
    return { ok: false, error: '"baseVersionId" must be a string' };
  }

  return { ok: true, value: { from, to, baseVersionId } };
}

// ---------------------------------------------------------------------------
// Identity rename validator (IDENT-001)
// ---------------------------------------------------------------------------

const PUT_IDENTITY_BODY_KEYS = new Set(["displayName"]);

const MAX_PUT_IDENTITY_DISPLAY_NAME_LENGTH = 120;

export function tryParsePutIdentityBody(
  raw: unknown
): ParseResult<{ displayName: string }> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, PUT_IDENTITY_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const displayName = requireString(raw, "displayName");
  if (displayName === null) {
    return { ok: false, error: '"displayName" must be a string' };
  }

  const trimmed = displayName.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: '"displayName" must not be empty after trimming' };
  }

  if (trimmed.length > MAX_PUT_IDENTITY_DISPLAY_NAME_LENGTH) {
    return {
      ok: false,
      error: `"displayName" must be at most ${MAX_PUT_IDENTITY_DISPLAY_NAME_LENGTH} characters`,
    };
  }

  return { ok: true, value: { displayName: trimmed } };
}

// ---------------------------------------------------------------------------
// User-settings validator (PUT /v1/settings)
// ---------------------------------------------------------------------------

const PUT_SETTINGS_BODY_KEYS = new Set(["workspacesDir"]);

/**
 * `workspacesDir` is REQUIRED and tri-valued in intent: an absolute path sets
 * the directory, an explicit null clears it back to the daemon default. An
 * absent key is neither, so it is a 400 rather than a silent clear — the
 * distinction only survives if the parser refuses to guess. A relative path is
 * rejected because the daemon resolves it against its own cwd, not the user's.
 */
export function tryParsePutSettingsBody(
  raw: unknown
): ParseResult<{ workspacesDir: string | null }> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, PUT_SETTINGS_BODY_KEYS);
  if (unknown !== null) {
    return { ok: false, error: `unknown key: "${unknown}"` };
  }

  const value = raw["workspacesDir"];
  if (value === null) {
    return { ok: true, value: { workspacesDir: null } };
  }
  if (typeof value !== "string" || value === "") {
    return { ok: false, error: '"workspacesDir" must be a non-empty string or null' };
  }
  if (!isAbsolute(value)) {
    return { ok: false, error: '"workspacesDir" must be an absolute path' };
  }

  return { ok: true, value: { workspacesDir: value } };
}

// ---------------------------------------------------------------------------
// POST /v1/diagnostics/events — client beacon batches (OBS-002).
//
// This body crosses a trust boundary that no other daemon route does: the
// client is asserting free-form-looking diagnostic facts about itself, and the
// destination is an append-only log a human will later read. So the parse is
// deliberately the strictest on the surface — a closed name set (rejected, not
// stored, when unknown), flat scalar tags only, and hard caps on key count and
// string length. A record that reaches the sink is small, shallow, and named
// from a list the daemon already knows.
//
// `code` distinguishes the two terminal answers the story specifies: 400 for a
// malformed batch, 413 for one that is over the event cap. Both are atomic —
// nothing is appended unless the WHOLE batch parses.
// ---------------------------------------------------------------------------

export type DiagnosticsParseFailure = {
  code: "bad_request" | "payload_too_large";
  error: string;
};
export type DiagnosticsParseResult<T> =
  | { ok: true; value: T }
  | ({ ok: false } & DiagnosticsParseFailure);

const DIAGNOSTICS_BATCH_KEYS = new Set(["events", "dropped"]);
const DIAGNOSTICS_EVENT_KEYS = new Set(["name", "at", "tags"]);

/** A non-negative, finite integer — used for `dropped`. */
function isCount(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

/**
 * Flat scalar map, capped in both directions. Rejects nesting outright rather
 * than flattening it: a log record's shape should be a fact about the
 * contract, not about what the parser happened to tolerate.
 */
function tryParseTags(
  raw: unknown
): DiagnosticsParseResult<Record<string, string | number | boolean>> {
  if (!isPlainObject(raw)) {
    return { ok: false, code: "bad_request", error: '"tags" must be a plain object' };
  }
  const keys = Object.keys(raw);
  if (keys.length > DIAGNOSTICS_MAX_TAG_KEYS) {
    return {
      ok: false,
      code: "bad_request",
      error: `"tags" must have at most ${DIAGNOSTICS_MAX_TAG_KEYS} keys`,
    };
  }
  const out: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    // Issue #1080: keys and string values come from a closed alphabet, so a
    // record an operator reads can carry identifiers but never prose. The
    // refusal names neither the key nor the value — echoing them back would
    // hand the caller the very channel the check closes.
    if (!DIAGNOSTICS_TAG_KEY_PATTERN.test(key)) {
      return { ok: false, code: "bad_request", error: "tag keys must be short identifiers" };
    }
    const value = raw[key];
    if (typeof value === "string") {
      if (value.length > DIAGNOSTICS_MAX_TAG_VALUE_CHARS) {
        return {
          ok: false,
          code: "bad_request",
          error: `tag "${key}" must be at most ${DIAGNOSTICS_MAX_TAG_VALUE_CHARS} characters`,
        };
      }
      if (!DIAGNOSTICS_TAG_VALUE_PATTERN.test(value)) {
        return {
          ok: false,
          code: "bad_request",
          error: `tag "${key}" must be an identifier (letters, digits and . _ ~ : / { } * @ + % -)`,
        };
      }
      out[key] = value;
      continue;
    }
    // NaN/Infinity are excluded: they do not survive JSON.stringify, so a
    // record carrying one would be written to the log as `null`.
    if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
      continue;
    }
    if (typeof value === "boolean") {
      out[key] = value;
      continue;
    }
    return {
      ok: false,
      code: "bad_request",
      error: `tag "${key}" must be a string, finite number, or boolean`,
    };
  }
  return { ok: true, value: out };
}

export function tryParseDiagnosticsBatch(
  raw: unknown
): DiagnosticsParseResult<WebTelemetryBatchWire> {
  if (!isPlainObject(raw)) {
    return { ok: false, code: "bad_request", error: "body must be a non-null plain object" };
  }

  const unknown = checkUnknownKeys(raw, DIAGNOSTICS_BATCH_KEYS);
  if (unknown !== null) {
    return { ok: false, code: "bad_request", error: `unknown key: "${unknown}"` };
  }

  const rawEvents = raw["events"];
  if (!Array.isArray(rawEvents)) {
    return { ok: false, code: "bad_request", error: '"events" must be an array' };
  }
  // "Nothing to say should send nothing" — an empty batch is a client bug.
  if (rawEvents.length === 0) {
    return { ok: false, code: "bad_request", error: '"events" must not be empty' };
  }
  // Size gate BEFORE content validation, so an over-cap batch is 413 even when
  // it also happens to carry a bad name. The cap is the more specific answer:
  // it tells the client to split, which is actionable, where 400 would send it
  // hunting for a malformation that is not the real problem.
  if (rawEvents.length > DIAGNOSTICS_MAX_BATCH_EVENTS) {
    return {
      ok: false,
      code: "payload_too_large",
      error: `"events" must have at most ${DIAGNOSTICS_MAX_BATCH_EVENTS} entries`,
    };
  }

  const events: WebTelemetryEventWire[] = [];
  for (const rawEvent of rawEvents) {
    if (!isPlainObject(rawEvent)) {
      return { ok: false, code: "bad_request", error: "each event must be a plain object" };
    }
    const unknownKey = checkUnknownKeys(rawEvent, DIAGNOSTICS_EVENT_KEYS);
    if (unknownKey !== null) {
      return { ok: false, code: "bad_request", error: `unknown event key: "${unknownKey}"` };
    }

    const name = requireString(rawEvent, "name");
    if (name === null) {
      return { ok: false, code: "bad_request", error: '"name" must be a string' };
    }
    // The closed-set check that keeps this endpoint from becoming a
    // free-form log-injection door.
    if (!isWebTelemetryEventName(name)) {
      return { ok: false, code: "bad_request", error: `unknown event name: "${name}"` };
    }

    const at = requireString(rawEvent, "at");
    if (at === null) {
      return { ok: false, code: "bad_request", error: '"at" must be a string' };
    }
    // A real instant, not any string: the log's readers sort on it. The fixed
    // shape comes first because `Date.parse` accepts free text (issue #1080).
    if (!DIAGNOSTICS_EVENT_AT_PATTERN.test(at) || Number.isNaN(Date.parse(at))) {
      return { ok: false, code: "bad_request", error: '"at" must be an ISO-8601 instant' };
    }

    const rawTags = rawEvent["tags"];
    if (rawTags === undefined) {
      events.push({ name, at });
      continue;
    }
    const tags = tryParseTags(rawTags);
    if (!tags.ok) return tags;
    events.push({ name, at, tags: tags.value });
  }

  const rawDropped = raw["dropped"];
  if (rawDropped !== undefined && !isCount(rawDropped)) {
    return { ok: false, code: "bad_request", error: '"dropped" must be a non-negative integer' };
  }

  return {
    ok: true,
    value: {
      events,
      ...(rawDropped !== undefined ? { dropped: rawDropped as number } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// GET /v1/diagnostics/records — query filters (OBS-003).
//
// Trust-boundary parsing, same discipline as every other query on this surface:
// an unknown PARAM is a 400 rather than an ignored typo, and an unknown `kind`
// is a 400 rather than a silently empty page — a caller who misspells "eror"
// must not conclude the daemon threw nothing.
//
// `limit` is the one value that is clamped rather than rejected: the 500 cap is
// a resource bound, not a contract the caller broke.
// ---------------------------------------------------------------------------

const DIAGNOSTICS_RECORDS_QUERY_KEYS = new Set(["since", "kind", "limit", "cursor"]);

export interface DiagnosticsRecordsQueryParams {
  since?: string;
  kinds?: DiagnosticRecordKindName[];
  limit: number;
  cursor?: string;
}

export function tryParseDiagnosticsRecordsQuery(
  params: URLSearchParams
): ParseResult<DiagnosticsRecordsQueryParams> {
  for (const key of params.keys()) {
    if (!DIAGNOSTICS_RECORDS_QUERY_KEYS.has(key)) {
      return { ok: false, error: `unknown query param: "${key}"` };
    }
  }

  const result: DiagnosticsRecordsQueryParams = { limit: DIAGNOSTICS_DEFAULT_LIMIT };

  const since = params.get("since");
  if (since !== null) {
    if (since === "" || Number.isNaN(Date.parse(since))) {
      return { ok: false, error: '"since" must be an ISO-8601 instant' };
    }
    // Normalized to the sink's own stamp format so the reader's comparison is
    // a plain lexicographic one against `ts` — "2026-07-31" and
    // "2026-07-31T00:00:00+02:00" must not sort differently from it.
    result.since = new Date(since).toISOString();
  }

  // Repeatable AND comma-separated: `?kind=error&kind=client` and
  // `?kind=error,client` are the same filter. Both spellings are in the wild
  // (curl users write one, SDKs generate the other) and neither is worth a 400.
  const kinds: DiagnosticRecordKindName[] = [];
  for (const raw of params.getAll("kind")) {
    for (const part of raw.split(",")) {
      const kind = part.trim();
      if (kind === "") continue;
      if (!isDiagnosticRecordKind(kind)) {
        return {
          ok: false,
          error: `"kind" must be one of ${DIAGNOSTIC_RECORD_KINDS.join("|")}`,
        };
      }
      if (!kinds.includes(kind)) kinds.push(kind);
    }
  }
  if (kinds.length > 0) result.kinds = kinds;

  const limit = params.get("limit");
  if (limit !== null) {
    const parsed = Number(limit);
    if (limit.trim() === "" || !Number.isInteger(parsed) || parsed < 1) {
      return { ok: false, error: '"limit" must be a positive integer' };
    }
    result.limit = Math.min(parsed, DIAGNOSTICS_MAX_LIMIT);
  }

  const cursor = params.get("cursor");
  if (cursor !== null) {
    if (cursor === "") return { ok: false, error: '"cursor" must be non-empty' };
    result.cursor = cursor;
  }

  return { ok: true, value: result };
}
