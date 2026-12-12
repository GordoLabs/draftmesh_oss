import { SYNC_ERRORS, assertNever, type SyncErrorCode } from "./errors.js";

export type SyncAction =
  | "reauth"               // 401: route to re-auth; local work continues + queues
  | "forbidden"            // 403: state missing capability; NO retry
  | "not_found"            // 404: generic not-found; NO retry
  | "gone"                 // 410: the guest link the caller holds is expired or revoked — permanently over for this token; NO retry
  | "repull_reapply"       // 412: get-latest + re-apply
  | "too_large"            // 413: name the real size limit; doc stays saved locally
  | "fix_resolution"       // 422 resolution_invalid: resolution is permanently rejected — fix the choices and resubmit; NO retry
  | "recover_base"         // 400 base_required: a write over an existing document sent no base version — read the latest version and send its id as the base; permanent for this request, NO retry
  | "fix_request"          // 400 bad_request: the request itself is malformed/rejected — fix it and resubmit; NOT "saved locally", NO retry
  | "use_secure_transport" // 400 insecure_transport: the origin requires TLS and this request didn't arrive over it — fix the connection (or the proxy's X-Forwarded-Proto), not the request body; NO retry
  | "backoff_retry"        // 429: back off Retry-After, retry; edits keep queuing
  | "feature_unavailable"  // 501: feature not yet available; surface honest message, no retry
  | "marker_orphaned"      // 409 suggestion_orphaned: the marker's anchor is gone; the action no longer applies — surface and let the user dismiss it, NO retry
  | "choose_empty_folder"  // 409 folder_not_empty: the chosen target folder already has files in it — pick an empty (or new) folder and retry; NO automatic retry
  | "view_existing"        // 409 already_exists: the singleton this request would create is already there — show the caller the one that exists (its id is in `detail` when known); NO retry
  | "contact_owner"        // 403/422 memory_policy_off / skill_not_approved: the WORKSPACE OWNER turned this off or has not approved it — ask them; NO retry, and no re-auth. Distinct from contact_admin: the owner, not an administrator, holds the switch
  | "contact_admin"        // 403 agent_access_disabled / connector_access_blocked: an ADMINISTRATOR turned this access off — nothing in the request, the credential or the client can clear it; NO retry, and no re-auth (the credential is fine)
  | "billing_recovery"     // 403 agent_allowance_exhausted: show subscription (or top-up) recovery, never retry automatically
  | "accept_terms"         // 403 legal_acceptance_required (#1711): the person has not agreed to the Terms and Privacy Policy in force — show them and record the agreement; NO retry, and no re-auth
  | "ask_human"            // 403 human_required: a person must make this decision. Hand it to them (reply in the thread). NO retry, no re-auth
  | "verify_before_retry"  // local MCP mutation lost its response: inspect state before deciding whether to repeat it
  | "retry_transient";     // 5xx only: the server failed on its own side and the request is worth retrying. NEVER used for 4xx contract violations.

// ---------------------------------------------------------------------------
// The honesty invariant (FG-002, and the 2026-08-16 round after it)
//
// A message under an action may only assert what the ERROR CODE proves. A code
// proves what the server refused; it never proves what survived on the client,
// and it never names which feature the caller was using.
//
// Two claims are therefore banned from every string in `messages.ts`:
//
//   1. "your work is saved locally" — persistence is a fact about the caller,
//      not about the refusal. `server_error` is emitted by every route in the
//      daemon and the cloud host: a failed org invitation, a failed workspace
//      registration, a failed disk write out of space, even a failed READ. It
//      was `retry_saved_locally` — this action's own former NAME — that made
//      the claim look sanctioned at 160-odd envelope sites, which is how a
//      failed invitation came to promise its sender that her work was on disk.
//   2. "Sync is temporarily unavailable" — sync is one caller among many. The
//      same 500 answers an admin mutation and a guest read.
//
// The reassurance itself is not lost, it just moves to the only layer that can
// prove it: the surface still holding the buffer says so in its own words
// ("Your edits are kept", "Catching up — your comment is kept").
//
// ---------------------------------------------------------------------------
// The layer invariant (the sibling half of the same cluster)
//
// A message may not assume WHICH CALLER hit the code. `bad_request` is the
// catch-all 400 of this system: it answers a malformed document save, an
// unparseable URL, a bad query param, a guest READ, and the first handshake
// packet of an MCP client. Its copy was written for one of those — "Your
// changes weren't saved — the request was rejected. Reload this document and
// try again." — so an agent's opening handshake was told its changes weren't
// saved and to reload a document it had never opened, and a guest read
// answered the same. Two of its three clauses were about a document edit that,
// for most callers, never existed.
//
// So the division of labour, for every message here:
//
//   the envelope says WHAT THE SERVER REFUSED and HOW TO RECOVER;
//   the surface says WHAT HAPPENED TO THE CALLER'S WORK.
//
// A surface always knows what it was doing — the save banner knows a save was
// in flight, the MCP write layer knows a write was — and can state the outcome
// truthfully. This table cannot, so it does not try. `recover_base` follows the
// same rule even though `base_required` really is write-only: uniform is worth
// more here than one saved sentence, because the next code to be reused
// somewhere new is the one nobody re-reads.
//
// The corollary is that a gate needs its OWN code when its cause is its own —
// hence `insecure_transport`, so a TLS rejection can say TLS instead of
// borrowing whatever `bad_request` happens to say this month.
// ---------------------------------------------------------------------------

export interface ErrorPolicy {
  action: SyncAction;
  logTag: string;       // === SYNC_ERRORS[code].tag
  retryable: boolean;   // true for backoff_retry + retry_transient only
  terminal: boolean;    // true for actions the runner returns to the caller for routing (everything except the two retryable)
}

export function classifyError(code: SyncErrorCode): ErrorPolicy {
  let action: SyncAction;
  switch (code) {
    case "unauthorized":
      action = "reauth";
      break;
    case "forbidden":
      action = "forbidden";
      break;
    case "not_found":
      action = "not_found";
      break;
    case "gone":
      // A guest link that has expired or been revoked. Distinct from 404 on
      // purpose: the guest surface renders a different, honest denial screen
      // for "this link is over" than for "no such thing". Permanent — nothing
      // the client can do but ask for a new link, so NEVER retryable.
      action = "gone";
      break;
    case "precondition_failed":
      action = "repull_reapply";
      break;
    case "payload_too_large":
      action = "too_large";
      break;
    case "rate_limited":
      action = "backoff_retry";
      break;
    case "resolution_invalid":
      action = "fix_resolution";
      break;
    case "unprocessable":
      // 422 on a semantic content rejection (AGENT-003 name validation).
      // Same client move as bad_request: fix the value and resubmit. Never
      // retryable, never "saved locally".
      action = "fix_request";
      break;
    case "unsupported_format":
    case "invalid_json":
    case "invalid_reference":
    // path_refused (#1074): rename or move the file, then resubmit.
    case "path_refused":
      // Same client move as unprocessable: fix the request/content and
      // resubmit. Never retryable.
      action = "fix_request";
      break;
    case "already_exists":
      // MT-005: the caller already has an active organization request. Nothing
      // to merge, nothing to re-pull, nothing to fix in the body — retrying
      // the identical POST would fail identically forever. The only useful
      // move is to look at the request that already exists.
      action = "view_existing";
      break;
    case "checkout_completed":
      action = "view_existing";
      break;
    // Issue #429 D4: the agent-action pool is spent. The move is the same —
    // wait for the month to roll over (actions are not sold, #886); retrying
    // the identical request fails identically until then.
    case "agent_allowance_exhausted":
      action = "billing_recovery";
      break;
    case "feature_unavailable":
      action = "feature_unavailable";
      break;
    case "agent_access_disabled":
    case "connector_access_blocked":
    case "member_suspended":
      // ONE action for two codes, on the same principle `unsupported_format`
      // and `invalid_json` share `fix_request`: an action is the CLIENT'S MOVE,
      // not the cause, and the move is identical for both — there is nothing
      // to fix, nothing to retry and nobody to re-authenticate as. The cause
      // is what the `code` carries (and the door adds a per-lever `detail`).
      //
      // Emphatically NOT `reauth`: the credential is valid, so a conforming
      // MCP client told to re-authenticate would loop through a full OAuth
      // flow and come back with a token that is refused identically. And NOT
      // `forbidden`, whose "You don't have access to do that" reads as a
      // missing grant on one document and sends the caller looking for a share
      // that was never the problem.
      action = "contact_admin";
      break;
    case "legal_acceptance_required":
      // Issue #1711: its own action. Not `reauth` (the session is fine), not
      // `forbidden` (no grant is missing) and not `contact_admin` (nobody
      // else can clear it): the person agrees to the published texts, and
      // the same request then succeeds.
      action = "accept_terms";
      break;
    case "skill_install_gate_required":
      // Issue #707: an org-level rule (the admin requires an install gate),
      // so the same move as `agent_access_disabled` — ask an administrator.
      action = "contact_admin";
      break;
    case "memory_policy_off":
    case "skill_not_approved":
      // Issue #707: the switch belongs to the WORKSPACE OWNER — they turned
      // agent memory off, or have not approved a skill version yet. Neither
      // retry nor re-auth nor an admin can clear it, and `forbidden` would
      // send the caller hunting for a missing share.
      action = "contact_owner";
      break;
    case "memory_workspace_required":
    case "memory_secret_detected":
    case "memory_entry_too_large":
    case "guest_link_not_allowed_for_kind":
      // Issue #707: the request has to change — another workspace, the
      // secret taken out, the entry trimmed, a different share — before it
      // can succeed; resending it unchanged never will.
      action = "fix_request";
      break;
    case "kind_invalid":
    case "link_cycle":
    case "skill_invalid":
      // Issue #257, and the same principle `unsupported_format` /
      // `invalid_json` share `fix_request` by: an action is the CLIENT'S
      // MOVE, not the cause, and the move is identical for all three — the
      // request (or, for `skill_invalid`, the workspace's content) has to
      // change before it can succeed, and resending it unchanged never
      // will. The cause is what the `code` carries; `skill_invalid` adds the
      // problem list in the envelope's `problems`.
      //
      // `link_cycle` deliberately does NOT take any of the other 409
      // actions: `choose_empty_folder` would ask for another folder, `view_existing`
      // would send the caller to look at something that exists, and
      // `marker_orphaned` would dismiss a marker. A cycle needs a different
      // parent chosen, which is a request fix.
      action = "fix_request";
      break;
    case "link_not_owner":
    // Issue #1580: the same move. The code, and its own sentence
    // (EXPORT_OWNER_ONLY_MESSAGE), names the rule.
    case "export_owner_only":
    // Issue #1709: the same move again. DELETION_OWNER_ONLY_MESSAGE names the rule.
    case "deletion_owner_only":
      // The plain `forbidden` action: the caller lacks the capability and
      // there is nothing to retry or fix in the body. Its own CODE, though,
      // so a client can say which rule bit ("both workspaces must be yours")
      // instead of the generic denial.
      action = "forbidden";
      break;
    case "deletion_blocked":
      // Issue #1709: something else has to change first (an organization's
      // owner or admins, a request on hold), or the deletion has started.
      // Nothing in the request can be fixed and a retry answers the same, so
      // the move is to look at what stands in the way: `detail.reason` names
      // it and its sentence is DELETION_BLOCKED_MESSAGES[reason].
    case "signal_contained":
      // Issue #1609: the signal moved to `contained`; nothing to retry or fix
      // in the request, so the move is to look at what the signal now says.
    case "link_request_stale":
      // Issue #264: the request was closed as it was refused, so there is
      // nothing to retry and nothing to fix — the only useful move is to look
      // at what the row now says (the request is gone; the edge may or may
      // not exist by another path).
      action = "view_existing";
      break;
    case "suggestion_orphaned":
      action = "marker_orphaned";
      break;
    case "anchor_not_found":
    case "upload_expired":
      // Issue #478: the passage an `embed-image` was to follow no longer
      // resolves exactly. Surface it, never retry: resending the same anchor
      // resolves the same way. NOT `marker_orphaned` — that action (and its
      // copy) dismisses a suggestion, and nothing here is a marker. The move
      // is the `link_cycle` one: the request has to change (another passage,
      // or none) before it can succeed.
      action = "fix_request";
      break;
    case "folder_not_empty":
      // ACCT-003: attaching a cloud workspace requires an empty (or brand-new)
      // target folder — a non-empty folder is refused outright so we never
      // mix pulled content into existing files (merge-on-attach is a separate
      // decision). Permanent for this request: the user picks another folder
      // and retries; nothing was written, so never "saved locally".
      action = "choose_empty_folder";
      break;
    case "human_required":
      // Phase 4: a person must make this decision. Not `forbidden` (no grant
      // is missing and none would help), not `contact_owner` (the owner may
      // not be the one who can act): the move is to hand the decision to the
      // people the envelope's `humanRequired` names. Never retryable.
      action = "ask_human";
      break;
    case "uncertain_result":
      // The request crossed the local MCP transport before the connection
      // failed, so it may already have committed. Replaying it could duplicate
      // a comment or other mutation; inspect current state first.
      action = "verify_before_retry";
      break;
    case "session_revocation_incomplete":
    case "server_error":
      // The server failed on its own side. That is ALL a 500 proves: not that
      // sync was involved, and not that anything was persisted anywhere. Every
      // route answers this code, so the copy behind it stays surface-neutral
      // (see the honesty invariant above).
      action = "retry_transient";
      break;
    case "base_required":
      // A permanent contract violation for THIS request: a write over an
      // existing document that sent NO base version (every emitter tests for
      // the empty base; a stale one is `precondition_failed`). The client
      // must read the latest version and send it as the base — blind retry
      // would loop forever. Nothing was persisted, so we never claim "saved
      // locally".
      action = "recover_base";
      break;
    case "bad_request":
      // A malformed/rejected request. Permanent until the request is fixed —
      // never retryable, and NOT "saved locally" (the prior classification
      // lied on both counts; see FG-002).
      action = "fix_request";
      break;
    case "insecure_transport":
      // Refused at the transport gate, before the route, the body or the
      // credential was looked at. Nothing about the REQUEST is wrong, so
      // `fix_request` would send the caller to edit a body that is fine;
      // the fix is the connection (or the proxy that must set
      // X-Forwarded-Proto). Permanent for this connection — NO retry.
      action = "use_secure_transport";
      break;
    default:
      return assertNever(code);
  }

  const logTag = SYNC_ERRORS[code].tag;
  const retryable = action === "backoff_retry" || action === "retry_transient";
  const terminal = !retryable;

  return { action, logTag, retryable, terminal };
}
