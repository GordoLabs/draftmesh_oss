// ---------------------------------------------------------------------------
// DocError → MCP tool error (AGENT-001 "Failure classification" NFR).
//
// The payload is the SAME `{code, action, message, retryable}` envelope the
// `/v1` routes send, so an agent classifies a failure with exactly the
// vocabulary a human client would. Recomposed from contracts here because a
// package cannot depend on apps/daemon's `errorEnvelope` — the composition is
// kept byte-identical to it (including the too_large limitMb interpolation and
// the optional `detail` passthrough).
// ---------------------------------------------------------------------------

import {
  classifyError,
  humanRequiredFactsOf,
  isMovedBy,
  isStaleReason,
  quoteUntrustedName,
  staleRefusalMessage,
  syncMessage,
} from "@draftmesh/contracts";
import type {
  BillingRefusalDetail,
  Capability,
  DeletionBlockedDetail,
  ErrorLimit,
  ForbiddenReason,
  HumanRequiredFacts,
  MovedBy,
  PartialWriteDetail,
  StaleReason,
  SyncAction,
  SyncErrorCode,
} from "@draftmesh/contracts";
import type { DocError } from "@draftmesh/engine/docs/doc-store";
// The leaf module, not marker-ops or marker-preservation: this file is on
// every CLI verb's light path (#1352).
import { ANCHOR_QUOTE_NOT_FOUND_DETAIL, MARKER_PRESERVATION_CONFLICT } from "@draftmesh/engine/docs/marker-refusal-details";

export interface McpErrorEnvelope {
  code: SyncErrorCode;
  action: SyncAction;
  message: string;
  retryable: boolean;
  // `DeletionBlockedDetail` (issue #1709): no MCP tool answers it; the arm is
  // here because the CLI prints a hosted `/v1` envelope through this shape.
  detail?: string | BillingRefusalDetail | PartialWriteDetail | DeletionBlockedDetail;
  limit?: ErrorLimit;
  /**
   * Issue #280: the structured half of a `forbidden` — what the caller holds,
   * what the call needed, and which rule refused — carried verbatim from the
   * gate that decided (`ErrorEnvelope` in contracts has the same three). An
   * agent routes on these; the message only says the same thing in words.
   */
  capability?: Capability;
  required?: Capability;
  reason?: ForbiddenReason;
  /**
   * Issue #1582: a stale write's facts, exactly as `docErrorBody` sends them
   * on `/v1` — why it was stale, the workspace head when refused, and who
   * moved the document when the caller's own History would show it.
   */
  staleReason?: StaleReason;
  currentVersionId?: string;
  movedBy?: MovedBy;
  /**
   * Phase 4: on a `human_required` only — who may make the decision, rebuilt
   * field by field (`humanRequiredFactsOf`) so a malformed value is dropped.
   */
  humanRequired?: HumanRequiredFacts;
}

/** The stale-write facts a refusal may carry (#1582), validated. */
export type StaleFacts = Pick<DocError, "staleReason" | "currentVersionId" | "movedBy">;

/**
 * Issue #1582: the stale-write facts on a refusal — a `DocError`, or a REST
 * body that crossed the network — validated field by field, so a malformed
 * or unknown value is dropped rather than carried. `movedBy` is rebuilt to
 * the published shape (nothing else rides along) and kept only on a
 * `document_moved` or a `document_deleted` (#1648), the only refusals a mover
 * is ever named on.
 */
export function staleFactsOf(source: unknown): StaleFacts {
  if (source === null || typeof source !== "object" || Array.isArray(source)) return {};
  const rec = source as Record<string, unknown>;
  const facts: StaleFacts = {};
  const reason = rec["staleReason"];
  if (isStaleReason(reason)) facts.staleReason = reason;
  const current = rec["currentVersionId"];
  if (typeof current === "string" && current !== "") facts.currentVersionId = current;
  const movedBy = rec["movedBy"];
  // Issue #1648: a `document_deleted` names its deleter the same way, only
  // when the host vouched for it.
  if ((facts.staleReason === "document_moved" || facts.staleReason === "document_deleted") && isMovedBy(movedBy)) {
    facts.movedBy = {
      name: movedBy.name,
      kind: movedBy.kind,
      ...(movedBy.you === true ? { you: true as const } : {}),
      ...(movedBy.guest === true ? { guest: true as const } : {}),
      versionId: movedBy.versionId,
      at: movedBy.at,
    };
  }
  return facts;
}

function appendSentence(message: string, suffix: string): string {
  if (suffix === "") return message;
  return `${message}${/[.!?]$/.test(message) ? "" : "."}${suffix}`;
}

export function toErrorEnvelope(error: DocError): McpErrorEnvelope {
  const { action, retryable } = classifyError(error.code);
  const message =
    action === "too_large"
      ? syncMessage("too_large", { limitMb: error.limitMb ?? 0 })
      : syncMessage(action);
  const envelope: McpErrorEnvelope = { code: error.code, action, message, retryable };
  if (error.detail !== undefined) envelope.detail = error.detail;
  if (error.capability !== undefined) envelope.capability = error.capability;
  if (error.required !== undefined) envelope.required = error.required;
  if (error.reason !== undefined) envelope.reason = error.reason;
  if (error.limit !== undefined) envelope.limit = error.limit;
  if (error.code === "precondition_failed") {
    // Issue #1582: the same fields as `docErrorBody`, in the same order, and
    // the same shared sentence — but with the mover's name JSON-quoted and
    // capped: it is someone else's text entering an agent's context, and
    // unquoted it would read as DraftMesh's own words. A refusal without a
    // reason (a door-level 412) carries only the head it knows.
    const facts = staleFactsOf(error);
    if (facts.staleReason !== undefined) {
      envelope.staleReason = facts.staleReason;
      if (facts.currentVersionId !== undefined) envelope.currentVersionId = facts.currentVersionId;
      if (facts.movedBy !== undefined) envelope.movedBy = facts.movedBy;
      envelope.message = staleRefusalMessage({
        staleReason: facts.staleReason,
        movedBy: facts.movedBy,
        formatName: quoteUntrustedName,
      });
    } else if (facts.currentVersionId !== undefined) {
      envelope.currentVersionId = facts.currentVersionId;
    }
  }
  if (error.code === "human_required") {
    // Phase 4: the facts ride along validated; `detail` stays as given (the
    // gate that refused already wrote the sentence naming who can act).
    const facts = humanRequiredFactsOf(error.humanRequired);
    if (facts !== undefined) envelope.humanRequired = facts;
  }
  if (error.code === "forbidden") envelope.message = appendSentence(envelope.message, forbiddenHint(envelope));
  if (error.code === "agent_allowance_exhausted") envelope.message += agentAllowanceHint(error.detail);
  return envelope;
}

/**
 * Issue #429 (agent-activity meter D4, D7): the agent's own refusal names the
 * cap and the admin door. The shared `billing_recovery` sentence stays first —
 * it is the classification every client shares — and this appends what an
 * agent needs: the pool is spent, when it lifts on its own, and that a retry
 * fails identically until then. (#886: agent actions are not sold, so the
 * hint no longer points at a purchase; an admin who needs more asks support.)
 *
 * `detail` is read DEFENSIVELY as `unknown`: the host sends
 * `{ used, allowance, credits, periodResetsAt }`, but an envelope from a host
 * that sent less must still produce a true sentence — the date clause is simply
 * omitted, never invented.
 */
function agentAllowanceHint(detail: unknown): string {
  const rec = detail !== null && typeof detail === "object" && !Array.isArray(detail) ? (detail as Record<string, unknown>) : {};
  const count = (v: unknown): number | null =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
  const used = count(rec["used"]);
  const allowance = count(rec["allowance"]);
  const rawReset = rec["periodResetsAt"];
  const resetMs = typeof rawReset === "string" ? Date.parse(rawReset) : Number.NaN;
  const resets = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null;
  const usage = used !== null && allowance !== null ? ` (${used} of ${allowance} actions this month)` : "";
  const wait = resets === null ? "wait for the allowance to reset at the start of next month (UTC)" : `wait for the allowance to reset at ${resets}`;
  return (
    ` This organization's monthly agent allowance is used up${usage}. Agent actions are not sold;` +
    ` ${wait}, or an organization admin can ask the person who runs this DraftMesh server if agents regularly need more.` +
    " Reading tools still work; retrying this change fails the same way until then."
  );
}

/**
 * Issue #280: the sentence behind a `forbidden`'s structured fields, in TOOL
 * vocabulary. The shared "You don't have access to do that" stays as the
 * first sentence — `{code, action, retryable}` and that string are the
 * classification every client shares — and the fields say what applied; this
 * appends the one move the agent can make, which the gate that refused cannot
 * name because it does not know the tool names (the same division of labour
 * `toWriteErrorEnvelope` applies to a staleness rejection). Appended, never
 * substituted; empty when the gate said nothing beyond the code. Exported
 * for the CLI (#657), which prints a refusal's `detail` only when no hint
 * already says it.
 */
export function forbiddenHint(envelope: McpErrorEnvelope): string {
  if (envelope.reason === "agent_enumeration_ceiling") {
    const held =
      envelope.capability === undefined
        ? "a grant across this workspace"
        : `\`${envelope.capability}\` across this workspace`;
    return (
      ` This credential holds ${held}, which reaches any document in it by path but never a` +
      " listing of them — no agent grant lists a workspace, at any capability. Name a" +
      " document instead: read_doc or describe_doc with its path, or read_asset with docPath."
    );
  }
  if (envelope.reason === "decide_not_granted") {
    const held =
      envelope.capability === undefined
        ? "a grant on this document"
        : `\`${envelope.capability}\` on this document`;
    return (
      ` This credential holds ${held}, but the document's owner has not granted it decide, so` +
      " accepting or rejecting a suggestion here stays a human act. Reply on the suggestion with" +
      " reply_to_marker instead, or ask the owner for decide on this document."
    );
  }
  if (envelope.reason === "assistant_decide_not_enabled") {
    // #309 D3: the LOCAL door's refusal. There is no grant to ask for and no
    // capability to climb — the only thing that lifts this is a person
    // flipping a switch — so the hint names the switch, where it lives, and
    // the one move that works meanwhile.
    return (
      " This DraftMesh runs on the person's own machine, and **Agents may accept and" +
      " reject suggestions** is switched off for this workspace, so deciding here stays a" +
      " human act. Reply on the suggestion with reply_to_marker instead, or ask the person" +
      " to switch it on from a document's Agents panel."
    );
  }
  if (envelope.reason === "assistant_save_not_enabled") {
    return (
      " **Agents may save directly** is switched off for this local workspace. " +
      "Use suggest_edit to propose the change, or ask the person to enable the switch " +
      "in a document's Agents panel. This is not an error to retry."
    );
  }
  if (envelope.reason === "connector_decide_not_enabled") {
    // #310 D4: the CONNECTOR door's refusal. There is no grant to ask an owner
    // for — none exists on this door — and no rung to climb, since the
    // connector already acts at the person's own ceiling. The only thing that
    // lifts this is the person's own account setting, so the hint names it,
    // says whose it is, and gives the one move that works meanwhile.
    return (
      " This connection acts with the person's own permissions, and they have not switched" +
      " on **Agents connected to my account may accept and reject suggestions as me** in" +
      " Settings, so deciding here stays a human act. Only they can turn it on — there is no" +
      " grant to ask anyone for. Reply on the suggestion with reply_to_marker instead, or ask" +
      " them to switch it on in Settings."
    );
  }
  if (envelope.reason === "not_addressee") {
    const held =
      envelope.capability === undefined
        ? "a grant on this document"
        : `\`${envelope.capability}\` on this document`;
    return (
      ` This credential holds ${held}, and this marker is addressed to someone else: only the` +
      " person it is addressed to or mentions, whoever created it, or an `edit` holder can answer or close" +
      " it. Reply on it with reply_to_marker instead, and leave the close to its addressee."
    );
  }
  if (envelope.reason === "workspace_edit_required") {
    // #1648 (spec §4.5): agents never delete or restore (D3), so an agent
    // never meets this; a person's own API token through a document share
    // does. Named so it is not retried.
    return (
      " Deleting or restoring a document needs Edit on the whole workspace; this credential" +
      " can edit this document only. No retry lifts this."
    );
  }
  if (envelope.reason === "not_author") {
    // #1067: a marker's words belong to whoever wrote them. Below `edit`, a
    // rewrite of someone else's comment or suggestion would keep their byline.
    return (
      " This marker was written by someone else, and its words stay theirs: only its author" +
      " or an `edit` holder can change them. Reply on it with reply_to_marker instead."
    );
  }
  if (
    envelope.reason === "capability_too_low" &&
    envelope.capability !== undefined &&
    envelope.required !== undefined
  ) {
    return (
      ` This credential holds \`${envelope.capability}\` on this document; this call needs` +
      ` \`${envelope.required}\`.`
    );
  }
  if (envelope.reason === "auditor_read_only") {
    const needs =
      envelope.required === undefined ? "" : ` (this call needs \`${envelope.required}\`)`;
    return (
      " The signed-in account holds the organization's auditor role: it can read every" +
      ` document and the administration console, but cannot change anything${needs}.` +
      " Reading tools still work; no retry or re-plan lifts this — only an organization" +
      " admin changing the account's role does."
    );
  }
  if (envelope.reason === "reviewer_seat_ceiling") {
    // Issue #428 (reviewer-seat spec D3/D7): nothing the caller asks for lifts
    // the ceiling — only an admin moving the account to an author seat does.
    return (
      " This account holds a Reviewer seat: it can comment, suggest, approve and sign off," +
      " but not edit — ask an admin to upgrade the seat. Use suggest_edit to propose the" +
      " change instead; no retry lifts this."
    );
  }
  return "";
}

/**
 * The write-tool variant (AGENT-002): same envelope, but a staleness rejection
 * additionally carries the mechanical recovery protocol in the message. The
 * stock human copy ("someone saved a newer version…") tells a person what
 * happened; an agent needs to be told what to DO, in tool vocabulary, or it
 * will guess — the never-discard posture, machine-readable. `{code, action,
 * retryable}` stay exactly the shared classification.
 */
export function toWriteErrorEnvelope(error: DocError, context: WriteErrorContext = {}): McpErrorEnvelope {
  const envelope = toErrorEnvelope(error);
  if (
    error.code === "precondition_failed" &&
    typeof error.detail === "string" &&
    error.detail.startsWith("anchor_not_unique")
  ) {
    // #587 D2: the door tried to place a stale marker write on the current
    // version and could not, because its quote is not unique at the base or
    // now. A re-read alone would not help; a longer quote would.
    envelope.message = appendSentence(envelope.message,
      " The quote is no longer unique, so DraftMesh could not place your write on the current" +
      " version: lengthen anchor.quote to a passage that occurs once, or call read_doc again and" +
      " retry with its versionId. Nothing you sent was saved.");
  } else if (error.code === "precondition_failed" && envelope.staleReason === "base_unknown") {
    // #1582: the base names no version here, so it cannot say what changed
    // since the caller's read — the recovery is a fresh read AND a re-apply,
    // never the old content resent on the new base. The base is the caller's
    // own text: quoted, and capped.
    const sent = context.baseVersionId === undefined || context.baseVersionId === ""
      ? "The baseVersionId you sent"
      : `baseVersionId ${quoteUntrusted(context.baseVersionId)}`;
    envelope.message = appendSentence(envelope.message,
      ` ${sent} was never returned by a read of this workspace. Call read_doc for the current content and` +
      " versionId, re-apply your change to THAT content, and save it with that versionId as baseVersionId." +
      " Do not resend content built on an earlier read: someone may have changed the document since, and" +
      " it would overwrite their change. Nothing you sent was saved.");
  } else if (error.code === "precondition_failed" && envelope.staleReason === "document_deleted") {
    // #1648 (spec D6): the document was deleted, not edited — a re-read finds
    // nothing, and saving it again without a base would re-create what a
    // person took down. The one recovery is a person's restore.
    envelope.message = appendSentence(envelope.message,
      " Do not save it again without a base: that would re-create a document a person deleted." +
      " A person who can edit the whole workspace can restore it; then call read_doc and re-apply your change." +
      " Nothing you sent was saved, and nothing was lost.");
  } else if (
    error.code === "precondition_failed" &&
    (envelope.currentVersionId !== undefined || envelope.movedBy !== undefined)
  ) {
    // #1582: say where the document is now and who moved it, then the
    // recovery — and that resending the old content on the new base would
    // overwrite the other writer. The mover's name is untrusted text entering
    // an agent's context: JSON-quoted.
    envelope.message = appendSentence(envelope.message,
      `${staleWhereClause(envelope)} Call read_doc for the current content, re-apply your change to that` +
      " content, and retry with its versionId as baseVersionId. Do not resend your old content with the" +
      " new versionId: that would overwrite their change. Nothing you sent was saved, and nothing was lost.");
  } else if (error.code === "precondition_failed") {
    envelope.message = appendSentence(envelope.message,
      " Recover by calling read_doc again for the current content and versionId, re-applying your" +
      " change to that fresh content, and retrying with the new versionId as baseVersionId." +
      " Nothing you sent was saved, and nothing was lost.");
  } else if (error.code === "base_required") {
    // #1244: no base was sent; nothing moved. Name the missing argument.
    envelope.message = appendSentence(envelope.message,
      " Call read_doc for the current content and versionId, apply your change to that content, and" +
      " send the versionId as baseVersionId. Nothing you sent was saved.");
  } else if (
    error.code === "unprocessable" &&
    typeof error.detail === "string" &&
    error.detail.startsWith(`${MARKER_PRESERVATION_CONFLICT}:`)
  ) {
    // #1244: the document did not change, so a re-read would send the same
    // content back. The cause (which marker) is in `detail`; say it here too.
    envelope.message = appendSentence(envelope.message,
      ` ${error.detail.slice(MARKER_PRESERVATION_CONFLICT.length + 1).trim()}` +
      " The document did not change; nothing you sent was saved.");
  } else if (error.code === "anchor_not_found" && error.detail === ANCHOR_QUOTE_NOT_FOUND_DETAIL) {
    // #1245: a mistyped quote is refused rather than parked above the title.
    // Keyed on the detail: save_doc's `edits` answer the same code with a
    // structured detail of their own.
    envelope.message = appendSentence(envelope.message,
      " anchor.quote does not occur in the document's text. Copy the passage exactly from read_doc's" +
      " content (outside any marker) and retry; nothing was written.");
  }
  return envelope;
}

/** What the write door knows that the refusal does not (#1582): the base the caller sent. */
export interface WriteErrorContext {
  baseVersionId?: string;
}

/** Untrusted text as a JSON string literal, capped so a huge value cannot flood the message. */
const quoteUntrusted = quoteUntrustedName;

/** #1582: "The document is now at versionId …; the change was made by …" from the facts present. */
function staleWhereClause(envelope: McpErrorEnvelope): string {
  const mover = envelope.movedBy;
  const by = mover === undefined
    ? null
    : `made by ${quoteUntrusted(mover.name)} (${mover.kind}) in version ${mover.versionId}`;
  if (envelope.currentVersionId !== undefined) {
    const now = ` The document is now at versionId ${envelope.currentVersionId}`;
    return by === null ? `${now}.` : `${now}; the change was ${by}.`;
  }
  return by === null ? "" : ` The change was ${by}.`;
}

/**
 * Issue #449: `decide_suggestion` refused for CAPABILITY names both halves of
 * what deciding needs, up front.
 *
 * The choke point rates `marker_decide` at `edit` and answers a short rung as
 * `capability_too_low` with `required: "edit"` — true, but only half of it:
 * on every door a second authority must ALSO be present (the document owner's
 * `decide` flag on the grant, the person's account opt-in, or the local
 * workspace switch — `decideAuthority` names which). An agent told only
 * "needs edit" asks for an edit grant, is refused again as
 * `decide_not_granted`, and only then learns what it should have asked for in
 * the first place. So this door, which knows its own authority, adds the
 * second requirement to the envelope's `detail` and its message. The
 * structured `reason`/`capability`/`required` stay exactly what the gate said;
 * every other error passes through untouched.
 */
export function withDecideRequirements(
  error: DocError,
  decideAuthority: "document-owner" | "workspace-switch" | "user-opt-in"
): DocError {
  if (error.code !== "forbidden" || error.reason !== "capability_too_low") return error;
  if (error.detail !== undefined) return error;
  return { ...error, detail: DECIDE_REQUIREMENTS_DETAIL[decideAuthority] };
}

const DECIDE_REQUIREMENTS_DETAIL: Record<
  "document-owner" | "workspace-switch" | "user-opt-in",
  string
> = {
  "document-owner":
    "Accepting or rejecting a suggestion needs two things: `edit` on this document AND the document owner's decide permission (allow_decide) on that grant. Ask the owner for both at once.",
  "user-opt-in":
    "Accepting or rejecting a suggestion needs two things: `edit` on this document AND the person's own setting \"Agents connected to my account may accept and reject suggestions as me\".",
  "workspace-switch":
    "Accepting or rejecting a suggestion needs two things: `edit` on this document AND the workspace switch \"Agents may accept and reject suggestions\".",
};

/**
 * The message half of {@link withDecideRequirements}: appended after the
 * gate's own "this call needs `edit`" sentence so the envelope's `message`
 * names both requirements too.
 */
export function decideRequirementsHint(error: DocError): string {
  if (error.code !== "forbidden" || error.reason !== "capability_too_low") return "";
  if (typeof error.detail !== "string") return "";
  return ` ${error.detail} Meanwhile reply on the suggestion with reply_to_marker; do not retry.`;
}
