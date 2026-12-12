import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ulid } from "ulid";
import { increment } from "@draftmesh/platform/obs/metrics";
import type { CaptureResult, CommitAuditOptions, CommitAuditSink } from "@draftmesh/engine/version/commit-audit";

/**
 * The canonical audit action names this server's local trail writes. The
 * names are the hosted trail's own, so one filter answers the same question
 * over either; this union lists only the ones a local sink can emit.
 */
type LocalAuditAction = "doc.commit" | "doc.rollback" | "asset.write" | "doc.deleted" | "doc.restored";

export interface LocalAuditContext {
  /** Stable device identity (from resolveDeviceId / the /v1/info identity). */
  deviceId: string;
  /** Workspace id used to build target_ref. */
  workspaceRef: string;
  /** Directory the JSONL audit log lives under (e.g. ~/.draftmesh/audit). */
  auditDir: string;
  /** Optional override for request-id generation; defaults to ulid(). */
  requestIdFactory?: () => string;
  /** Optional override for the timestamp; defaults to () => new Date().toISOString(). */
  now?: () => string;
}

export interface LocalAuditRecord {
  timestamp: string;
  action: LocalAuditAction;
  target_ref: string;
  tenant_id: null;
  principal_id: string;
  principal_type: "user";
  request_id: string;
  result: "success";
  /**
   * The commit author this version was attributed to (AGENT-002.1). The row's
   * `principal_id` is the OPERATOR (this device); `acting_author` is the ACTOR
   * — for an MCP-door write, the agent (its email carries the
   * `@draftmesh.agent` domain, so agent activity is filterable). The hosted
   * tier inverts the roles with real principal rows (agent as `principal_id`,
   * user as queryable `on_behalf_of` — AGENT-004); both tiers record both
   * identities. Absent on rows written before this field existed.
   */
  acting_author?: { name: string; email: string };
}

/** Creates a CommitAuditSink that appends JSONL records and never throws on write failure. */
export function createLocalCommitAuditSink(ctx: LocalAuditContext): CommitAuditSink {
  if (ctx.deviceId.trim() === "") {
    throw new Error("createLocalCommitAuditSink: deviceId must be a non-empty string");
  }

  function buildTargetRef(result: CaptureResult): string {
    return result.changedPaths.length === 1
      ? `${ctx.workspaceRef}/${result.changedPaths[0]}@${result.versionId}`
      : `${ctx.workspaceRef}@${result.versionId}`;
  }

  async function writeRecord(
    action: LocalAuditAction,
    result: CaptureResult
  ): Promise<void> {
    const record: LocalAuditRecord = {
      timestamp: (ctx.now ?? (() => new Date().toISOString()))(),
      action,
      target_ref: buildTargetRef(result),
      tenant_id: null,
      principal_id: `local:${ctx.deviceId}`,
      principal_type: "user",
      request_id: (ctx.requestIdFactory ?? ulid)(),
      result: "success",
      ...(result.commitAuthor !== undefined ? { acting_author: result.commitAuthor } : {}),
    };

    try {
      await mkdir(ctx.auditDir, { recursive: true, mode: 0o700 });
      await appendFile(
        join(ctx.auditDir, `${ctx.workspaceRef}.jsonl`),
        JSON.stringify(record) + "\n",
        { mode: 0o600 }
      );
    } catch {
      increment("audit.local.write_failed");
    }
  }

  return {
    async record(result: CaptureResult, opts?: CommitAuditOptions): Promise<void> {
      // Issue #473 (spec D9): an image written through a door is `asset.write`;
      // every other capture — including a dropped-in image — stays doc.commit.
      await writeRecord(opts?.action ?? "doc.commit", result);
    },

    async recordRollback(result: CaptureResult): Promise<void> {
      await writeRecord("doc.rollback", result);
    },
  };
}

// ---------------------------------------------------------------------------
// Session / auth audit (DENG-002).
//
// Sign-in/sign-out are security-relevant events that must land in the durable
// append-only trail, not just a console line (so a brute-force run is visible
// after the fact). Postgres `appendAuditEvent` is unreachable in local mode, so
// this mirrors `createLocalCommitAuditSink`: best-effort JSONL appended to the
// same per-workspace `<ws>.jsonl`, never throwing on write failure.
// ---------------------------------------------------------------------------

type SessionAuditAction =
  | "auth.login.success"
  | "auth.login.failure"
  | "auth.session.revoked"
  | "doc.conflict_resolved";

/**
 * Issue #309 D4: the two canonical actions a SUGGESTION DECISION writes —
 * the same names the hosted trail uses (#275), so one filter answers "did an
 * assistant close this suggestion" on either tier.
 *
 * Its own union rather than a widening of `SessionAuditAction` because the row
 * shape differs: a decision row carries `acting_author` and `decided_by`, and
 * `record(action, ws)` — which knows neither — must stay unable to emit one.
 */
type SuggestionDecisionAction = "suggestion.accepted" | "suggestion.rejected";

/** Every action this local session sink can append. */
export type LocalSessionAuditAction = SessionAuditAction | SuggestionDecisionAction;

export interface SessionAuditSink {
  /**
   * Append one auth/session event for workspace `ws`. Best-effort: never throws;
   * a write failure only bumps the `audit.local.write_failed` metric. `reason`
   * is the engine's sign-in failure reason (recorded for `auth.login.failure`).
   */
  record(action: SessionAuditAction, ws: string, reason?: string): Promise<void>;
  /**
   * Append a `doc.conflict_resolved` audit event. Best-effort: never throws;
   * a write failure only bumps the `audit.local.write_failed` metric.
   * `conflictId` is the opaque top-level conflict id; `versionId` is the new
   * merged version produced by the resolution.
   */
  recordConflictResolved(conflictId: string, versionId: string): Promise<void>;
  /**
   * Issue #309 D4: append one `suggestion.accepted` / `suggestion.rejected`
   * row for a decision an ASSISTANT made through the local agent door.
   *
   * The commit already says an agent did it (author `<agent-id>@draftmesh.agent`,
   * committer the operator), but a commit answers "who wrote this version",
   * not "did an assistant close my suggestion" — that question needs a row
   * naming the marker, which is this. `decided_by: "assistant"` is stamped by
   * the sink so the answer never depends on parsing an email domain.
   *
   * A person deciding from the app writes no such row (the web's PATCH route
   * never reaches this sink) — deliberately: the row exists to mark the
   * non-human decisions out of the whole set.
   *
   * Best-effort like its siblings: never throws, a write failure only bumps
   * `audit.local.write_failed`. The decide has already landed by then — losing
   * the trail row must never undo it.
   */
  recordSuggestionDecision(input: SuggestionDecisionInput): Promise<void>;
}

/** The one call's worth of facts a `suggestion.*` row is built from (#309 D4). */
export interface SuggestionDecisionInput {
  /** Workspace id — picks the `<ws>.jsonl` file and heads the target_ref. */
  ws: string;
  /** Document path, workspace-relative, as the tool was called with. */
  path: string;
  /** The version the decide PRODUCED (the accept's own commit). */
  versionId: string;
  /** The suggestion marker that was accepted or rejected. */
  markerId: string;
  decision: "accepted" | "rejected";
  /**
   * The agent that decided — `agentWritePrincipal`'s name and email, the same
   * pair the commit's author carries. `email` follows `DocPrincipal.email` and
   * may be null; it is recorded as it came rather than filled in, because a
   * fabricated `@draftmesh.agent` address would be indistinguishable from a
   * real one in the trail.
   */
  actor: { name: string; email: string | null };
}

export interface SessionAuditContext {
  /** Stable device identity (from resolveDeviceId / the /v1/info identity). */
  deviceId: string;
  /** Directory the JSONL audit log lives under (e.g. ~/.draftmesh/audit). */
  auditDir: string;
  /** Optional override for request-id generation; defaults to ulid(). */
  requestIdFactory?: () => string;
  /** Optional override for the timestamp; defaults to () => new Date().toISOString(). */
  now?: () => string;
}

export interface SessionAuditRecord {
  timestamp: string;
  action: SessionAuditAction;
  target_ref: string;
  tenant_id: null;
  principal_id: string;
  principal_type: "user";
  request_id: string;
  result: "success" | "failure";
  /** Present only for auth.login.failure — the engine's failure reason. */
  reason?: string;
}

/**
 * Issue #309 D4: one suggestion decision, as it lands in `<ws>.jsonl`.
 *
 * `principal_id` is the OPERATOR (this device), as on every local row — the
 * machine whose door the assistant came through. `acting_author` is the ACTOR,
 * the same inversion `LocalAuditRecord` documents for commits.
 */
export interface SuggestionDecisionRecord {
  timestamp: string;
  action: SuggestionDecisionAction;
  /** `<ws>/<path>@<versionId>//marker=<markerId>` — the version AND the marker. */
  target_ref: string;
  tenant_id: null;
  principal_id: string;
  principal_type: "user";
  request_id: string;
  result: "success";
  acting_author: { name: string; email: string | null };
  /**
   * Stamped, never inferred: the row is filterable as a non-human decision
   * without parsing `acting_author.email` for the `@draftmesh.agent` domain.
   * Only the agent door reaches this sink, so the value is constant today —
   * the field exists so it can stop being constant without a migration.
   */
  decided_by: "assistant";
}

/** Creates a SessionAuditSink that appends JSONL records and never throws on write failure. */
export function createLocalSessionAuditSink(ctx: SessionAuditContext): SessionAuditSink {
  if (ctx.deviceId.trim() === "") {
    throw new Error("createLocalSessionAuditSink: deviceId must be a non-empty string");
  }

  return {
    async record(action: SessionAuditAction, ws: string, reason?: string): Promise<void> {
      const record: SessionAuditRecord = {
        timestamp: (ctx.now ?? (() => new Date().toISOString()))(),
        action,
        target_ref: ws,
        tenant_id: null,
        principal_id: `local:${ctx.deviceId}`,
        principal_type: "user",
        request_id: (ctx.requestIdFactory ?? ulid)(),
        result: action === "auth.login.failure" ? "failure" : "success",
        ...(reason !== undefined ? { reason } : {}),
      };

      try {
        await mkdir(ctx.auditDir, { recursive: true, mode: 0o700 });
        await appendFile(
          join(ctx.auditDir, `${ws}.jsonl`),
          JSON.stringify(record) + "\n",
          { mode: 0o600 }
        );
      } catch {
        increment("audit.local.write_failed");
      }
    },

    async recordConflictResolved(conflictId: string, versionId: string): Promise<void> {
      // doc.conflict_resolved is a content-mutating write recorded in the same
      // durable append-only JSONL trail as commit/rollback. The conflict id is
      // the opaque top-level key; versionId identifies the resulting version.
      // File is keyed by conflictId (no ws mapping until DENG-003 follow-up).
      const record: SessionAuditRecord = {
        timestamp: (ctx.now ?? (() => new Date().toISOString()))(),
        action: "doc.conflict_resolved",
        target_ref: `${conflictId}@${versionId}`,
        tenant_id: null,
        principal_id: `local:${ctx.deviceId}`,
        principal_type: "user",
        request_id: (ctx.requestIdFactory ?? ulid)(),
        result: "success",
      };

      try {
        await mkdir(ctx.auditDir, { recursive: true, mode: 0o700 });
        await appendFile(
          join(ctx.auditDir, `conflict-resolved.jsonl`),
          JSON.stringify(record) + "\n",
          { mode: 0o600 }
        );
      } catch {
        increment("audit.local.write_failed");
      }
    },

    async recordSuggestionDecision(input: SuggestionDecisionInput): Promise<void> {
      const record: SuggestionDecisionRecord = {
        timestamp: (ctx.now ?? (() => new Date().toISOString()))(),
        action: input.decision === "accepted" ? "suggestion.accepted" : "suggestion.rejected",
        // The marker id rides the ref rather than a field of its own, so the
        // row joins the commit rows on the `<ws>/<path>@<versionId>` prefix
        // they already share and still answers "which suggestion".
        target_ref: `${input.ws}/${input.path}@${input.versionId}//marker=${input.markerId}`,
        tenant_id: null,
        principal_id: `local:${ctx.deviceId}`,
        principal_type: "user",
        request_id: (ctx.requestIdFactory ?? ulid)(),
        result: "success",
        acting_author: input.actor,
        decided_by: "assistant",
      };

      try {
        await mkdir(ctx.auditDir, { recursive: true, mode: 0o700 });
        await appendFile(
          join(ctx.auditDir, `${input.ws}.jsonl`),
          JSON.stringify(record) + "\n",
          { mode: 0o600 }
        );
      } catch {
        increment("audit.local.write_failed");
      }
    },
  };
}
