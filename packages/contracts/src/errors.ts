export const MEMBER_SUSPENDED_MESSAGE = "Your access to this organization has been suspended by an administrator. Contact your organization's admin.";

/**
 * Issue #1580: the sentence an `export_owner_only` refusal carries in place of
 * the `forbidden` action's generic copy. It names the rule, which is the one
 * thing the caller is missing.
 */
export const EXPORT_OWNER_ONLY_MESSAGE = "Only the workspace's owner or an organization admin can export it.";

/**
 * Issue #1709 (specs/account-deletion-design.md 5.11): the sentence a
 * `deletion_owner_only` refusal carries. It names the rule.
 */
export const DELETION_OWNER_ONLY_MESSAGE = "Only the account holder or an organization admin can delete this.";

/**
 * Issue #1709: why a deletion request, or its cancellation, is refused
 * `deletion_blocked` (409), on the envelope's `detail.reason`.
 *
 *   owns_organization      the person is the billing owner of an organization (`detail.organizations` names them)
 *   last_admin             the person is the last admin of an organization (`detail.organizations`)
 *   host_operator_account  the account homes a DraftMesh operator's own identity
 *   account_kind_unknown   the account is neither clearly personal nor clearly an organization
 *   account_request_open   a workspace: the account's own deletion request is open and already covers it
 *   request_held           a deletion request of the account is on hold, and a hold keeps everything
 *   request_running        a cancel: the deletion has started and can no longer be cancelled here
 *   request_not_yours      a cancel: the open request was made by DraftMesh support, not through this door
 */
export type DeletionBlockedReason =
  | "owns_organization"
  | "last_admin"
  | "host_operator_account"
  | "account_kind_unknown"
  | "account_request_open"
  | "request_held"
  | "request_running"
  | "request_not_yours";

/** The sentence for each `deletion_blocked` reason. Says what the product does, and promises nothing. */
export const DELETION_BLOCKED_MESSAGES: Record<DeletionBlockedReason, string> = {
  owns_organization: "You are the billing owner of an organization. Transfer its ownership or delete the organization first.",
  last_admin: "You are the last admin of an organization. Make someone else an admin or delete the organization first.",
  host_operator_account: "This account cannot be deleted here. Ask the person who runs this DraftMesh server.",
  account_kind_unknown: "This account cannot be deleted here. Ask the person who runs this DraftMesh server.",
  account_request_open: "The whole account is already scheduled for deletion, which includes this workspace.",
  request_held: "A deletion request for this account is on hold. Ask the person who runs this DraftMesh server.",
  request_running: "The deletion has started and can no longer be cancelled.",
  request_not_yours: "This deletion was scheduled by the person who runs this DraftMesh server. Ask them to change it.",
};

// Error-code → HTTP status + log tag map. The tag strings are a stable
// observability contract consumed by downstream log queries and alerts; treat
// them as public identifiers and change them deliberately.

export type SyncErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "gone"
  | "precondition_failed"
  | "payload_too_large"
  | "rate_limited"
  | "bad_request"
  | "insecure_transport"
  | "base_required"
  | "resolution_invalid"
  | "unsupported_format"
  | "invalid_json"
  | "invalid_reference"
  | "path_refused"
  | "unprocessable"
  | "already_exists"
  | "checkout_completed"
  | "agent_allowance_exhausted"
  | "feature_unavailable"
  | "suggestion_orphaned"
  | "anchor_not_found"
  | "upload_expired"
  | "folder_not_empty"
  | "agent_access_disabled"
  | "connector_access_blocked"
  | "member_suspended"
  | "legal_acceptance_required"
  | "kind_invalid"
  | "link_not_owner"
  | "export_owner_only"
  | "deletion_owner_only"
  | "deletion_blocked"
  | "link_cycle"
  | "link_request_stale"
  | "skill_invalid"
  | "memory_workspace_required"
  | "memory_policy_off"
  | "memory_secret_detected"
  | "memory_entry_too_large"
  | "skill_not_approved"
  | "skill_install_gate_required"
  | "guest_link_not_allowed_for_kind"
  | "signal_contained"
  | "uncertain_result"
  | "session_revocation_incomplete"
  | "human_required"
  | "server_error";

export interface SyncErrorSpec {
  status: number;
  tag: string;
}

export const SYNC_ERRORS: Record<SyncErrorCode, SyncErrorSpec> = {
  unauthorized:        { status: 401, tag: "auth.unauthorized" },
  forbidden:           { status: 403, tag: "authz.denied" },
  not_found:           { status: 404, tag: "resource.not_found" },
  // 410 is only ever emitted to the bearer of a real, server-issued token —
  // a guest link (ADR-008) or an agent task's callback credential (AGENT-007).
  // It tells the caller something about the token they already hold
  // (expired / revoked / its task is over), never whether a document exists.
  // Unknown/out-of-scope stays 404.
  gone:                { status: 410, tag: "guestlink.gone" },
  precondition_failed: { status: 412, tag: "sync.stale" },
  payload_too_large:   { status: 413, tag: "doc.too_large" },
  rate_limited:        { status: 429, tag: "api.rate_limited" },
  bad_request:         { status: 400, tag: "request.malformed" },
  // A request refused at the TRANSPORT gate, before anything looked at the
  // token, the body or the route: the origin requires TLS (ADR-009
  // `requireSecureTransport`) and this request did not arrive over it. Split
  // out of `bad_request` because the two send a debugger to opposite places —
  // `bad_request` says "your request is wrong", this says "your proxy is". A
  // deployment whose reverse proxy drops `X-Forwarded-Proto` fails EVERY guest
  // link and every hosted MCP handshake, and the old shared 400 pointed the
  // investigation at the grant model instead of the proxy config.
  //
  // Deliberately still 400, not 426 Upgrade Required: the status is what the
  // gate has always answered and clients classify it as terminal-and-no-leak
  // on that basis. The `code` is what carries the new information.
  insecure_transport:  { status: 400, tag: "transport.insecure" },
  base_required:       { status: 400, tag: "request.base_required" },
  resolution_invalid:  { status: 422, tag: "conflict.resolution_invalid" },
  // A marker/approval write aimed at a format that has no markers (JSON data
  // docs), or any future format-capability mismatch. Permanent for this
  // (path, operation) pair — fix the request, never retry.
  unsupported_format:  { status: 400, tag: "doc.unsupported_format" },
  // A DraftMesh-side save of a .json doc whose content does not parse. The
  // client's move is to fix the content and resubmit.
  invalid_json:        { status: 400, tag: "doc.invalid_json" },
  // Same posture for a Google reference doc (issue #143) whose content is not
  // a JSON object with a usable Drive pointer. Save-gate only, like
  // `invalid_json` — a corrupt reference on disk still lists, opens and syncs.
  invalid_reference:   { status: 400, tag: "doc.invalid_reference" },
  // A write that would put a file at a name the workspace refuses (issue
  // #1074): a dot-prefixed file or folder (agent and editor config that runs
  // code on teammates' machines), a Windows device name, ":", a trailing dot
  // or space, or a case/normalization twin of an existing name. Its own code
  // so the refusal names the rule: under bare `bad_request` a sync push that
  // carried one such file failed whole with nothing to say which. A 400 like
  // bad_request, so an older client's status fallback still reads it as one.
  path_refused:        { status: 400, tag: "doc.path_refused" },
  // A syntactically well-formed request whose CONTENT is rejected by a
  // semantic rule (AGENT-003: a display name that is absurdly long or carries
  // control characters). Distinct from bad_request only in status/tag — it
  // shares the fix_request action, because the client's move is identical:
  // fix the value and resubmit, never retry.
  unprocessable:       { status: 422, tag: "request.unprocessable" },
  // A well-formed request refused because the SINGLETON it would create is
  // already there (MT-005: one active organization request per user). The
  // other 409s in this table are all the wrong answer for that
  // condition, and not merely stylistically: each carries a client action that
  // routes somewhere actively wrong — `folder_not_empty` asks for another
  // folder, `suggestion_orphaned` dismisses a marker. The client's move here is none of those: look at the
  // thing that already exists. Its id, when the server can name it, travels in
  // the envelope's `detail`.
  already_exists:      { status: 409, tag: "request.already_exists" },
  checkout_completed:  { status: 409, tag: "billing.checkout_completed" },
  // Issue #429 (specs/agent-activity-meter-design.md D4): an agent's metered
  // mutation refused because the organization's monthly agent-action pool
  // (allowance + purchased credits) is used up. 403, not 429: waiting a few
  // seconds never helps — only the next UTC month does (top-ups are not sold, #886). The
  // envelope's `detail` carries { used, allowance, credits, periodResetsAt }.
  agent_allowance_exhausted: { status: 403, tag: "billing.agent_allowance_exhausted" },
  feature_unavailable: { status: 501, tag: "feature.unavailable" },
  suggestion_orphaned: { status: 409, tag: "marker.orphaned" },
  // Issue #478 (spec phone-image-upload D5): an `embed-image` request whose
  // `after` passage does not resolve EXACTLY in the document as it is now —
  // the quote is gone, edited, empty, or only occurs inside a marker. The
  // server never guesses a position (unlike `addMarker`, which falls back), so
  // nothing was written. Its own code rather than `suggestion_orphaned`: that
  // one's action dismisses a marker, and there is no marker here. The client's
  // move is to tell the person the image was stored but not placed.
  anchor_not_found:    { status: 409, tag: "doc.anchor_not_found" },
  // Staging is principal-bound; unknown, foreign and expired IDs answer alike.
  upload_expired:      { status: 410, tag: "doc.upload_expired" },
  folder_not_empty:    { status: 409, tag: "workspace.folder_not_empty" },
  // The two admin kill switches (issue #50), refused at the hosted MCP door.
  // Both are 403 and NOT the indistinguishable 401 every other rejection on
  // that door answers, and the split is deliberate (ADR-021 §5): the caller
  // here is an AUTHENTICATED, admitted member of an admitted org whose
  // credential is perfectly valid. Nothing is being concealed from them —
  // their own administrator turned this off, and the only useful answer says
  // so. A 401 would send a conforming MCP client into an auth loop it can
  // never win.
  //
  // Two codes, not one, because the two levers have different blast radii and
  // different remedies: the first is org-wide and covers every non-human
  // caller, the second is one person's connector. They share an ACTION (the
  // move is identical — ask an administrator) exactly as `unsupported_format`
  // and `invalid_json` share `fix_request`.
  agent_access_disabled:    { status: 403, tag: "authz.agent_access_disabled" },
  connector_access_blocked: { status: 403, tag: "authz.connector_blocked" },
  member_suspended: { status: 403, tag: "authz.member_suspended" },
  // Issue #1711: a signed-in person, or an organization being created, has no
  // recorded acceptance of the Terms and Privacy Policy in force. Only ever
  // answered while the texts are published; 403
  // because the session is valid and re-authenticating changes nothing. The
  // session gate's answer carries `legal`, the notice to accept. A personal
  // API token and an OAuth connector session act for one person and are
  // refused with it too while that person owes an acceptance (the `detail`
  // says to sign in in a browser and agree); an organization's registered
  // agent never is.
  legal_acceptance_required: { status: 403, tag: "legal.acceptance_required" },
  // Workspace types and links (issue #257).
  //
  // A PATCH/create body naming a workspace kind that is not one of the four
  // (`WORKSPACE_KINDS`). Its own code rather than plain `bad_request` because
  // the vocabulary is a published contract an agent writes against: a caller
  // that invented "notebook" needs to be told the enum is the problem, not
  // that "the request was malformed" somewhere in a body it may have built
  // correctly in every other respect.
  kind_invalid:        { status: 400, tag: "workspace.kind_invalid" },
  // A link (or unlink, or retype) attempted by someone who does not OWN the
  // workspace(s). Linking requires ownership of BOTH ends (spec D4): under a
  // looser rule a grantee of one shared document could make a workspace of
  // theirs appear in your project's "Contains" list, and you could not remove
  // it. Split from `forbidden` so the refusal names the rule — being able to
  // SEE both workspaces is not enough, and a caller who can read the parent
  // would otherwise read the generic 403 as a bug.
  link_not_owner:      { status: 403, tag: "authz.link_not_owner" },
  // Issue #1580: a workspace zip export asked for by someone who demonstrably
  // reaches the WHOLE workspace (a grant on all of it, directly or through a
  // group, or the auditor role) but is neither the account that owns it nor an
  // admin of its organization; only those two export a workspace. Split from
  // `forbidden` for the reason `link_not_owner` is: the refusal names its rule,
  // where a bare 403, or a 404 on a workspace the caller is looking at, reads
  // as a fault. A caller holding only document grants keeps `not_found`.
  export_owner_only:   { status: 403, tag: "authz.export_owner_only" },
  // Issue #1709 phase 2 (specs/account-deletion-design.md D25, 5.11): a
  // deletion request, or its cancellation, asked for by a signed-in member of
  // the account who is neither its holder nor an admin of its organization.
  // Split from `forbidden` for the reason `export_owner_only` is: the refusal
  // names its rule. Emitted only by the self-serve deletion door, which
  // exists only with DRAFTMESH_ACCOUNT_DELETION=self-serve.
  deletion_owner_only: { status: 403, tag: "authz.deletion_owner_only" },
  // Issue #1709 phase 2: the request cannot be taken, or cancelled, as things
  // stand: the person owns or is the last admin of an organization (D8), the
  // account's own request already covers the workspace, a request is on hold,
  // or the deletion has started. A 409 like the other "the state you asked
  // for conflicts with the state that is" refusals; `detail.reason` says
  // which (`DeletionBlockedReason`).
  deletion_blocked:    { status: 409, tag: "deletion.blocked" },
  // A `part_of` link that would make a workspace part of itself, directly or
  // transitively. Refused at write time, when the whole graph the check needs
  // is one owner's. A 409 like the other "the state you asked for conflicts
  // with the state that is" refusals, with its own tag because a cycle is a
  // graph fault and nothing else in this table is.
  link_cycle:          { status: 409, tag: "workspace.link_cycle" },
  // Issue #264 D2: accepting a cross-owner link request whose premise no
  // longer holds — the requester no longer owns the end they asked from. The
  // request is closed as it is refused, so a retry is `not_found`. A 409
  // rather than a 403: the consenter is entitled to decide, it is the state
  // that has moved.
  link_request_stale:  { status: 409, tag: "workspace.link_request_stale" },
  // A skill workspace that does not satisfy the Agent Skills layout, refused
  // at EXPORT (spec D6) — never at save, and never at listing: the check
  // reports, it does not enforce (D3). 422 rather than 400 because the
  // request is perfectly well formed; it is the workspace's CONTENT that is
  // not yet a skill. The individual problems ride the envelope's `problems`.
  skill_invalid:       { status: 422, tag: "workspace.skill_invalid" },
  // Issue #707: a remember (or a memory decision) aimed at a workspace whose
  // kind is not `memory`. The request is well formed; it names the wrong
  // workspace — a memory entry is only ever filed where memory lives, never
  // sprayed into a project as a loose file. 422 like `skill_invalid`.
  memory_workspace_required: { status: 422, tag: "workspace.memory_required" },
  // Issue #707: the memory workspace's effective policy (owner choice capped
  // by the org ceiling) is "off", so agents may not remember here at all. A
  // 403 because the caller is refused by a rule, not by its request — and the
  // rule's OWNER is the workspace owner, which the action says (contact_owner).
  memory_policy_off:   { status: 403, tag: "authz.memory_policy_off" },
  // Issue #707 credential tripwire: an agent write into a memory workspace
  // whose text looks like a secret (a key, a token, a password). Refused
  // outright rather than redacted, because memory is read back into every
  // later agent's context — a secret stored there is a secret re-broadcast.
  // The tag names the class, never the matched bytes.
  memory_secret_detected: { status: 422, tag: "doc.memory_secret_detected" },
  // Issue #707: one entry over MEMORY_ENTRY_MAX_BYTES. A memory entry is one
  // fact, not a document; a 422 (not 413 `payload_too_large`) because the
  // body is small enough to accept — it is the memory rule it breaks, and the
  // fix is to split or trim the entry.
  memory_entry_too_large: { status: 422, tag: "doc.memory_entry_too_large" },
  // Issue #707: an install from a skill workspace whose gate is "approved"
  // while no version has been approved yet. 422: well formed, but the
  // workspace's state does not yet allow it — a person must approve first.
  skill_not_approved:  { status: 422, tag: "workspace.skill_not_approved" },
  // Issue #707: the org requires an install gate on skill workspaces and the
  // request would turn it off (or install ungated). An ADMINISTRATOR policy,
  // hence 403 and `contact_admin`, distinct from the owner-level refusal.
  skill_install_gate_required: { status: 403, tag: "authz.skill_install_gate_required" },
  // Issue #707: a guest link requested on a workspace kind that never admits
  // one (memory — it is read back into agent context, so an anonymous reader
  // is a leak path). The request is well formed; the kind refuses it.
  guest_link_not_allowed_for_kind: { status: 422, tag: "share.guest_link_not_allowed_for_kind" },
  // Issue #1609: a security signal whose status is `contained` (reserved for
  // the Phase 4 containment step) cannot be re-reviewed from the console. A
  // 409 like `link_request_stale`: the caller may review signals, it is the
  // signal's state that refuses the change.
  signal_contained:    { status: 409, tag: "security.signal_contained" },
  // A local MCP transport disappeared after a mutation was sent. The shim
  // cannot know whether the daemon committed it, so automatic retry is unsafe.
  // This is a client-side envelope (not an HTTP response), but it belongs in
  // the shared vocabulary so every MCP failure stays typed and classifiable.
  uncertain_result:    { status: 409, tag: "mcp.result_uncertain" },
  // Phase 4: an agent asked to make a decision a PERSON must make — a sign-off
  // request or question carrying `requires`, a rule of the workspace's policy
  // file, or an invalid policy file (agents read-only until an owner fixes
  // it). 403 because the credential is fine and nothing in the request can be
  // fixed; the envelope's `humanRequired` names who can act.
  human_required:      { status: 403, tag: "authz.human_required" },
  server_error:        { status: 500, tag: "sync.server_error" },
  session_revocation_incomplete: { status: 503, tag: "auth.revocation_incomplete" },
};

export function errorSpec(code: SyncErrorCode): SyncErrorSpec {
  return SYNC_ERRORS[code];
}

/**
 * WHY a `forbidden` was answered, when the refusing gate can say so without
 * revealing anything the caller does not already hold (issue #280).
 *
 * A reasoned `forbidden` is answered in one of two safe situations: to a
 * caller who has demonstrably reached the resource — a grant on the
 * document, or a grant across the workspace — so naming the rule that
 * stopped them leaks nothing, they already know the thing exists; or where
 * the refusal is independent of the resource entirely (`organization_required`,
 * which answers identically for every workspace id, real or not, and so
 * reveals nothing about any of them). What it buys is the difference between
 * "re-plan" and "retry": an agent told its capability is too low asks for a
 * higher one; an agent told it hit the enumeration ceiling stops asking for
 * a listing and names a path instead. Without the reason, both read as the
 * same string and the caller's only move is to try again.
 *
 *   - `capability_too_low` — the caller holds a grant on this document, and
 *     it is below what the operation needs. The envelope's `capability`
 *     (held) and `required` (needed) say by how much.
 *   - `agent_enumeration_ceiling` — the caller is an agent holding a
 *     WORKSPACE-level grant, which reaches every document in the workspace
 *     by path but never a listing of them (#115's deliberate ceiling: an
 *     agent does not inventory a workspace at any capability). The envelope
 *     carries `capability` (held) and no `required`, because no capability
 *     lifts it.
 *   - `decide_not_granted` — the caller is an agent holding a grant on this
 *     document, and the document's owner has not set the ADR-023 `decide`
 *     flag on it, so accepting or rejecting a suggestion stays a human act.
 *     The envelope carries `capability` (held) and no `required`: decide is
 *     an owner-set flag on an `edit` grant, not a rung above it.
 *   - `assistant_decide_not_enabled` — the caller reached a LOCAL daemon's
 *     agent door, and the person has not switched on "Assistants may accept
 *     and reject suggestions" for this workspace (issue #309). The local door
 *     has no grant row to hang a `decide` flag on — a local harness's identity
 *     is self-asserted (ADR-007) — so the authority is a per-workspace, per-
 *     device switch the person flips in the app, off by default. The envelope
 *     carries neither `capability` nor `required`: the local door is already
 *     full `edit` on every document, so no rung lifts this — only the switch
 *     does.
 *   - `not_addressee` — the caller holds a grant on this document below
 *     `edit`, and the marker it tried to close is ADDRESSED to someone else
 *     (issue #290): a comment, question or sign-off request carrying
 *     `assignedTo` — or, since issue #449, whose envelope `mentions` names
 *     another human — is closed by its creator, by the person it assigns or
 *     mentions by id, or by an `edit` holder. The envelope carries `capability` (held) and
 *     `required: "edit"` — the one rung that lifts it — and a reply stays
 *     open to the caller at the rung it holds.
 *
 * Deliberately NOT a new `SyncErrorCode`: the code stays `forbidden` and the
 * client action stays `forbidden` (nothing to retry, nothing to fix in the
 * body). The reason rides beside them, exactly as `detail` and `problems` do.
 */
export type ForbiddenReason =
  | "capability_too_low"
  | "api_token_not_permitted"
  | "api_token_ceiling"
  /**
   * `auditor_read_only` — the caller holds the organization's `auditor` role
   * (issue #285): every document at `view`, the console readable, nothing
   * writable. The envelope's `capability` is always `view` and `required` says
   * what the call needed. Nothing the caller can ask for lifts it — only an
   * admin changing their role does.
   */
  | "auditor_read_only"
  /**
   * `reviewer_seat_ceiling` — the caller holds a REVIEWER seat in the
   * organization that owns the document (issue #428,
   * specs/reviewer-seat-design.md D3): commenting, suggesting, approving and
   * answering a sign-off request are open to them; anything that needs `edit`
   * (a save, a rollback, accepting or rejecting a suggestion) is not, whatever
   * their grant says. The envelope's `capability` is what they are served at
   * (at most `suggest`) and `required` is `edit`. Nothing the caller can ask
   * for lifts it — only an admin moving them to an author seat does.
   */
  | "reviewer_seat_ceiling"
  /**
   * `organization_required` — the caller is a signed-in identity homed in a
   * PERSONAL tenant (no organization claim), and the surface it reached is
   * organization-grade: sharing, the Reviewers strip, guest links, groups,
   * the agent registry, the admin console (ADR-020 §3 — a personal tenant
   * does not confer organization-grade capabilities). Nothing the caller can
   * ask for lifts it; only an organization does, so the envelope carries
   * neither `capability` nor `required` — just a `detail` sentence saying an
   * organization is needed. Distinct from `unauthorized`, which this used to
   * answer (issue #300): the identity is present and legitimate — it is the
   * ORGANIZATION that is absent, and a 401 sent the caller to re-authenticate
   * against a sign-in that was never the problem.
   */
  | "organization_required"
  | "agent_enumeration_ceiling"
  | "decide_not_granted"
  | "assistant_decide_not_enabled"
  /** The local workspace's "Agents may save directly" switch is off.
   * Propose a suggestion or ask the person to enable it; do not retry. */
  | "assistant_save_not_enabled"
  /**
   * `agent_session_not_permitted` — a LOCAL assistant session reached an
   * operation reserved for the device owner (or attempted to act for another
   * harness). The bearer is valid and the workspace may be known, so this is
   * a permanent authorization refusal rather than a reason to re-authenticate.
   */
  | "agent_session_not_permitted"
  /**
   * `connector_decide_not_enabled` — the caller is an MCP connector acting on a
   * person's behalf (the hosted OAuth door), and that person has not switched
   * on "Assistants connected to my account may accept and reject suggestions as
   * me" (issue #310). Distinct from its two siblings on purpose: there is no
   * owner's grant to ask for (`decide_not_granted`) and no rung to climb
   * (`capability_too_low`) — only the person's own account setting lifts it, so
   * a model that conflated them would send someone to ask for the wrong thing.
   * Carries no `capability`/`required`; the envelope's hint names the setting.
   */
  | "connector_decide_not_enabled"
  | "not_addressee"
  /**
   * `not_author` — the caller holds a grant on this document below `edit` and
   * tried to rewrite the PAYLOAD of a marker someone else created (issue
   * #1067): a comment's text, a suggestion's proposed prose. The thread keeps
   * its creator's byline, so only the creator or an `edit` holder may change
   * what it says. The envelope carries `capability` (held) and
   * `required: "edit"`; a reply stays open at the rung the caller holds.
   */
  | "not_author"
  /**
   * `memory_decide_human_only` — an agent tried to accept or reject a
   * PROPOSED memory entry (issue #707, spec agent-memory D3). Deciding a
   * proposal is a person's act on every host and under every switch, the
   * same line as accepting a suggestion without the switch: nothing the
   * agent can ask for lifts it, so the envelope carries no
   * `capability`/`required`. A reason, not a new code — the code stays
   * `forbidden`.
   */
  | "memory_decide_human_only"
  /**
   * `workspace_edit_required` — the caller holds `edit` on this document
   * through a share on it alone, and tried to DELETE or RESTORE it (issue
   * #1648, specs/document-delete-design.md D2, §4.5). Deleting is the inverse
   * of creating, so it takes what creating a file takes: `edit` on the whole
   * workspace (its owner, an organization admin, or a workspace-wide share
   * at Edit). The envelope carries no `capability`/`required`: the held rung
   * on this document is already `edit`; only a workspace-wide share lifts it.
   */
  | "workspace_edit_required"
  /**
   * `admin_required` — the caller can delete and restore in this workspace
   * (Edit on the whole of it) and tried to PURGE a deleted document (issue
   * #1708, specs/self-serve-purge-design.md D2, section 4.6). A purge erases
   * part of the account's record for good, so it takes what share management
   * and the audit log take: the owner of a personal account, or an admin of
   * the organization that holds the workspace. No document or workspace share
   * confers it. The envelope carries no `capability`/`required` (no rung lifts
   * it), and a `detail` sentence saying an admin is needed. Answered only to
   * a caller who already reads the workspace's deleted files, so it reveals
   * nothing they do not hold.
   */
  | "admin_required";

/** Exhaustiveness guard: a `switch` default that reaches this is a compile error. */
export function assertNever(value: never): never {
  throw new Error(`Unhandled case: ${String(value)}`);
}
