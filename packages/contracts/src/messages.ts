import { assertNever } from "./errors.js";
import type { SyncAction } from "./error-policy.js";
import { isMovedBy, type MovedBy, type StaleReason } from "./daemon-api.js";

export interface MessageParams {
  limitMb?: number;
}

export const STATIC_MESSAGES: Record<Exclude<SyncAction, "too_large">, string> = {
  reauth: "Please sign in again to continue",
  forbidden: "You don't have access to do that",
  not_found: "Not found",
  gone: "This link is no longer available — ask whoever shared it for a new one",
  repull_reapply: "This document changed since you loaded it",
  fix_resolution: "Resolution is invalid — check your choices and try again",
  // Both of these once opened with "Your changes weren't saved" and closed by
  // telling the caller to reload a document. True for a browser tab mid-edit;
  // false for the callers that actually dominate these codes. `bad_request`
  // especially is the catch-all 400 — an MCP client's first handshake packet
  // got the save-failure sentence verbatim, as did a guest READ. What each code
  // proves is only that the request was refused and what would clear it; who
  // was saving what is the SURFACE's to state (see the layer invariant in
  // error-policy.ts).
  // Issue #1244: every `base_required` emitter answers a write that sent NO
  // base over a document that exists. It once said the document "moved on",
  // which was never what the code proves: nothing moved, a base was missing.
  recover_base:
    "A base version is required to change a document that already exists. Read the latest version, then send its version as the base with your change.",
  fix_request: "That request was rejected — sending it again unchanged won't help.",
  // Names its own cause on purpose. This is the answer a reverse proxy that
  // drops X-Forwarded-Proto produces for every guest link and every hosted MCP
  // handshake, and the whole point of splitting it out of `bad_request` is that
  // the reader should reach for the proxy config, not the request body.
  use_secure_transport: "This endpoint requires a secure (HTTPS) connection.",
  backoff_retry: "DraftMesh is busy right now. Try again shortly.",
  // Covers EVERY feature-gated 501, not just the conflict-resolution one it
  // was originally written for: a daemon built without cloud support answers
  // this for /v1/cloud/session, /v1/cloud/workspaces, /v1/cloud/sign-out and
  // the device-flow routes, and the cloud host answers it for PUT
  // /v1/identity. Naming conflict resolution there was actively misleading —
  // it surfaced verbatim in the UI as the reason a sync toggle wouldn't turn
  // on. Keep it feature-agnostic; the caller knows what it asked for.
  feature_unavailable: "That isn't available in this copy of DraftMesh",
  marker_orphaned: "This suggestion no longer applies — the text it referenced has changed",
  choose_empty_folder: "That folder already has files in it — choose an empty or new folder",
  // Deliberately does NOT name organization requests, even though MT-005 is
  // the only emitter today: this is the message for every "the singleton you
  // asked to create is already there" refusal, and the caller knows what it
  // asked for. Naming the one feature here is the mistake feature_unavailable
  // above already had to be walked back from.
  view_existing: "That already exists — open the one you have instead of creating another",
  // Names the DECIDER, because that is the whole information the caller is
  // missing: nothing is broken, nothing expired, and no amount of re-trying or
  // re-authenticating will change the answer. Deliberately says "this access"
  // rather than naming agents or connectors — the two codes behind this action
  // are org-wide and per-person respectively, and each supplies its own
  // `detail`. Stays honest under both guards: it claims nothing about what
  // survived on the caller's side and blames no outage.
  // Issue #707: the WORKSPACE OWNER holds this switch (agent memory turned
  // off, a skill version not yet approved) — not an admin, and not an outage.
  // Claims nothing about what survived on the caller's side.
  contact_owner:
    "The owner of this workspace has turned this off or has not approved it. Ask them.",
  contact_admin:
    "A DraftMesh administrator has turned this access off — ask them to turn it back on.",
  // Answers EVERY 5xx the daemon and the cloud host emit — a document save, an
  // org invitation, a workspace registration, a guest read. The previous string
  // ("Sync is temporarily unavailable — your work is saved locally and will
  // sync when it's back") made three assertions a 500 cannot support: that sync
  // was the caller, that the work was persisted, and that a retry is already
  // queued. It reached an admin invite form and told its sender all three. Say
  // only what the status proves — the server failed, the request did not land,
  // and it is worth trying again — and leave "your work is safe" to the surface
  // that can actually see the buffer. See the honesty invariant in
  // error-policy.ts.
  billing_recovery:
    "Cloud changes are paused for this account. Open Billing or ask an administrator to restore its plan. Reading, downloading and exporting documents remain available.",
  // Issue #1711. Says what clears the refusal and nothing about the caller's
  // work. "Reload" because the one place a person can agree is the screen the
  // app shows before it connects: a tab that was already open when the texts
  // changed materially is told how to reach it. The organization form shows
  // its own `detail` instead.
  accept_terms: "Agree to the DraftMesh Terms and Privacy Policy to continue. Reload DraftMesh to read them.",
  // Phase 4 (human_required). Says who decides and what to do, nothing about
  // what survived on the caller's side; the envelope's `detail` names the people.
  ask_human: "A person needs to make this decision. Hand it to them.",
  verify_before_retry:
    "The connection closed before DraftMesh confirmed the result. Check the current state before repeating the request.",
  retry_transient:
    "Something went wrong on DraftMesh's end — that didn't go through. Try again in a moment.",
};

/**
 * WHO a refusal is addressed to, when the same code must read differently for
 * different callers (issue #440). The CODE and ACTION stay shared — a 401 is
 * `unauthorized` / `reauth` whoever gets it, so every client classifies it
 * identically — and only the sentence changes, which is exactly the layer
 * invariant in error-policy.ts: the message may not assume a caller it cannot
 * prove. `reauth`'s default copy ("Please sign in again to continue", #1581;
 * once "…to sync") is written for a PERSON whose session ended; an agent door's caller is a
 * bearer credential with no one to sign in, and was being told to sync.
 *
 *   - `"sync_client"` (the default): every human-facing surface, unchanged.
 *   - `"agent_credential"`: a request that reached the hosted agent door
 *     (`/mcp`, the registered-agent posture) with a credential that did not
 *     authenticate.
 */
export type MessageAudience = "sync_client" | "agent_credential";

/**
 * The agent door's 401 sentence. ONE sentence for every cause — unknown,
 * malformed, expired, revoked, disabled — because those are indistinguishable
 * on purpose (a finer answer would be an oracle for a probing bearer); the
 * sentence names them all instead of picking one.
 */
export const AGENT_CREDENTIAL_REJECTED_MESSAGE =
  "This agent credential is invalid, expired, revoked or disabled — ask an admin for a new one.";

/**
 * `syncMessage`, for a named audience. Only `reauth` differs today; every
 * other action answers its shared copy, so an agent door that asks for its
 * audience's wording can never drift from the human one anywhere else.
 */
export function messageFor(
  action: SyncAction,
  audience: MessageAudience = "sync_client",
  params?: MessageParams
): string {
  if (action === "reauth" && audience === "agent_credential") {
    return AGENT_CREDENTIAL_REJECTED_MESSAGE;
  }
  return syncMessage(action, params);
}

export function syncMessage(action: SyncAction, params?: MessageParams): string {
  switch (action) {
    case "reauth":
      return STATIC_MESSAGES.reauth;
    case "forbidden":
      return STATIC_MESSAGES.forbidden;
    case "not_found":
      return STATIC_MESSAGES.not_found;
    case "gone":
      return STATIC_MESSAGES.gone;
    case "repull_reapply":
      return STATIC_MESSAGES.repull_reapply;
    case "too_large": {
      if (params?.limitMb === undefined) {
        throw new Error("syncMessage: limitMb is required for the too_large action");
      }
      return `Document exceeds the size limit (${params.limitMb} MB)`;
    }
    case "fix_resolution":
      return STATIC_MESSAGES.fix_resolution;
    case "recover_base":
      return STATIC_MESSAGES.recover_base;
    case "fix_request":
      return STATIC_MESSAGES.fix_request;
    case "use_secure_transport":
      return STATIC_MESSAGES.use_secure_transport;
    case "backoff_retry":
      return STATIC_MESSAGES.backoff_retry;
    case "feature_unavailable":
      return STATIC_MESSAGES.feature_unavailable;
    case "marker_orphaned":
      return STATIC_MESSAGES.marker_orphaned;
    case "choose_empty_folder":
      return STATIC_MESSAGES.choose_empty_folder;
    case "view_existing":
      return STATIC_MESSAGES.view_existing;
    case "contact_owner":
      return STATIC_MESSAGES.contact_owner;
    case "contact_admin":
      return STATIC_MESSAGES.contact_admin;
    case "billing_recovery":
      return STATIC_MESSAGES.billing_recovery;
    case "accept_terms":
      return STATIC_MESSAGES.accept_terms;
    case "ask_human":
      return STATIC_MESSAGES.ask_human;
    case "verify_before_retry":
      return STATIC_MESSAGES.verify_before_retry;
    case "retry_transient":
      return STATIC_MESSAGES.retry_transient;
    default:
      return assertNever(action);
  }
}

/**
 * Issue #1582: the shared sentence for a stale write (`precondition_failed`),
 * from what the refusing host could tell. REST's `docErrorBody` and MCP's
 * envelope both call it, so the two doors stay byte-identical; desktop web
 * renders it verbatim. Without a `staleReason` — an older host, a door-level
 * refusal that knows no facts — it is the unchanged `repull_reapply` copy.
 *
 * `movedBy` is validated here (`isMovedBy`), so a caller may pass what it
 * received; a malformed one reads as withheld.
 *
 * `formatName` shapes the mover's display name. REST and the web UI leave it
 * out (the name as History prints it). The MCP and CLI doors pass
 * {@link quoteUntrustedName}: the name is someone else's text entering an
 * agent's context, and unquoted it reads as DraftMesh's own words.
 */
export function staleRefusalMessage(input: {
  staleReason?: StaleReason | undefined;
  movedBy?: MovedBy | undefined;
  formatName?: (name: string) => string;
}): string {
  switch (input.staleReason) {
    case "document_moved": {
      const movedBy = input.movedBy;
      if (!isMovedBy(movedBy)) return STATIC_MESSAGES.repull_reapply;
      if (movedBy.you === true) {
        return "You changed this document in another window or session since this one loaded it.";
      }
      return `${moverLabel(movedBy, input.formatName)} changed this document since you loaded it.`;
    }
    case "document_deleted": {
      // Issue #1648 (spec D6, §7): a write against a file someone deleted.
      // Named only when the refusing host vouched for the deleter (the
      // caller may read that file's History).
      const movedBy = input.movedBy;
      if (!isMovedBy(movedBy)) return "This document was deleted, so your change was not saved.";
      if (movedBy.you === true) {
        return "You deleted this document in another window or session, so this change was not saved.";
      }
      return `${moverLabel(movedBy, input.formatName)} deleted this document, so your change was not saved.`;
    }
    case "workspace_moved":
      return "This workspace changed since you loaded it, so the rename was not applied.";
    case "base_unknown":
      return "The base version sent with this change is not a version of this workspace, so it could not be checked.";
    default:
      return STATIC_MESSAGES.repull_reapply;
  }
}

/**
 * How a mover is named in copy (#1582). A token's name already ends
 * "(API token)" (the hosted agent door mints it so), so it is never appended
 * again; an agent and a guest carry the qualifier History shows.
 */
export function moverLabel(movedBy: MovedBy, formatName: (name: string) => string = (name) => name): string {
  const name = formatName(movedBy.name);
  if (movedBy.guest === true) return `${name} (guest, unverified)`;
  if (movedBy.kind === "agent") return `${name} (AI agent)`;
  return name;
}

/** The longest untrusted value {@link quoteUntrustedName} carries, in UTF-16 units. */
export const MAX_QUOTED_NAME_CHARS = 200;

/**
 * Issue #1582: untrusted text (a mover's display name, a caller's base) as a
 * JSON string literal, capped, for the agent-facing doors. The quotes mark
 * where the value starts and ends, and JSON escapes its newlines and `"`, so it
 * cannot pose as the sentence around it; the cap keeps a huge one from
 * flooding it.
 */
export function quoteUntrustedName(value: string): string {
  return JSON.stringify(value.length > MAX_QUOTED_NAME_CHARS ? `${value.slice(0, MAX_QUOTED_NAME_CHARS)}…` : value);
}
