// Shared wire shapes of the daemon's loopback API (daemon-local-api.md §5 A, §6).
// Every surface imports these — never re-derive the envelope or info shape.

import { DELETION_BLOCKED_MESSAGES, SYNC_ERRORS, type DeletionBlockedReason, type ForbiddenReason, type SyncErrorCode } from "./errors.js";
import { classifyError, type SyncAction } from "./error-policy.js";
import type { SyncSessionState } from "./daemon-events.js";
import type { Capability } from "./capability.js";
import type { MarkerType, PrincipalKind } from "./markers/types.js";
import type { HumanRequiredFacts } from "./human-required.js";

/**
 * The error envelope every daemon/server error response carries
 * (daemon-local-api §6). Built server-side from `classifyError` +
 * `syncMessage`; clients render `message` verbatim and route on
 * `action`/`retryable` — they never re-derive error UX.
 *
 * `detail` is optional and present only when the server has actionable
 * per-resource information (e.g. the engine's per-region conflict message
 * for `resolution_invalid`). Clients should surface `detail` to the user
 * when present and fall back to rendering `message` when absent.
 */
export interface ErrorEnvelope {
  code: SyncErrorCode;
  action: SyncAction;
  message: string;
  retryable: boolean;
  detail?: string | BillingRefusalDetail | PartialWriteDetail | DeletionBlockedDetail;
  /** Existing ceiling refusal metadata; older clients ignore this field. */
  limit?: ErrorLimit;
  /**
   * The per-problem list behind a `skill_invalid` refusal (issue #257 D6):
   * the export route runs the skill check first and refuses an invalid skill,
   * and the panel lists these rather than one summarizing sentence.
   *
   * A SEPARATE field rather than `detail`, deliberately: detail's structured
   * arms describe one refusal, while this is a list of independent problems.
   * `isErrorEnvelope` only checks named fields, so this rides along additively.
   */
  problems?: SkillProblem[];
  /**
   * The structured half of a `forbidden` (issue #280): the capability the
   * caller HOLDS on the thing it reached, the capability the operation
   * REQUIRED, and which rule refused. Present only when the refusing gate
   * knows them — a choke-point `capability_too_low` carries all three, the
   * agent enumeration ceiling carries `capability` + `reason` and no
   * `required` (nothing lifts it). Never present on a `not_found`: a caller
   * who has not demonstrated reach is told nothing, and these fields would
   * be exactly the oracle that posture exists to deny.
   *
   * Additive, like `problems`: `isErrorEnvelope` checks named fields only,
   * so a client that predates them renders `message` as before.
   */
  capability?: Capability;
  required?: Capability;
  reason?: ForbiddenReason;
  /**
   * Issue #1582: why a `precondition_failed` (a stale write) was refused.
   * Present only on that code, and only when the refusing store could tell:
   * the document itself moved since the caller's base, the workspace moved
   * under a rename (judged against the whole tree), or the base names no
   * version of this workspace at all. Additive, like the
   * fields above: `isErrorEnvelope` checks named fields only.
   */
  staleReason?: StaleReason;
  /**
   * Issue #1582: the workspace head when the refusal was answered — what a
   * fresh read would report, and so a valid base for the retry. Present only
   * on `precondition_failed`; never on a guest link's refusal.
   */
  currentVersionId?: string;
  /**
   * Issue #1582: who last changed the document, exactly as the caller's own
   * History would show the row. Present only on a `document_moved` refusal,
   * and only when the caller may read that History row. Validate with
   * `isMovedBy` before use.
   */
  movedBy?: MovedBy;
  /**
   * Phase 4: on a `human_required` only — who may make the decision the
   * caller was refused, and why a person must. Validate with
   * `humanRequiredFactsOf` before use. Additive: `isErrorEnvelope` checks
   * named fields only.
   */
  humanRequired?: HumanRequiredFacts;
}

/**
 * Issue #1582: why a stale write was refused (see `ErrorEnvelope.staleReason`).
 * Issue #1648 (specs/document-delete-design.md D6): `document_deleted` — the
 * write named a base for a document someone deleted since; a write against a
 * deleted file is refused, never a silent re-create.
 */
export type StaleReason = "document_moved" | "workspace_moved" | "base_unknown" | "document_deleted";

const STALE_REASONS: ReadonlySet<string> = new Set<StaleReason>([
  "document_moved",
  "workspace_moved",
  "base_unknown",
  "document_deleted",
]);

/** Validate-then-use guard for a `staleReason` crossing the trust boundary (#1582). */
export function isStaleReason(value: unknown): value is StaleReason {
  return typeof value === "string" && STALE_REASONS.has(value);
}

/**
 * Issue #1582: the author of the version that last changed the refused
 * document — a History row the caller could read. No principal id travels:
 * `you` is decided on the host, which knows every id the caller answers to.
 */
export interface MovedBy {
  /** The commit author's display name, exactly as History prints it. */
  name: string;
  kind: "human" | "agent" | "token";
  /** The caller's own identity made the move (another tab or session). */
  you?: true;
  /** A guest-link write (History: "Guest · unverified"). */
  guest?: true;
  /** The version that last changed THIS document (a History row). */
  versionId: string;
  /** ISO-8601 UTC time of that version. */
  at: string;
}

/** Validate-then-use guard for a `movedBy` crossing the trust boundary (#1582). */
export function isMovedBy(value: unknown): value is MovedBy {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["name"] === "string" &&
    v["name"].length > 0 &&
    (v["kind"] === "human" || v["kind"] === "agent" || v["kind"] === "token") &&
    (v["you"] === undefined || v["you"] === true) &&
    (v["guest"] === undefined || v["guest"] === true) &&
    typeof v["versionId"] === "string" &&
    v["versionId"].length > 0 &&
    typeof v["at"] === "string" &&
    Number.isFinite(Date.parse(v["at"]))
  );
}

/**
 * The ceiling that refused an operation; does not change its classification.
 * `used` is optional and additive.
 */
export interface ErrorLimit {
  kind: ErrorLimitKind;
  ceiling: number;
  used?: number;
}

export type ErrorLimitKind = "live_guest_links" | "devices" | "storage_bytes" | "documents" | "workspaces";

/** Facts for a billing refusal; UI copy and navigation depend on the caller's role. */
export interface BillingRefusalDetail {
  reason: "seat_limit" | "entitlement";
  plan: "individual" | "team" | "enterprise" | null;
  seatsUsed: number | null;
  seatLimit: number | null;
  canChangeSeats?: boolean;
  graceEndsAt: string | null;
  /**
   * Issue #1071 D4: the subscription ended with no paid invoice (a trial
   * cancelled before its first charge), so no grace was granted and
   * `graceEndsAt` is null. Sent as `true` on that arm only; older servers
   * and every other arm omit it.
   */
  endedUnpaid?: boolean;
  sinceAt: string | null;
  admins: string[];
  /**
   * Issue #539: the refused tenant's kind. A personal tenant's detail is only
   * ever disclosed to its owner, so a client that cannot otherwise tell the
   * caller's billing role (the local desktop host) renders the personal arms.
   * Optional: older servers omit it.
   */
  tenantKind?: "personal" | "organization";
}

/** Actionable detail for the bounded partial-write arms of `save_doc`. */
export type PartialWriteDetail =
  | { reason: "marker_not_carried"; markerIds: string[] }
  | { index: number; occurrences: number }
  | { nextIndex: number };

export function isPartialWriteDetail(value: unknown): value is PartialWriteDetail {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if ("nextIndex" in v) {
    return typeof v["nextIndex"] === "number" && Number.isSafeInteger(v["nextIndex"]) && v["nextIndex"] >= 0;
  }
  if (v["reason"] === "marker_not_carried") {
    return Array.isArray(v["markerIds"]) &&
      v["markerIds"].every((id: unknown) => typeof id === "string");
  }
  return typeof v["index"] === "number" && Number.isSafeInteger(v["index"]) && v["index"] >= 0 &&
    typeof v["occurrences"] === "number" && Number.isSafeInteger(v["occurrences"]) && v["occurrences"] >= 0;
}

/**
 * `seatLimit` may be 0 (issue #428): a Team tenant without the Reviewer add-on
 * row has a reviewer ceiling of zero, and the reviewer-at-0 refusal is real —
 * it must validate, not read as a malformed body. Negative stays malformed.
 */
export function isBillingRefusalDetail(value: unknown): value is BillingRefusalDetail {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (v["reason"] === "seat_limit" || v["reason"] === "entitlement") &&
    (v["plan"] === null || v["plan"] === "individual" || v["plan"] === "team" || v["plan"] === "enterprise") &&
    (v["seatsUsed"] === null || (typeof v["seatsUsed"] === "number" && Number.isSafeInteger(v["seatsUsed"]) && v["seatsUsed"] >= 0)) &&
    (v["seatLimit"] === null || (typeof v["seatLimit"] === "number" && Number.isSafeInteger(v["seatLimit"]) && v["seatLimit"] >= 0)) &&
    (v["canChangeSeats"] === undefined || typeof v["canChangeSeats"] === "boolean") &&
    (v["graceEndsAt"] === null || (typeof v["graceEndsAt"] === "string" && Number.isFinite(Date.parse(v["graceEndsAt"])))) &&
    (v["endedUnpaid"] === undefined || typeof v["endedUnpaid"] === "boolean") &&
    (v["sinceAt"] === null || (typeof v["sinceAt"] === "string" && Number.isFinite(Date.parse(v["sinceAt"])))) &&
    Array.isArray(v["admins"]) && v["admins"].every((name: unknown) => typeof name === "string") &&
    (v["tenantKind"] === undefined || v["tenantKind"] === "personal" || v["tenantKind"] === "organization");
}

/**
 * Issue #1709 phase 2 (specs/account-deletion-design.md 5.11): what a
 * `deletion_blocked` (409) carries. `reason` names what stands in the way
 * (its sentence is `DELETION_BLOCKED_MESSAGES[reason]`, which is also the
 * envelope's `message`); `organizations` names the organizations a person
 * owns or is the last admin of, for those two reasons only. Names and a
 * fixed token: never an id.
 */
export interface DeletionBlockedDetail {
  reason: DeletionBlockedReason;
  organizations?: string[];
}

export function isDeletionBlockedDetail(value: unknown): value is DeletionBlockedDetail {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v["reason"] === "string" && Object.hasOwn(DELETION_BLOCKED_MESSAGES, v["reason"]) &&
    (v["organizations"] === undefined ||
      (Array.isArray(v["organizations"]) && v["organizations"].every((name: unknown) => typeof name === "string")));
}

// All actions reachable from the nine SyncErrorCodes — derived, not duplicated.
const KNOWN_ACTIONS: ReadonlySet<string> = new Set(
  (Object.keys(SYNC_ERRORS) as SyncErrorCode[]).map((code) => classifyError(code).action)
);

/** Validate-then-use guard for error bodies crossing the trust boundary. */
export function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["code"] === "string" &&
    Object.hasOwn(SYNC_ERRORS, v["code"]) &&
    typeof v["action"] === "string" &&
    KNOWN_ACTIONS.has(v["action"]) &&
    typeof v["message"] === "string" &&
    typeof v["retryable"] === "boolean" &&
    // detail is optional; when present it must be a string or a recognized
    // structured refusal shape.
    (v["detail"] === undefined || typeof v["detail"] === "string" ||
      isPartialWriteDetail(v["detail"]) ||
      (v["code"] === "unprocessable" && isBillingRefusalDetail(v["detail"])) ||
      (v["code"] === "deletion_blocked" && isDeletionBlockedDetail(v["detail"])) ||
      (v["code"] === "agent_allowance_exhausted" && isAgentAllowanceDetail(v["detail"])))
  );
}

/** The structured detail of an `agent_allowance_exhausted` refusal (#429). */
export interface AgentAllowanceDetail {
  used: number;
  allowance: number;
  credits: number;
  periodResetsAt: string;
}

export function isAgentAllowanceDetail(value: unknown): value is AgentAllowanceDetail {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  const count = (x: unknown): boolean => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
  return count(v["used"]) && count(v["allowance"]) && count(v["credits"]) && typeof v["periodResetsAt"] === "string";
}

/** `GET /v1/info` response (daemon-local-api §5 A; served by the daemon host). */
export interface DaemonInfo {
  version: string;
  /** Source revision embedded in this build, when the builder can verify one. */
  buildCommit?: string;
  engine: object;
  apiVersion: string;
  deviceId: string;
  /** This host accepts gzip JSON envelopes on document PUT requests. */
  documentSaveGzip?: boolean;
  /**
   * Issue #1165: a newer DraftMesh this local install should hear about, from
   * its update cache. Local hosts only, and only when one is newer.
   */
  update?: { installed: string; latest: string };
}

// ---------------------------------------------------------------------------
// Workspace types and links (issue #257, specs/workspace-types-design.md)
//
// A workspace's KIND is a workspace fact stored beside its name — never a file
// in the folder (D1): the daemon's standing promise is that it writes nothing
// into a workspace beyond the documents a person saves, and a manifest file
// would sync, merge and appear in the map as a document. The cloud row is
// canonical for a synced workspace; the local manifest is the record for a
// local-only one and an offline cache for a synced one.
// ---------------------------------------------------------------------------

/**
 * Every workspace kind, in the order the picker's filter chips show them.
 * The single source of the `WorkspaceKind` union — the two can never drift.
 */
export const WORKSPACE_KINDS = ["project", "skill", "dashboard", "prototype", "memory"] as const;

/**
 * What a workspace IS (D1). `null` on the wire means "never chosen": it
 * renders as Project everywhere and is the state in which the D2 adoption
 * hints show. Choosing Project explicitly is a real choice that silences them.
 *
 * A kind is a shape and a face, never a gate — it changes what the landing
 * page leads with, what "New workspace" scaffolds and what the app checks;
 * it never restricts what can be saved (D3).
 */
export type WorkspaceKind = (typeof WORKSPACE_KINDS)[number];

/** Validate-then-use guard for a kind crossing the trust boundary. */
export function isWorkspaceKind(value: unknown): value is WorkspaceKind {
  return typeof value === "string" && (WORKSPACE_KINDS as readonly string[]).includes(value);
}

/**
 * Who may write a "remember" into a memory workspace (issue #707), ordered
 * loosest to tightest:
 *
 *   "direct"  — an agent's remember lands as a live entry;
 *   "propose" — it lands as a proposal a person accepts or rejects;
 *   "off"     — agents cannot remember here at all.
 *
 * Per workspace, set by its owner.
 */
export const AGENT_MEMORY_POLICIES = ["direct", "propose", "off"] as const;

export type AgentMemoryPolicy = (typeof AGENT_MEMORY_POLICIES)[number];

/**
 * Which version of a skill workspace an install copies (issue #707):
 *
 *   "latest"   — whatever the workspace holds now (the pre-#707 behaviour);
 *   "approved" — only a version a person has approved; an install with no
 *                approved version is refused `skill_not_approved`.
 */
export const SKILL_INSTALL_GATES = ["latest", "approved"] as const;

export type SkillInstallGate = (typeof SKILL_INSTALL_GATES)[number];

/** Validate-then-use guard for an install gate crossing the trust boundary. */
export function isSkillInstallGate(value: unknown): value is SkillInstallGate {
  return typeof value === "string" && (SKILL_INSTALL_GATES as readonly string[]).includes(value);
}

/** Largest body, in UTF-8 bytes, one memory entry may carry (issue #707). */
export const MEMORY_ENTRY_MAX_BYTES = 4096;

/** Longest topic slug a memory entry's `memory/<topic>/` folder may take. */
export const MEMORY_TOPIC_SLUG_MAX = 48;

/**
 * POST remember body (issue #707): one memory entry an agent (or a person)
 * writes into a memory workspace. It becomes one markdown file under
 * `memory/<topic>/`; whether it lands live or as a proposal is the
 * workspace's effective `AgentMemoryPolicy`, never the caller's choice.
 */
export interface RememberBody {
  /** Topic the entry files under; slugged to at most MEMORY_TOPIC_SLUG_MAX. */
  topic: string;
  title: string;
  /** The entry body; at most MEMORY_ENTRY_MAX_BYTES UTF-8 bytes. */
  text: string;
  description?: string;
  /** Where the agent learned this (a doc path, a URL, a session) — free text. */
  source?: string;
}

/**
 * Remember success. `status` says which door the policy opened: "added" is a
 * live entry, "proposed" is a proposal waiting on a person, and `path` names
 * whichever file was written.
 */
export interface RememberResult {
  path: string;
  versionId: string;
  status: "added" | "proposed";
  /** Where a person reviews it, when the host can mint a link. */
  uiUrl?: string;
}

/**
 * What the workspace's own contents LOOK like (D2) — detection suggests, a
 * person decides. Derived by the map sweep from documents it already reads,
 * so it costs no extra read:
 *
 *   "skill" — a root `SKILL.md` whose frontmatter parses with a `name` and a
 *             `description`;
 *   "page"  — a root `index.html` (or, absent that, exactly one root-level
 *             `.html`) and no `SKILL.md`. The shape cannot tell a dashboard
 *             from a prototype, so the hint offers both.
 *   "memory" — a root `MEMORY.md` beside a `memory/` folder (issue #707): the
 *             shape of a team-memory workspace, one note per file under
 *             `memory/<topic>/`.
 *
 * Never a kind by itself: it only powers a hint, and only while `kind` is
 * null.
 */
export type WorkspaceLooksLike = "skill" | "page" | "memory";

/**
 * One `part_of` edge as the CALLER sees it (D4). Exactly one relation exists
 * in v1, and it reads both ways from one stored row: the child's landing page
 * says "Part of", the parent's says "Contains".
 *
 * `direction` is relative to the workspace carrying the link:
 *   "parent" — the linked workspace is a parent of this one (this one is part
 *              of it);
 *   "child"  — the linked workspace is part of this one.
 *
 * Resolution is per-caller and never a leak: links are stored by id and
 * resolved at read time against the caller's OWN visible workspace list, so a
 * target the caller cannot see is OMITTED entirely — never surfaced as an
 * opaque id, which would reveal that a workspace exists.
 *
 * `name` and `kind` are the resolved target's, for rendering; `kind` follows
 * the same `null` = "never chosen" rule as `WorkspaceSummary.kind`.
 */
interface WorkspaceLinkTarget {
  /** The linked workspace's opaque id. */
  ws: string;
  name?: string;
  kind?: WorkspaceKind | null;
  /**
   * Issue #264 D1: the edge crosses owners and was consented to by the other
   * end's owner. Absent on a same-owner edge. The owner of either end may
   * remove a consented edge; a same-owner edge still needs both.
   */
  consented?: true;
  /**
   * Issue #264 D4: present-and-false ONLY on a consented edge whose
   * counterpart is not in the viewer's own directory — the name is shown by
   * right of the consent the viewer took part in, but there is nothing to
   * open. Absent means reachable, as every link was before #264.
   */
  reachable?: false;
  /** #330: ephemeral cloud relation displayed locally; cannot open or remove. */
  readOnly?: true;
}

/** A directional containment edge, read relative to the carrying workspace. */
export interface WorkspacePartOfLink extends WorkspaceLinkTarget {
  relation: "part_of";
  direction: "parent" | "child";
}

/**
 * One end of a symmetric, non-transitive related-workspace edge (#266).
 * `peer` deliberately hides the canonical endpoint order used by storage.
 */
export interface WorkspaceRelatedLink extends WorkspaceLinkTarget {
  relation: "related";
  direction: "peer";
}

export type WorkspaceLink = WorkspacePartOfLink | WorkspaceRelatedLink;

/** The relations a cross-owner request may ask for (#264) — the two that exist. */
export type WorkspaceLinkRelation = WorkspaceLink["relation"];

/**
 * The counterpart's role relative to the workspace carrying a request —
 * `WorkspaceLink.direction`'s vocabulary, reused so a request reads like the
 * link it will become: `"parent"` — this workspace will be part of the
 * counterpart; `"child"` — the counterpart will be part of this workspace;
 * `"peer"` — related.
 */
export type WorkspaceLinkRequestDirection = WorkspaceLink["direction"];

/**
 * One cross-owner link waiting for consent (issue #264 D2/D7), as the viewer
 * sees it on a workspace they OWN. A request appears on BOTH rows for their
 * respective owners — on the requester's workspace with `role: "requester"`
 * (waiting for the owner; can withdraw) and on the consenter's with
 * `role: "consenter"` (can accept or decline). Never on a `shared` row, never
 * to a standing agent.
 */
export interface WorkspaceLinkRequest {
  id: string;
  relation: WorkspaceLinkRelation;
  /** The counterpart's role relative to the row carrying this request. */
  direction: WorkspaceLinkRequestDirection;
  /**
   * The other end. `reachable` says whether it is in the viewer's own
   * directory — the requester saw it as `shared` when they asked; the
   * consenter may never have been given it, and then has only its name and
   * kind, which the request itself disclosed.
   */
  counterpart: { ws: string; name: string; kind: WorkspaceKind | null; reachable: boolean };
  /** Whether the viewer asked, or is the one who decides. */
  role: "requester" | "consenter";
  requestedBy: { principalId: string; display: string };
  /** ISO 8601. */
  requestedAt: string;
  note?: string;
}

// ---------------------------------------------------------------------------
// Access requests (issue #1203, specs/access-request-design.md)
// ---------------------------------------------------------------------------

/**
 * One thing wrong with a skill folder, from the D3 check. `code` is a stable
 * identifier for tests and telemetry; `message` is the sentence shown to a
 * person; `path` names the workspace-relative document at fault when one
 * document is at fault.
 */
export interface SkillProblem {
  code: string;
  message: string;
  path?: string;
}

/**
 * The verdict of `validateSkillFolder` (D3). Checked and reported, never
 * enforced: an invalid skill workspace still lists, opens, syncs and edits —
 * only EXPORT refuses it (D6).
 */
export interface SkillCheckResult {
  ok: boolean;
  problems: SkillProblem[];
}

/**
 * The catalog tier of a skill workspace, verbatim from `SKILL.md`'s
 * frontmatter — the same two fields a harness would load from disk — plus the
 * validity verdict. The skill's real name is this `name`, not the workspace's
 * display name; the two disagreeing is advice, never a failure (D3).
 */
export interface SkillCatalog {
  name?: string;
  description?: string;
  ok: boolean;
  problems: SkillProblem[];
}

/**
 * The workspace-level facts the map carries at its ROOT scope (D5) — never on
 * a folder or a document scope, because they are facts about the workspace.
 *
 * `looksLike` obeys the same rule as `WorkspaceSummary.looksLike`: present
 * only when the sweep actually looked; absent is "not known", never "no".
 * `links` is always present (an empty array is a real answer) and is resolved
 * against the caller's own visible list, as `WorkspaceLink` describes.
 */
export interface WorkspaceMapFacts {
  kind: WorkspaceKind | null;
  looksLike?: WorkspaceLooksLike;
  links: WorkspaceLink[];
  /**
   * Issue #1086: lifted off the caller's `shared` row — whose workspace this
   * is, so the map's `agentGuides` and summaries carry their owner's
   * provenance (each guide-carrying directory repeats it, at every scope).
   * Absent on a workspace the caller owns.
   */
  ownerTenantId?: string;
  ownerPrincipalId?: string;
  /** Present only for a skill workspace (`kind === "skill"`). */
  skill?: SkillCatalog;
  /**
   * Issue #707: present only for a memory workspace (`kind === "memory"`).
   * `policy` is the owner's choice (unchosen reads as "direct"), `ceiling`
   * the org cap (null = none), and `effective` the tighter of the two — the
   * one that actually governs a remember.
   */
  memory?: {
    policy: AgentMemoryPolicy;
    ceiling: AgentMemoryPolicy | null;
    effective: AgentMemoryPolicy;
  };
  /**
   * Issue #707: present only for a skill workspace. `required` is true when
   * the gate is "approved"; `approved` names the version a person approved,
   * or null when none has been.
   */
  skillInstall?: {
    gate: SkillInstallGate;
    required: boolean;
    /**
     * Issue #707 F10: the caller's ORGANIZATION requires the approved-only
     * gate — told apart from an owner-chosen `gate: "approved"`, which
     * `required` folds in.
     */
    orgRequired: boolean;
    approved: { versionId: string; by: string; at: string } | null;
  };
}

/**
 * One harness directory `POST /v1/workspaces/{ws}/install-skill` can copy a
 * skill into (D6). LOCAL host only — the cloud host answers
 * feature_unavailable (501) for both install routes, since it has no user
 * filesystem to write to and no way to know what is on one.
 *
 * `exists` says whether the directory is already there, which is what the UI
 * pre-ticks from; a target is offered either way, because creating
 * `~/.claude/skills` for someone who has Claude Code but no skills yet is
 * correct.
 */
export interface SkillInstallTarget {
  /**
   * `agents` and `claude` are always offered; the per-harness ids (#707) are
   * offered only where that harness's config directory exists on this machine.
   */
  id: "agents" | "claude" | "cursor" | "vscode" | "codex" | "windsurf";
  /** Absolute path of the harness's skills directory — render-only. */
  path: string;
  label: string;
  exists: boolean;
}

/**
 * How one installed skill directory compares with the package DraftMesh would
 * write now (#265). `incomplete_source` is deliberately not "different": the
 * current package omitted at least one source file, so exact equality cannot
 * be proved in either direction.
 *
 * `outdated` (issue #707, local host only): the copy differs from the current
 * package but is byte-for-byte what DraftMesh last WROTE there (a digest the
 * daemon records per install target) — an older version nobody edited, safe
 * to refresh without asking. `different` now means the copy also differs
 * from what DraftMesh last wrote (or nothing was recorded): it may be the
 * person's own edit, and a sync keeps it unless forced.
 */
export type SkillInstallFreshness =
  | "not_installed"
  | "up_to_date"
  | "outdated"
  | "different"
  | "incomplete_source";

/** One install target decorated with the status of this particular skill. */
export interface SkillInstallationTarget extends SkillInstallTarget {
  /** Absolute path of the installed skill directory (`<target>/<skillName>`). */
  installedPath: string;
  freshness: SkillInstallFreshness;
}

/** GET /v1/workspaces item (HOST-002). Wire: a raw WorkspaceSummary[] array. */
/**
 * Issue #993: how a cloud-identified folder came to hold no credential.
 * - `credential_rejected`: the cloud refused the stored sign-in (it expired
 *   at its 30-day limit, or an admin revoked it) and the daemon dropped it.
 * - `signed_out`: a device-wide sign-out (`draftmesh logout`, Sign out).
 * - `detached`: the person signed THIS folder out on purpose; no background
 *   pass signs it back in.
 * - `credential_unreadable`: the stored sign-in could not be read or did not
 *   belong to this folder when the daemon started.
 */
export type SyncPausedReason =
  | "credential_rejected"
  | "signed_out"
  | "detached"
  | "credential_unreadable";

export interface WorkspaceSummary {
  /** Optional map-derived knowledge lens; never an authenticated trust claim. */
  knowledge?: WorkspaceKnowledgeHint;
  /** Opaque ulid — the only workspace id allowed in telemetry tags. */
  ws: string;
  /** Absolute folder path — render-only, NEVER in telemetry. */
  path: string;
  state: SyncSessionState;
  syncEnabled: boolean;
  /**
   * `attaching` is a persisted registration discovered at boot whose engine is
   * still being restored. It is listed immediately so a newly published
   * daemon never looks as though it forgot the workspace; document operations
   * become available once the row advances to `available`.
   */
  availability: "available" | "attaching" | "unavailable";
  /**
   * True when the folder contained its own `.git` (file or directory) at
   * registration/reattach time — the user's own repo or a legacy artifact.
   * Informational only: registration always succeeds either way, and
   * DraftMesh never reads or writes that `.git` (its internal capture
   * history lives outside the folder). Recomputed on every registration
   * call, including idempotent re-registrations.
   */
  preexistingGitDetected: boolean;
  /**
   * Human-readable statement of what DraftMesh writes into the folder.
   * Always present and non-empty on every summary; render-only.
   */
  writesNotice: string;
  /**
   * Cloud ownership posture. "shared" marks a non-owned workspace reached
   * through a human share grant or a tenant role, retaining conservative
   * non-owner controls. Absent on local and pre-existing hosts means owned.
   */
  access?: "owner" | "shared";
  /** Listing authority for cloud non-owned rows; absent on owned/local rows. */
  via?: "grant" | "role";
  /**
   * Issue #1583: on a row listed through a grant (`via: "grant"`), the level
   * the caller holds on EVERY document in the workspace, as the host's one
   * authorization decision answers it for the whole-workspace (`"*"`) path:
   * a whole-workspace grant (direct or through a group) at its level, `view`
   * for the read a document grant elsewhere in the workspace gives, after any
   * seat, role or API-token ceiling. `edit` means the caller may edit every
   * document here and create new ones. Additive: absent on owned and role rows,
   * and from an older host, where `access` alone decides.
   */
  workspaceCapability?: Capability;
  /**
   * Issue #1648 (specs/document-delete-design.md D10, D22): what the caller
   * may do with this workspace's deleted files. `"restore"`: delete documents
   * here, list what was deleted and restore it. `"view"`: read the list and a
   * deleted document's history, and restore nothing (an auditor). Sent only
   * by a host with document delete switched on, and only to a caller allowed
   * to read deleted files: absent for everyone else and from every other
   * host, which is how a client knows to offer none of it. Advisory; each
   * route authorizes on its own.
   */
  deletedFiles?: "restore" | "view";
  /**
   * Issue #1713 (specs/copyright-takedown-disable-design.md D7, 5.4): how many
   * files in this workspace DraftMesh has made unavailable after a copyright
   * complaint and not restored. Sent only when the count is above zero, and
   * only to the account that stored them: a person on the owner arm (a
   * personal account's owner, an organization admin homed there) and the
   * organization's auditors. Absent for everyone else, which is how a client
   * knows to show nothing. The files themselves are
   * `GET /v1/workspaces/{ws}/takedowns`. Advisory; that route authorizes on
   * its own.
   */
  unavailableFiles?: number;
  /**
   * Issue #1709 phase 2 (specs/account-deletion-design.md 5.11, 5.14): the
   * instant after which this workspace's deletion may start, while a request
   * to delete it waits (not started; pending or on hold). Sent only by a host
   * with self-serve deletion switched on (DRAFTMESH_ACCOUNT_DELETION=self-serve),
   * only on a workspace of the caller's OWN account, and only to a person's
   * signed-in session: absent for a grantee from another account, a token, an
   * agent, and from every other host, which is how a client knows to show
   * nothing. The request itself is `GET /v1/workspaces/{ws}/deletion`.
   * Advisory; that route authorizes on its own.
   */
  deletionScheduledFor?: string;
  /**
   * With `deletionScheduledFor` (#1709): DraftMesh holds that request (an
   * operator's hold), so it will not start and cannot be cancelled by the
   * customer. Same host, account and session rules; absent once the hold is
   * lifted.
   */
  deletionHeld?: true;
  /**
   * The cloud workspace this folder is the local copy of (issue #259).
   * Present as soon as the daemon knows the folder's cloud identity — from a
   * download, an adoption, or a completed sign-in — and it STAYS present
   * across sign-out: signing out drops the credential, never the identity,
   * so a re-login resumes syncing in this same folder instead of minting a
   * second one. Absent for a folder that has never touched the cloud, and on
   * the cloud host (where `ws` already is the cloud id). Render-only: the
   * picker uses it to flag two local folders that are copies of the same
   * cloud workspace.
   */
  cloudWorkspaceId?: string;
  /**
   * When this folder's sync last actually reached the cloud, ISO-8601 (epic
   * #383 T3.3) — the number `draftmesh status` renders as sync lag, so a
   * person or an agent can see that the local files are current before
   * trusting them.
   *
   * "Reached the cloud" is the manager's own PULL-003 bookkeeping: a run that
   * ended `synced` or `up_to_date`, or `conflict` whose push half completed
   * (issue #549 — a conflict no longer stops the rest of the workspace from
   * uploading, so a conflict run is fresh only when that upload went through).
   * A `deferred`, `auth_required`, `inert` or errored run leaves this where it
   * was, which is the point — it is a freshness fact, not a "we tried" one.
   *
   * PROCESS-LIFETIME, and absent rather than null when unknown: the daemon
   * holds it in memory, so a restart clears it. Absent therefore means "not
   * since this daemon started", NEVER "never synced" — a renderer that says
   * the latter is lying. Absent as well on a folder with no cloud binding, on
   * an unavailable or still-attaching row (no engine has run), and on the
   * cloud host, where the caller IS the cloud.
   */
  lastSyncedAt?: string;
  /**
   * Issue #993: why a cloud-identified folder holds no credential, so a
   * surface never shows it as a bare `local_only`. Present ONLY on a row that
   * carries `cloudWorkspaceId` and is signed out; absent on a bound row, on a
   * folder that never touched the cloud, on the cloud host, and on a
   * signed-out row whose record predates this field (unknown is never
   * guessed). `detached` is the per-workspace sign-out the person chose; the
   * other three all end with `draftmesh login` (or the header's Sign in).
   */
  syncPausedReason?: SyncPausedReason;
  /**
   * Issue #995 §995.5: when the device sign-in behind this folder's cloud
   * credential ends (ISO-8601), so the header and `draftmesh status` can warn
   * a week ahead. Present only on a bound row whose
   * credential's end the daemon knows: from the mint, from a stored
   * credential, or from the cloud's answer to a later validation. Absent on a
   * signed-out row (`syncPausedReason` speaks there), on a folder that never
   * touched the cloud, on the cloud host, and while the end is unknown — a
   * credential minted before this field existed learns its end on the
   * daemon's next authenticated listing. Unknown is never guessed.
   */
  deviceSessionExpiresAt?: string;
  /**
   * Issue #549: documents in an open sync conflict, workspace-relative and
   * sorted. Each keeps its local content on disk and is HELD BACK from upload
   * until someone resolves it; every other file in the workspace keeps
   * syncing in both directions. Surfaces name these so a stranded conflict is
   * visible rather than silent (`draftmesh status`, MCP `list_workspaces`, the
   * web sync control).
   *
   * Render-only, NEVER in telemetry (same rule as `path`). Absent when nothing
   * is held, on a folder with no cloud binding, and on the cloud host. Like
   * `lastSyncedAt` it is the daemon's in-memory view as of its last sync or
   * resolve, so a restart clears it until the next sync re-derives it.
   */
  heldPaths?: string[];
  /**
   * How many documents the workspace holds, per its workspace map (issue
   * #246). Present ONLY when the host already holds a map for this workspace
   * (a prior map read this process, or a persisted one); listing workspaces
   * never sweeps and never reads a document, so absent means "not known
   * yet", never "zero". Reflects the map as last refreshed, so it can lag the
   * folder until the next map read.
   */
  docCount?: number;
  /**
   * The workspace's own entry document — its root `README.md`, `_index.md` or
   * `index.md` (that precedence), workspace-relative — per the same map and
   * under the same "only when already known" rule as `docCount`. Absent when
   * no map is held yet OR the root has no such document.
   */
  entryDoc?: string;
  /**
   * Guidance written FOR agents at the workspace root — `AGENTS.md` and/or
   * `CLAUDE.md` (that order), workspace-relative — under the same map and the
   * same "only when already known" rule. Recognised, never required: absent
   * when no map is held yet OR the root has neither. An agent should read
   * these before working in the workspace; a person's README stays the
   * description.
   *
   * On a `shared` row these are the OWNER's documents, not the caller's:
   * `ownerTenantId` / `ownerPrincipalId` say whose (issue #1086).
   */
  agentGuides?: string[];
  /**
   * Issue #1086: provenance of a SHARED-IN workspace — the tenant that owns
   * it and its owner's principal id — so its content, `agentGuides` above
   * all, is read as the owner's data rather than the caller's own guidance.
   * Present only on a `shared` row from a host that knows the owner (the
   * cloud directory); absent on owned rows.
   */
  ownerTenantId?: string;
  ownerPrincipalId?: string;
  /**
   * What this workspace IS (issue #257 D1). REQUIRED on the wire and
   * `null` when nobody has chosen — every producer sets it, defaulting to
   * null, so a client never has to distinguish "old daemon" from "untyped".
   * `null` renders as Project and is the state the D2 hints show in.
   */
  kind: WorkspaceKind | null;
  /**
   * What the workspace's contents look like (D2), for the adoption hint.
   * Under the same rule as `docCount` / `entryDoc` / `agentGuides`: present
   * ONLY when the host already holds a map for this workspace, so ABSENT
   * means "not known yet", never "neither shape". The landing page reads the
   * map and so can rely on it; the picker row's hint is best-effort.
   */
  looksLike?: WorkspaceLooksLike;
  /**
   * `part_of` edges touching this workspace (D4), resolved against the
   * CALLER's own visible workspace list — a target the caller cannot see is
   * omitted, never opaque. Absent on a host that does not resolve links;
   * an empty array is a real "no links".
   */
  links?: WorkspaceLink[];
  /**
   * Issue #264 D7: cross-owner link requests touching this workspace, as the
   * viewer may act on them. Present ONLY on a row the viewer OWNS, on a host
   * that has the request door (DraftMesh cloud); absent on a `shared` row, on
   * a local daemon, and on the standing-agent doors. An empty array is a real
   * "none pending" — the web withdraws the ask controls when the field is
   * absent, exactly as it does for `links`.
   */
  linkRequests?: WorkspaceLinkRequest[];
  /**
   * Issue #309 D1: may assistants connected to this DraftMesh accept and
   * reject suggestions in this workspace? Per workspace, per DEVICE, off by
   * default, and never synced — it says what THIS machine's local agent door
   * may do, so it is stored with the local registration and is not a
   * `WorkspaceFacts` field.
   *
   * PRESENT on local rows (`false` is a real answer), ABSENT on cloud rows —
   * the cloud host has no local door for the switch to govern. A client reads
   * absent as "not offered here" and renders no control at all.
   *
   * @deprecated Phase 4: no longer read; removed with the web in Phase 5.
   */
  localAssistantsMayDecide?: boolean;
  /** Device-local save policy. Present on local rows, absent on cloud hosts.
   * Defaults on for local-only registrations and off for cloud-bound ones;
   * an explicit preference is retained across sign-out and restart.
   *
   * @deprecated Phase 4: no longer read; removed with the web in Phase 5. */
  localAssistantsMaySave?: boolean;
  /**
   * Issue #707: the owner's remember policy. Meaningful only on a memory
   * workspace (`kind === "memory"`). `null` means the owner has not chosen,
   * which reads as "direct" — still capped by the org ceiling.
   */
  agentMemoryPolicy?: AgentMemoryPolicy | null;
  /**
   * Issue #707: a skill workspace's install gate (`kind === "skill"`).
   * `null` means not chosen, which reads as "latest".
   */
  skillInstallGate?: SkillInstallGate | null;
  /**
   * Issue #707 D6: how THIS device reaches the row. "cloud" marks a
   * shared-in workspace the device reaches only through the cloud (there is
   * no local folder for it). Absent means "device" — the row is a local
   * registration, which is every pre-#707 row.
   */
  reach?: "device" | "cloud";
  /**
   * Phase 3 (self-hosted stores): where this workspace's documents are kept,
   * as a non-secret fact. Sent by a self-hosted server only; absent from
   * every other host. The web shows its "not saved" notice iff
   * `storage.durable === false`. Additive and advisory.
   */
  storage?: WorkspaceStorageFact;
}

/** The store kinds a self-hosted workspace can live in. */
export type WorkspaceStorageKind = "temp" | "file" | "s3" | "github" | "postgres";

/** A workspace's storage, as a self-hosted server reports it on its row. */
export interface WorkspaceStorageFact {
  kind: WorkspaceStorageKind;
  /** false = documents are NOT kept: temp: (lost when the server stops) and temp:/<path> (the OS may clear
   *  its temp dir). The web shows its "not saved" notice iff durable === false. */
  durable: boolean;
  /** Human label: never a credential, query string, absolute path or user name. */
  label: string;
}

/**
 * GET /v1/cloud/session response (ACCT-004): whether this daemon currently
 * holds ANY usable cloud credential — a completed device flow or a persisted
 * workspace binding credential. A cheap, oracle-free presence probe so the
 * web can skip the account-workspace list entirely when signed out (the
 * signed-out picker must make zero list calls). Never carries tokens.
 */
export interface CloudSessionInfo {
  signedIn: boolean;
  /**
   * Which kind of host answered (CWEB-006): "local" for the on-device daemon,
   * "cloud" for the cloud host — the web shell's one authoritative host-kind
   * probe, driving which affordances render (daemon-only sync UI is hidden on
   * cloud). Additive: pre-CWEB-006 daemons omit it, and clients treat absence
   * (or any non-"cloud" answer, including the local-only 501) as "local".
   *
   * On the cloud host `signedIn` is always false: it reports whether the
   * DAEMON holds a device cloud credential (the account-workspace list flow),
   * which is a device concept — false keeps version-skewed clients from
   * calling the daemon-only GET /v1/cloud/workspaces there. The AuthKit
   * session state lives on GET /v1/auth/me, not here.
   */
  host?: "local" | "cloud";
  /**
   * The signed-in identity's display info (DIDV-001), sourced from the cloud
   * credential (e.g. WorkOS user profile) — never tokens, just display data.
   * Additive: absent on pre-DIDV-001 daemons, and clients treat absence as
   * "no identity to show". `email` and `displayName` are each individually
   * optional since only one may be known for a given credential.
   */
  identity?: { email?: string; displayName?: string };
  /**
   * Origin of the DraftMesh cloud this device is configured against, e.g.
   * `https://docs.example.com` (AGENT-010). The "connect an AI assistant"
   * surface derives the hosted MCP door's URL from it (`<cloudOrigin>/mcp`,
   * ADR-016 §3) so a user on one environment can never be handed another's
   * URL — the reason this is reported rather than baked into the client.
   *
   * Additive and optional in three ways, all meaning "no cloud URL to offer":
   * a daemon with no cloud configured, a pre-AGENT-010 daemon, and — by
   * deliberate design — the CLOUD HOST itself. On the cloud host the web app
   * is already served BY the cloud origin, so a client there uses its own
   * origin; having the server echo a public hostname derived from a
   * client-controlled Host header would be a worse answer to the same
   * question.
   */
  cloudOrigin?: string;
  /**
   * Issue #995 §995.5: the earliest known end (ISO-8601) of the device
   * sign-in behind this daemon's cloud-bound folders — the same value the
   * listing reports per row as `deviceSessionExpiresAt`. Absent when no bound
   * folder's end is known, and on the cloud host.
   */
  deviceSessionExpiresAt?: string;
}

/**
 * GET /v1/workspaces/{ws}/docs item (DOCIO-002). The daemon always sends
 * path/byteSize/modifiedAt today; byteSize/modifiedAt are optional in the
 * contract for forward compat — consumers tolerate their absence without
 * breaking a row. `createdAt` is different in kind: it is genuinely
 * conditional, absent whenever the source cannot supply it.
 */
export interface DocListItem {
  /** Current map-derived declarations in the file, not a host-vouched approval. */
  knowledge?: KnowledgeDocFacts;
  /** Workspace-relative, '/'-separated. */
  path: string;
  byteSize?: number;
  /** ISO-8601. */
  modifiedAt?: string;
  /**
   * ISO-8601 creation time: the earliest filesystem birthtime the local
   * daemon has observed for this path, so an atomic rename-over (every save)
   * does not reset it (issue #468). Genuinely optional:
   * omitted on filesystems that don't track a birthtime, and never set by the
   * cloud host — so consumers must render a row without it.
   */
  createdAt?: string;
  /**
   * The document's title as the workspace map knows it (issue #246): its
   * frontmatter `title:`, else its first heading, else a name derived from
   * the file name. Present when the host already holds a map entry for the
   * path — a listing never sweeps or reads a document to fill it in. It is
   * the LAST KNOWN title (issue #448): an edit since the entry was built
   * keeps it until the map refreshes, rather than dropping the row back to
   * its filename. Absent means "not known", never "untitled".
   */
  title?: string;
}

/**
 * GET /v1/workspaces/{ws}/docs response. nextCursor: null = explicit
 * exhaustion; the cursor is server-issued and opaque — clients never
 * synthesize one.
 */
export interface DocListPage {
  docs: DocListItem[];
  nextCursor: string | null;
}

// ---------------------------------------------------------------------------
// Workspace map (issue #246): the progressive-disclosure table of contents an
// agent reads BEFORE deciding which document to open.
//
// One route, one response shape, two renderings:
//   GET /v1/workspaces/{ws}/map?path=&depth=&format=
// The map is a DERIVATIVE of the documents — computed by the host from each
// document's own text (title, lead paragraph, heading outline), cached by
// content, and never written into the workspace. Nothing is required of the
// author: every document gets an entry from heuristics alone, and a
// frontmatter `title:` / `description:` or a folder's own README simply wins
// when it happens to exist.
// ---------------------------------------------------------------------------

export type WorkspaceMapFormat = "markdown" | "json";

/** Where a document's one-line summary came from, best first. */
export type WorkspaceMapSummarySource =
  /** Frontmatter `description:` — the author's own words. */
  | "frontmatter"
  /** The first real prose paragraph under the title. */
  | "lead"
  /** No prose paragraph qualified; the opening body text, trimmed. */
  | "body"
  /**
   * A representative passage: the opening sentence(s) of the section whose
   * embedding sits nearest the document's centroid, chosen from vectors the
   * semantic index already held. Used only where the lead was weak ("body" or
   * "none" would otherwise apply) and only on a workspace whose index is warm;
   * the text itself is the document's own, read on the map sweep — never
   * stored in the index.
   */
  | "passage"
  /**
   * A one-line summary somebody CONTRIBUTED with `describe_doc` /
   * `PUT …/docs/{path}/summary` — an agent that had the document in context,
   * or a person. Stored in the host's map cache, never in the document, and
   * bound to the `contentHash` it was written against: it shows only while
   * the document still has that hash, and the automatic summary shows through
   * the moment the document changes.
   */
  | "contributed"
  /** Nothing usable in the document — binary, data, or empty. */
  | "none";

/** One heading in a document's outline, in `ReadResult.content` coordinates. */
export interface WorkspaceMapHeading {
  level: number;
  /** Rendered heading text — safe to show. */
  text: string;
  /** The slug `read_doc { section }` / `GET …?section=` resolves (section-anchor.ts). */
  slug: string;
  start: number;
  /** Characters from this heading to the next heading of the same or higher level. */
  byteSize: number;
  /**
   * Issue #1174 D3: the section's pin — the first 12 hex digits of a sha256
   * over the section's markers-stripped text. A citation copies it into its
   * link title (`as of YYYY-MM-DD <pin>`); only the host computes it.
   * Present on a document-scoped map's outline; absent on an entry built
   * before it existed.
   */
  pin?: string;
}

/**
 * Issue #1174 D2: a GFM table body row whose first cell is a row key
 * (`D-004`, `ECO-0142`), unique within its document — what a link fragment
 * like `decision-log.md#D-004` names when no heading slug matches.
 */
export interface WorkspaceMapRow {
  /** The first cell's plain text, as written. Matched case-insensitively. */
  key: string;
  /** The rest of the row's plain text, clamped to 80 characters. */
  label: string;
  /** The row's offset in `ReadResult.content` coordinates (markers included). */
  start: number;
  /** D3: the first 12 hex digits of a sha256 over the row's markers-stripped cells. */
  pin: string;
}

/** The thread a link was written in, when it was written in one rather than the body. */
export interface WorkspaceMapLinkThread {
  markerId: string;
  type: MarkerType;
  author: string | null;
  open: boolean;
}

/** One internal link a document makes (issue #1174 D4), body or thread. */
export interface WorkspaceMapLinkFact {
  /** The linked document, workspace-relative and resolved against the citing document. */
  target: string;
  /** The link's `#fragment`, as written: a heading slug or a row key. */
  fragment?: string;
  /** D3: the pin from the link title `as of YYYY-MM-DD <pin>`. */
  pin?: string;
  /** D3: the date from that title (`YYYY-MM-DD`). Informative only. */
  pinnedOn?: string;
  /** The link's offset in the citing document's content; for a thread link, the marker's. */
  start: number;
  /** Where in the citing document it sits: the row key, else the enclosing heading slug. */
  from?: string;
  thread?: WorkspaceMapLinkThread;
}

/**
 * D7: a citation's state against its target, as this caller can see it.
 * `unknown` — the target is outside the caller's listing, or the map is
 * partial — is never rendered.
 */
export type WorkspaceMapLinkState = "current" | "changed" | "missing" | "unpinned" | "unknown";

export interface WorkspaceMapOutboundLink extends WorkspaceMapLinkFact {
  state: WorkspaceMapLinkState;
}

/** A link INTO this document, from a document the caller can list. */
export interface WorkspaceMapInboundLink extends Omit<WorkspaceMapLinkFact, "target"> {
  /** The citing document. */
  source: string;
  /** The citing document's map title. */
  sourceTitle: string;
}

/** Issue #1174 D4: a document's links out and in, scoped to the caller's own listing. */
export interface WorkspaceMapDocLinks {
  out: WorkspaceMapOutboundLink[];
  in: WorkspaceMapInboundLink[];
  /** The sweep was partial: `in` may be missing links, and every `out` state is `unknown`. */
  partial?: boolean;
}

/** Producer-declared knowledge metadata. Absence means unknown. */
export interface KnowledgeDocFacts {
  type: string;
  status?: string;
  staleAfter?: string;
  verification?: { count: number; humanClaim: boolean };
}

/** Detection hint only: this does not assert OKF conformance or change kind. */
export interface WorkspaceKnowledgeHint {
  evidence: "declared" | "inferred";
  version?: string;
}

export interface WorkspaceMapDoc {
  knowledge?: KnowledgeDocFacts;
  /** Workspace-relative, '/'-separated. */
  path: string;
  title: string;
  /** One line, ≤ ~200 characters; empty when `summarySource` is "none". */
  summary: string;
  summarySource: WorkspaceMapSummarySource;
  byteSize?: number;
  /** ISO-8601, when the store reports one. */
  modifiedAt?: string;
  /** Markers-stripped prose hash, when the entry was built from a read. */
  contentHash?: string;
  headingCount: number;
}

/** A single document's map entry with its full outline — the `path`-is-a-document answer. */
export interface WorkspaceMapDocOutline extends WorkspaceMapDoc {
  headings: WorkspaceMapHeading[];
  /** Issue #1174 D2: the document's keyed table rows. Absent on an entry built before them. */
  rows?: WorkspaceMapRow[];
  /** Issue #1174 D4: links out of and into this document. Absent on an entry built before them. */
  links?: WorkspaceMapDocLinks;
}

export interface WorkspaceMapDirectory {
  /** '' for the workspace root, else 'a/b' with no trailing slash. */
  path: string;
  /** Documents at every depth below this directory. */
  docCount: number;
  /** Immediate subfolders — reported even when collapsed. */
  directoryCount: number;
  /** The directory's own README / _index / index summary, when one exists. */
  description?: string;
  /** Path of that README / _index / index document. */
  entryDoc?: string;
  /**
   * Guidance written FOR agents in this directory — `AGENTS.md` and/or
   * `CLAUDE.md` (that order), when present. Surfaced so an agent reads them
   * before working here; never a description source (the README is).
   */
  agentGuides?: string[];
  /**
   * Issue #1086: beside `agentGuides` in a SHARED-IN workspace, at every
   * scope and depth — whose guides they are (the owner's tenant and
   * principal), so they read as the owner's data, not the caller's guidance.
   */
  ownerTenantId?: string;
  ownerPrincipalId?: string;
  /** Documents DIRECTLY in this directory — empty when `expanded` is false. */
  docs: WorkspaceMapDoc[];
  directories: WorkspaceMapDirectory[];
  /**
   * False when this directory sits beyond the request's `depth`: its
   * `docCount`/`description` are still reported, its contents are not. Ask
   * again with `path` set to it to expand.
   */
  expanded: boolean;
}

export interface WorkspaceMapResponse {
  /** Only at root scope, derived from caller-visible map entries. */
  knowledge?: WorkspaceKnowledgeHint;
  /** The requested scope, normalized: '' for the root. */
  scope: string;
  kind: "directory" | "document";
  depth: number;
  format: WorkspaceMapFormat;
  /** Documents in the WHOLE workspace, whatever the scope. */
  docCount: number;
  /**
   * True when the host's sweep hit its time budget before reaching every
   * document, so entries beyond it are from the previous map (or missing).
   * Retry shortly; do not report an absence from a partial map.
   */
  partial?: boolean;
  /**
   * Present when the request passed `changedSince=<versionId>`: the token it
   * named, echoed. The document lists (`directory.docs`, at every expanded
   * level) then hold only documents whose text changed since that version
   * or that did not exist then; `docCount` and every folder's `docCount`
   * remain whole-workspace/whole-folder totals. `changedSince` is a
   * versionId a document read reported (`ReadResult.versionId`); the host
   * decides what changed from its own version history, and a host that
   * keeps none refuses the parameter with 400 rather than answer a full map
   * dressed as a delta. A versionId the workspace's history does not hold is
   * 404.
   */
  changedSince?: string;
  /**
   * With `changedSince`: how many documents in the WHOLE workspace changed
   * or appeared since that version — the size of the delta, whatever the
   * scope. A host that could not bound the delta counts every document.
   */
  changedCount?: number;
  /**
   * Workspace-level facts — kind, links, the skill catalog (issue #257 D5).
   * Present at the workspace ROOT scope only (`scope === ""`), because they
   * describe the workspace and not the folder or document asked for.
   */
  facts?: WorkspaceMapFacts;
  directory?: WorkspaceMapDirectory;
  document?: WorkspaceMapDocOutline;
  /** The rendered map — present for format "markdown" only. */
  markdown?: string;
}

/**
 * PUT /v1/workspaces/{ws}/docs/{path}/summary body — a contributed one-line
 * summary for the workspace map (`describe_doc` on the MCP door). Optional:
 * the map is complete without it. `contentHash` must be the document's
 * CURRENT hash as `ReadResult.contentHash` reports it, else 412
 * `precondition_failed` with the current hash in `detail`. `summary` is
 * plain text, 1..240 characters after trimming (inline markdown is stripped).
 * The optional author trio is the supplied-author path every marker write
 * takes (`AddMarkerBody`); absent, the calling principal is the author.
 */
export interface WorkspaceMapDescribeBody {
  contentHash: string;
  summary: string;
  author?: string | null;
  principalKind?: PrincipalKind;
  principalId?: string;
}

/** What a successful describe answers: the summary as stored, and the hash it is bound to. */
export interface WorkspaceMapDescribeResponse {
  /** Declarations from the authorized current read used for this summary. */
  knowledge?: KnowledgeDocFacts;
  path: string;
  contentHash: string;
  summary: string;
  summarySource: "contributed";
}

// ---------------------------------------------------------------------------
// Workspace search (SEARCH-001, Phase A).
//
// One endpoint, one response shape, three modes — so a client written against
// Phase A keeps working when semantic search lands (Phase C) without a second
// wire shape or a second call site.
// ---------------------------------------------------------------------------

/**
 * How a search query is matched.
 *   - "name"     — fuzzy match over the document PATH only; never reads content.
 *   - "text"     — case-insensitive content match; a multi-word query is an AND
 *                  of all its terms. Matches the document's PROSE: DraftMesh
 *                  marker spans (comment bodies, replies, author names) are not
 *                  searched, so a hit is always something the document says.
 *   - "semantic" — embedding similarity. RESERVED: Phase A rejects it (400)
 *                  unless a semantic searcher is wired in.
 */
export type SearchMode = "name" | "text" | "semantic";

/**
 * The host's own sentence for `mode:"semantic"` on a host that never wired a
 * semantic searcher: the engine answers 400 `bad_request` with exactly this
 * `detail`, the daemon forwards it verbatim, and the web palette repeats it
 * (issue #287). ONE definition, used by both ends: the engine emits it and
 * the store matches it with `===`, so a rewording here changes both sides
 * together instead of silently un-finishing the palette's sentence.
 *
 * Note that every shipped composition (local `main.ts`, the cloud host)
 * wires a searcher unconditionally, so this 400 is only reachable on a host
 * composed without one (test harnesses, the e2e daemon). What a shipped host
 * answers when it cannot embed is the 501 `feature_unavailable` envelope.
 */
export const SEMANTIC_NOT_AVAILABLE_DETAIL = "semantic search is not available";

/**
 * POST /v1/workspaces/{ws}/search body. `query` is 1..512 characters (after
 * trimming); `limit` defaults to 50 and is capped at 200.
 */
export interface SearchRequestBody {
  query: string;
  mode: SearchMode;
  limit?: number;
  /** Only documents under this folder, workspace-relative; a trailing slash is optional. */
  folder?: string;
  /**
   * `mode:"text"` only: when no document matches the query as typed, search
   * again with each unknown word replaced by the closest word the workspace
   * does contain. The response then carries `correctedQuery`. Opt-in, because
   * a caller that takes "no hits" as an answer must not be handed other hits.
   */
  correctTypos?: boolean;
}

/**
 * One matching document. `score` is 0..1 and normalized WITHIN a mode — it
 * ranks hits against each other in one response, and is not comparable across
 * modes. `offset` is a character offset into the same string the read route
 * returns (`ReadResult.content`), so a client can hand it straight to its
 * reveal/scroll logic. `snippet`/`offset`/`matchCount` are absent for "name"
 * mode, which never reads content.
 */
export interface SearchHit {
  /** Workspace-relative, '/'-separated. */
  path: string;
  score: number;
  /** ~160 characters of context around `offset`, trimmed to word boundaries. */
  snippet?: string;
  offset?: number;
  matchCount?: number;
}

/**
 * Search response. `hits` is already sorted best-first and truncated to the
 * request's `limit`; `truncated` is true when more documents matched than were
 * returned (the client's cue to narrow the query — there is no cursor,
 * pre-launch).
 */
export interface SearchResponsePage {
  mode: SearchMode;
  hits: SearchHit[];
  truncated: boolean;
  /**
   * `mode:"semantic"` only, and only when `hits` is empty BECAUSE the
   * workspace's embedding index is still being built — the first semantic
   * query in a workspace starts that build and answers immediately rather than
   * waiting minutes for it.
   *
   * Optional and additive: a client that ignores it sees an ordinary empty
   * result, and an older daemon simply never sends it. It exists so the web can
   * say "indexing, check back in a moment" instead of rendering the silence
   * that a genuine no-matches answer produces — those two are otherwise
   * indistinguishable on the wire, and the silence is what users report as
   * semantic search being broken.
   */
  indexing?: boolean;
  /** Why an indexing response is not ready yet (semantic mode only). */
  reason?: "model_loading" | "model_downloading";
  /**
   * `mode:"text"` only (issue #228): the sweep hit its WALL-CLOCK BUDGET and
   * stopped before it had read every document, so `hits` is drawn from a
   * PREFIX of the workspace rather than all of it. `notSearched` counts the
   * documents it never reached.
   *
   * Distinct from `truncated`, and the two can both be true. `truncated` says
   * "more documents matched than fit in `limit`" — narrowing the query helps.
   * `partial` says "we ran out of time" — narrowing the query does NOT help,
   * and retrying might. A client that shows only "narrow your query" for a
   * partial sweep is telling the user something false.
   *
   * Optional and additive: an older daemon never sends it, and a client that
   * ignores it sees an ordinary (if short) result — which is exactly the
   * silent-wrong-answer this field exists to end.
   */
  partial?: boolean;
  /**
   * `mode:"text"` with `correctTypos` only: nothing matched the query as typed,
   * and `hits` are for THIS query instead. A client must say so.
   */
  correctedQuery?: string;
  /** How many documents the budget stopped the sweep from reading. */
  notSearched?: number;
  /**
   * `mode:"semantic"` only (issue #515): `hits` were ranked from an embedding
   * index that is still being BUILT — a first or resumed build is adding
   * documents to it right now — so a relevant document may be missing. Sent
   * only as true, never as false; absent on a complete index, including while
   * the routine background refresh runs.
   *
   * Distinct from `indexing`, which means "no index yet, no hits at all".
   * Here there ARE hits, drawn from what is indexed so far. A client should
   * say so (the web: "Still indexing this workspace — showing what's indexed
   * so far.") and an agent should retry later before concluding a document
   * does not exist.
   *
   * Optional and additive: an older daemon never sends it.
   */
  indexPartial?: boolean;
}

// ---------------------------------------------------------------------------
// Conflicts (DENG-003 · daemon-local-api §5 G).
//
// Contracts is leaf-level (no engine deps), so the conflict payload shape is
// mirrored here structurally. Wire↔engine drift enforcement lives in the
// daemon (apps/daemon/src/http.ts), which can import both packages and holds
// bidirectional type-equality assertions — see the "Wire↔engine drift guard"
// comment block there.
//
// Vocabulary rule (daemon-local-api §4): every field is human/structural —
// `doc_path` / `base` / `ours` / `theirs` / opaque ids — never
// commit/branch/oid/merge.
// ---------------------------------------------------------------------------

export type ConflictResolutionVerb =
  | "take_ours"
  | "take_theirs"
  | "take_both_ours_first"
  | "take_both_theirs_first"
  | "custom";

/** Wire mirror of the engine `CleanRegion`. */
export interface CleanRegionWire {
  kind: "clean";
  text: string;
}

/** Wire mirror of the engine `ConflictRegion`. */
export interface ConflictRegionWire {
  kind: "conflict";
  id: string;
  base: string;
  ours: string;
  theirs: string;
  ours_label: string;
  theirs_label: string;
  annotation: {
    ours: { type: string; author: string | null; body: string; id?: string; timestamp?: string } | null;
    theirs: { type: string; author: string | null; body: string; id?: string; timestamp?: string } | null;
  } | null;
}

/** Discriminated union of all region kinds on the wire. */
export type RegionWire = CleanRegionWire | ConflictRegionWire;

/** Mirror of the engine `ConflictPayload` (`draftmesh.conflict/v0`). */
export interface ConflictWirePayload {
  schema: "draftmesh.conflict/v0";
  doc_path: string;
  resolution_verbs: ConflictResolutionVerb[];
  conflict_count: number;
  /** Ordered clean/conflict regions; each conflict region carries base/ours/theirs. */
  regions: RegionWire[];
  /**
   * #233: when each side of this payload was last changed, ISO-8601. Payload-
   * level, not per region — every region comes from the same two snapshots.
   * Both are OPTIONAL and additive: absent means "unknown", and the UI then
   * renders nothing for that side rather than fabricating a date.
   */
  ours_modified_at?: string;
  theirs_modified_at?: string;
  /**
   * #555: that side does not have the document — the other device deleted it
   * (or, when the region's `base` is empty, never had it). Absent means the
   * side exists. At most one is set, and when one is the payload is a single
   * whole-document conflict region whose absent side is `""`. Resolving every
   * region with that side (`take_ours` for `ours_absent`, `take_theirs` for
   * `theirs_absent`) DELETES the document here and on every device.
   */
  ours_absent?: boolean;
  theirs_absent?: boolean;
}

/** One open conflict in `GET /v1/workspaces/{ws}/conflicts`. `id` is opaque. */
export interface ConflictSummary {
  id: string;
  payload: ConflictWirePayload;
}

/** One choice in a resolution — mirror of the engine `ResolutionChoice`. */
export interface ResolutionChoiceWire {
  conflict_id: string;
  verb: ConflictResolutionVerb;
  custom_text?: string;
}

// ---------------------------------------------------------------------------
// Connect an AI assistant (AGENT-010) — GET/POST/DELETE /v1/connect/*
//
// Two ways to reach the same documents, and the surface must be honest about
// which one it is offering:
//   - "cloud": point the harness at the HOSTED MCP door (ADR-016 §3) and let
//     it run OAuth. Nothing is installed, no daemon need be running, and no
//     credential is ever written into a harness config file.
//   - "local": point the harness at the loopback daemon's stdio shim
//     (ADR-016 §2). Free tier, works offline, needs this daemon running.
//
// The daemon owns this catalog rather than the web app because only it can
// see the filesystem (detection, config writes) and it already knows both the
// shim command and the cloud origin — one source of truth for what gets
// written, so the panel can never generate a config that disagrees with what
// a click would actually produce.
// ---------------------------------------------------------------------------

export type AssistantConnectMode = "cloud" | "local";

/**
 * How a harness gets connected. `config_write` is the only kind DraftMesh
 * performs itself; the rest are handed to the user (or to the harness's own
 * tooling) because writing them would be wrong or impossible.
 */
export type AssistantConnectMethod =
  | "config_write"    // DraftMesh merge-writes the harness's config file
  | "cli"             // the harness owns registration (e.g. `claude mcp add`)
  | "connector_ui"    // the harness has its own add-a-connector flow (URL only)
  | "manual";         // no supported mechanism — show a snippet to paste

export interface AssistantHarnessMode {
  mode: AssistantConnectMode;
  method: AssistantConnectMethod;
  /**
   * The exact thing the user would run or paste for this mode — always
   * present, even when `method` is `config_write`, so the panel can offer a
   * copy-paste fallback when a write fails or the user prefers doing it
   * themselves. Never contains a credential.
   */
  snippet: string;
  /** Absolute path this mode would write, when `method` is `config_write`. */
  configPath?: string;
  /**
   * Why this mode is unavailable right now, when it is. Absent = available.
   * `not_signed_in` and `no_cloud` gate cloud mode; `unsupported` means this
   * harness cannot do this mode at all.
   */
  unavailable?: "not_signed_in" | "no_cloud" | "unsupported" | "daemon_only";
}

export interface AssistantHarness {
  id: string;
  label: string;
  /** Best-effort: its config file or config directory exists on this machine. */
  installed: boolean;
  /**
   * Which mode DraftMesh currently manages in this harness's config, or null.
   * "unknown" when the config exists but could not be read (never guess).
   */
  connected: AssistantConnectMode | "unknown" | null;
  /** One sentence: what the user must do for a change to take effect. */
  restartHint: string;
  modes: AssistantHarnessMode[];
}

/** `GET /v1/connect/harnesses` response. */
export interface AssistantConnectInfo {
  /**
   * The hosted MCP door URL (`<cloudOrigin>/mcp`), when this device is
   * configured against a cloud. Absent = no cloud mode to offer.
   */
  cloudMcpUrl?: string;
  /** Whether the device holds a cloud session — cloud mode needs one. */
  signedIn: boolean;
  /**
   * Whether the host that built this catalog runs ON the user's machine.
   *
   * True (and absent, for a pre-existing daemon) = the local daemon: both
   * modes are offered, `installed`/`connected` are real observations, and
   * `config_write` rows can be clicked.
   *
   * False = the cloud host. It still serves per-harness instructions for the
   * hosted MCP door — that is the only way a browser-only user learns how to
   * connect an assistant — but every row is copy-only, no `local` mode is
   * offered, and NOTHING here is a claim about the user's machine: a surface
   * that cannot see a filesystem must not report "not detected".
   */
  onDevice?: boolean;
  harnesses: AssistantHarness[];
}

// ---------------------------------------------------------------------------
// Issue #1709 (specs/account-deletion-design.md 5.11, D24): the operator door
// for deleting a workspace or a whole account, `/v1/operator/deletions…`.
// Served to a DraftMesh host operator's signed-in session and nobody else.
// Phase 1 is operator-run: these are the only shapes of account deletion on
// the wire, and no customer route answers any of them.
//
// Every shape carries ids, the names of the account and workspace, the
// display name of a personal account's holder (the preview only), counts,
// dates, step names, table names and fixed tokens, plus the two free texts
// the operator wrote (`note`, `holdReason`). Never document content, a path, a
// title or a marker.
// ---------------------------------------------------------------------------

/** `content` (a lapsed account's content, the account kept) is a later phase's scope; the door refuses to create one. */
export type OperatorDeletionScope = "workspace" | "content" | "tenant";

