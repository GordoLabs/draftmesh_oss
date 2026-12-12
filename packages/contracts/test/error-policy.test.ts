import { describe, it, expect } from "vitest";
import { classifyError } from "../src/error-policy.js";
import type { SyncAction } from "../src/error-policy.js";
import { SYNC_ERRORS } from "../src/errors.js";
import type { SyncErrorCode } from "../src/errors.js";

type TestRow = [
  code: SyncErrorCode,
  expectedAction: SyncAction,
  expectedLogTag: string,
  expectedRetryable: boolean,
];

const TABLE: TestRow[] = [
  ["session_revocation_incomplete", "retry_transient", SYNC_ERRORS["session_revocation_incomplete"].tag, true],
  ["unauthorized",        "reauth",              SYNC_ERRORS["unauthorized"].tag,        false],
  ["forbidden",           "forbidden",            SYNC_ERRORS["forbidden"].tag,           false],
  // #429: the agent-action pool is spent; same move (buy / wait for the month), never retried.
  ["agent_allowance_exhausted", "billing_recovery", SYNC_ERRORS["agent_allowance_exhausted"].tag, false],
  ["checkout_completed", "view_existing", SYNC_ERRORS["checkout_completed"].tag, false],
  ["not_found",           "not_found",            SYNC_ERRORS["not_found"].tag,           false],
  ["gone",                "gone",                 SYNC_ERRORS["gone"].tag,                false],
  ["precondition_failed", "repull_reapply",       SYNC_ERRORS["precondition_failed"].tag, false],
  ["payload_too_large",   "too_large",            SYNC_ERRORS["payload_too_large"].tag,   false],
  ["rate_limited",        "backoff_retry",        SYNC_ERRORS["rate_limited"].tag,        true],
  ["server_error",        "retry_transient",      SYNC_ERRORS["server_error"].tag,        true],
  ["bad_request",         "fix_request",          SYNC_ERRORS["bad_request"].tag,         false],
  // NOT fix_request: nothing about the request is wrong, so sending the caller
  // to edit its body is the wrong instruction. The connection is what has to
  // change, and it can't change by retrying — hence non-retryable.
  ["insecure_transport",  "use_secure_transport", SYNC_ERRORS["insecure_transport"].tag,  false],
  ["base_required",       "recover_base",         SYNC_ERRORS["base_required"].tag,       false],
  ["resolution_invalid",  "fix_resolution",       SYNC_ERRORS["resolution_invalid"].tag,  false],
  ["unprocessable",       "fix_request",          SYNC_ERRORS["unprocessable"].tag,       false],
  ["feature_unavailable", "feature_unavailable",  SYNC_ERRORS["feature_unavailable"].tag, false],
  ["suggestion_orphaned", "marker_orphaned",      SYNC_ERRORS["suggestion_orphaned"].tag, false],
  // #478: surfaced, never retried, and NOT marker_orphaned — there is no
  // marker to dismiss; the embed has to name another passage (or none).
  ["anchor_not_found",    "fix_request",          SYNC_ERRORS["anchor_not_found"].tag,    false],
  ["upload_expired",      "fix_request",          SYNC_ERRORS["upload_expired"].tag,      false],
  ["folder_not_empty",    "choose_empty_folder",  SYNC_ERRORS["folder_not_empty"].tag,    false],
  ["unsupported_format",  "fix_request",          SYNC_ERRORS["unsupported_format"].tag,  false],
  ["invalid_json",        "fix_request",          SYNC_ERRORS["invalid_json"].tag,        false],
  ["invalid_reference",   "fix_request",          SYNC_ERRORS["invalid_reference"].tag,   false],
  ["path_refused",        "fix_request",          SYNC_ERRORS["path_refused"].tag,        false],
  // Deliberately NOT any of the three actions the other 409s carry: each of
  // those routes the client somewhere actively wrong for "the singleton you
  // asked to create is already there" (open the merge UI / pick another folder
  // / dismiss a marker).
  ["already_exists",      "view_existing",        SYNC_ERRORS["already_exists"].tag,      false],
  // Issue #50. One action for two codes because an action is the client's
  // MOVE and the move is the same for both. Never `reauth` (the credential is
  // valid — a conforming MCP client would loop through an OAuth flow and come
  // back refused), never `forbidden` (that copy reads as a missing share), and
  // never retryable.
  ["agent_access_disabled",    "contact_admin", SYNC_ERRORS["agent_access_disabled"].tag,    false],
  ["member_suspended", "contact_admin", SYNC_ERRORS["member_suspended"].tag, false],
  // Issue #1711: its own action; the session is valid and nothing is retried.
  ["legal_acceptance_required", "accept_terms", SYNC_ERRORS["legal_acceptance_required"].tag, false],
  ["connector_access_blocked", "contact_admin", SYNC_ERRORS["connector_access_blocked"].tag, false],
  // Issue #257. Three codes on `fix_request` for the same reason
  // unsupported_format/invalid_json share it: the action is the CLIENT'S MOVE
  // and the move is identical — change the request (or, for skill_invalid,
  // the workspace's content) and try again; resending unchanged never works.
  // link_cycle deliberately takes NONE of the other 409 actions, each of which
  // routes somewhere actively wrong (merge UI / another folder / dismiss a
  // marker / open the existing one).
  ["kind_invalid",        "fix_request",  SYNC_ERRORS["kind_invalid"].tag,   false],
  ["link_cycle",          "fix_request",  SYNC_ERRORS["link_cycle"].tag,     false],
  ["skill_invalid",       "fix_request",  SYNC_ERRORS["skill_invalid"].tag,  false],
  ["uncertain_result",    "verify_before_retry", SYNC_ERRORS["uncertain_result"].tag, false],
  // Phase 4: a person must make this decision — hand it over, never retry.
  ["human_required",      "ask_human",   SYNC_ERRORS["human_required"].tag, false],
  // The plain forbidden ACTION with its own CODE: nothing to retry or fix, but
  // the client can name the rule ("both workspaces must be yours").
  ["link_not_owner",      "forbidden",    SYNC_ERRORS["link_not_owner"].tag, false],
  // #1580: the same, for a whole-workspace export by a non-owner, non-admin.
  ["export_owner_only",   "forbidden",    SYNC_ERRORS["export_owner_only"].tag, false],
  // #1709: the same, for a deletion request by a member who is neither the holder nor an admin.
  ["deletion_owner_only", "forbidden",    SYNC_ERRORS["deletion_owner_only"].tag, false],
  // #1709: something else must change first, or the deletion has started; look at what stands in the way.
  ["deletion_blocked",    "view_existing", SYNC_ERRORS["deletion_blocked"].tag,   false],
  // #264: the request was closed as it was refused; the only move is to look
  // at what the row now says.
  ["link_request_stale",  "view_existing", SYNC_ERRORS["link_request_stale"].tag, false],
  // #1609: a contained signal refuses review; look at what it now says.
  ["signal_contained",    "view_existing", SYNC_ERRORS["signal_contained"].tag,   false],
  // Issue #707. The WORKSPACE OWNER holds these switches (memory turned off,
  // no skill version approved) — contact_owner, never contact_admin/forbidden.
  ["memory_policy_off",   "contact_owner", SYNC_ERRORS["memory_policy_off"].tag,  false],
  ["skill_not_approved",  "contact_owner", SYNC_ERRORS["skill_not_approved"].tag, false],
  // An ORG rule — the administrator's move, like agent_access_disabled.
  ["skill_install_gate_required", "contact_admin", SYNC_ERRORS["skill_install_gate_required"].tag, false],
  // The request itself must change before it can succeed.
  ["memory_workspace_required",       "fix_request", SYNC_ERRORS["memory_workspace_required"].tag,       false],
  ["memory_secret_detected",          "fix_request", SYNC_ERRORS["memory_secret_detected"].tag,          false],
  ["memory_entry_too_large",          "fix_request", SYNC_ERRORS["memory_entry_too_large"].tag,          false],
  ["guest_link_not_allowed_for_kind", "fix_request", SYNC_ERRORS["guest_link_not_allowed_for_kind"].tag, false],
];

describe("classifyError", () => {
  it.each(TABLE)(
    "code=%s → action=%s retryable=%s",
    (code, expectedAction, expectedLogTag, expectedRetryable) => {
      const policy = classifyError(code);

      expect(policy.action).toBe(expectedAction);
      expect(policy.logTag).toBe(expectedLogTag);
      expect(policy.retryable).toBe(expectedRetryable);
      expect(policy.terminal).toBe(!expectedRetryable);

      // logTag must be byte-identical to the authoritative SYNC_ERRORS entry
      expect(policy.logTag).toBe(SYNC_ERRORS[code].tag);
    },
  );

  it("covers all SyncErrorCode values", () => {
    const allCodes = Object.keys(SYNC_ERRORS) as SyncErrorCode[];
    expect(TABLE).toHaveLength(allCodes.length);
    const codes = TABLE.map(([code]) => code);
    const unique = new Set(codes);
    expect(unique.size).toBe(allCodes.length);
    for (const code of allCodes) {
      expect(unique.has(code), `TABLE is missing code "${code}"`).toBe(true);
    }
  });
});

describe("json data-doc error codes", () => {
  it("unsupported_format, invalid_json and invalid_reference classify as fix_request, not retryable", () => {
    for (const code of ["unsupported_format", "invalid_json", "invalid_reference"] as const) {
      const policy = classifyError(code);
      expect(policy.action).toBe("fix_request");
      expect(policy.retryable).toBe(false);
      expect(policy.terminal).toBe(true);
    }
  });
});
