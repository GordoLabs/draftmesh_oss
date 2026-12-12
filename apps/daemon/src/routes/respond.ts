/**
 * The response helpers every route shares (#1407 Phase 3, plan
 * plans/2026-11-12-registry-generated-routes.md). Lifted verbatim out of
 * `http.ts` so a route module under `routes/` answers with exactly the bytes
 * the listener's own routes do. Nothing here holds per-request state; the
 * per-request `respond` / `respondDocResult` live in the listener closure and
 * reach a route through its `RouteCtx`.
 */
import {
  EXPORT_OWNER_ONLY_MESSAGE,
  humanRequiredFactsOf,
  MEMBER_SUSPENDED_MESSAGE,
  isMovedBy,
  isStaleReason,
  staleRefusalMessage,
} from "@draftmesh/contracts";
import type * as http from "node:http";
import { errorSpec, classifyError, syncMessage } from "@draftmesh/contracts";
import type { SyncErrorCode } from "@draftmesh/contracts";
import { increment } from "@draftmesh/platform/obs/metrics";
import type { AuthorizeOutcome } from "../auth/authorize.js";
import type { DocError } from "../types.js";

/**
 * The cause of a `server_error` a store returned rather than threw (#1490),
 * keyed by the response body `docErrorBody` built for it. `respond` reads it
 * when it answers that body with a 500 nothing has logged yet. Off the wire by
 * construction: the body object never holds it.
 */
export const returnedServerErrorCauses = new WeakMap<object, string | null>();

/** A 500 answered without a throw. Carries no stack: none exists. */
export class ReturnedServerError extends Error {
  constructor(cause: string | null | undefined) {
    super(cause != null ? `answered 500 without throwing: ${cause}` : "answered 500 without throwing; no cause recorded");
    this.name = "ReturnedServerError";
    this.stack = undefined;
  }
}

export function errorEnvelope(
  code: SyncErrorCode,
  limitMb?: number,
  detail?: import("@draftmesh/contracts").ErrorEnvelope["detail"]
): { status: number; body: object } {
  const spec = errorSpec(code);
  const policy = classifyError(code);
  const { action, retryable } = policy;
  const message = code === "member_suspended" ? MEMBER_SUSPENDED_MESSAGE :
    code === "export_owner_only" ? EXPORT_OWNER_ONLY_MESSAGE :
    action === "too_large"
      ? syncMessage("too_large", { limitMb: limitMb ?? 0 })
      : syncMessage(action);
  const body: Record<string, unknown> = { code, action, message, retryable };
  if (detail !== undefined) body["detail"] = detail;
  return { status: spec.status, body };
}

/**
 * The wire body for a `DocError`: the standard envelope, plus the three
 * advisory fields a REVEALING gate may have set (issues #280 / #290 / #300).
 *
 * One helper rather than a per-responder copy, because the copies drifted:
 * `finishOutcome` forwarded them and every other responder rebuilt the body
 * by hand and dropped them, so the SAME refusal reached the browser with its
 * reason on one route and without it on the next. `capability` / `required`
 * are set only by gates that answered a caller who demonstrably reached the
 * document, and `reason` only by a gate that can name its rule without
 * leaking — never on a `not_found` — so forwarding them everywhere widens
 * nothing.
 */
export function docErrorBody(error: DocError): { status: number; body: Record<string, unknown> } {
  const env = errorEnvelope(error.code, error.limitMb, error.detail);
  const body: Record<string, unknown> = { ...env.body };
  // #1490: a 500 a store RETURNED (nothing thrown) reaches `respond` with no
  // error record. Its cause is kept beside the body, never in it.
  if (env.status === 500) returnedServerErrorCauses.set(body, error.cause ?? null);
  if (error.capability !== undefined) body["capability"] = error.capability;
  if (error.required !== undefined) body["required"] = error.required;
  if (error.reason !== undefined) body["reason"] = error.reason;
  if (error.limit !== undefined) body["limit"] = error.limit;
  // Issue #1582: a stale write says why, which version the workspace is on
  // now and — when the caller's own History would show it — who moved the
  // document. Named fields only: `stalePath` (internal, like `cause`) never
  // reaches the body. The sentence is the one MCP's envelope sets.
  if (error.code === "precondition_failed" && isStaleReason(error.staleReason)) {
    body["staleReason"] = error.staleReason;
    if (typeof error.currentVersionId === "string" && error.currentVersionId !== "") {
      body["currentVersionId"] = error.currentVersionId;
    }
    // Issue #1648: a `document_deleted` names its deleter the same way, only
    // when the resolver vouched for it (the caller may read that History).
    const movedBy =
      (error.staleReason === "document_moved" || error.staleReason === "document_deleted") && isMovedBy(error.movedBy)
        ? error.movedBy
        : undefined;
    // Rebuilt field by field: nothing beyond the published shape (no
    // principal id) can ride along on an object a decorator handed down.
    if (movedBy !== undefined) {
      body["movedBy"] = {
        name: movedBy.name,
        kind: movedBy.kind,
        ...(movedBy.you === true ? { you: true } : {}),
        ...(movedBy.guest === true ? { guest: true } : {}),
        versionId: movedBy.versionId,
        at: movedBy.at,
      };
    }
    body["message"] = staleRefusalMessage({ staleReason: error.staleReason, movedBy });
  } else if (error.code === "precondition_failed" && typeof error.currentVersionId === "string" && error.currentVersionId !== "") {
    body["currentVersionId"] = error.currentVersionId;
  }
  // Phase 4: a `human_required` refusal names who may act. Rebuilt field by
  // field (`humanRequiredFactsOf`), like `movedBy` above: no raw object a
  // decorator handed down reaches the wire, and a malformed one is dropped.
  if (error.code === "human_required") {
    const facts = humanRequiredFactsOf(error.humanRequired);
    if (facts !== undefined) body["humanRequired"] = facts;
  }
  return { status: env.status, body };
}

export function withJsonBody(
  req: http.IncomingMessage,
  respond: (status: number, body: unknown) => void,
  maxBytes: number,
  cb: (parsed: unknown) => void,
  allowEmpty = false
): void {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  req.on("data", (chunk: Buffer) => {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      const limitMb = Math.round(maxBytes / (1024 * 1024));
      respond(413, errorEnvelope("payload_too_large", limitMb).body);
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on("error", () => {
    increment("daemon.server_error");
    respond(500, errorEnvelope("server_error").body);
  });

  req.on("end", () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    if (allowEmpty && rawBody.length === 0) {
      cb(undefined);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    cb(parsed);
  });
}

export type InnerResult<V> =
  | { kind: "ok"; value: V }
  | { kind: "doc_error"; error: DocError };

export type HandleOutcome<V> = AuthorizeOutcome<InnerResult<V>>;

export function finishOutcome<V>(
  outcome: HandleOutcome<V>,
  respond: (status: number, body: unknown) => void,
  onOk: (value: V) => void
): void {
  if (outcome.status === "unauthorized") {
    const env = errorEnvelope("unauthorized");
    respond(env.status, env.body);
  } else if (outcome.status === "member_suspended") {
    const env = errorEnvelope("member_suspended");
    respond(env.status, env.body);
  } else if (outcome.status === "not_found") {
    const env = errorEnvelope("not_found");
    respond(env.status, env.body);
  } else if (outcome.status === "forbidden") {
    const env = errorEnvelope("forbidden");
    respond(env.status, env.body);
  } else {
    const inner = outcome.result;
    if (inner.kind === "doc_error") {
      // Issue #280 / #290 / #300: a gate that answered a REVEALING
      // `forbidden` may have said what applied (held, needed, which rule).
      // Forwarded verbatim, so a browser gets the same envelope an MCP
      // session does (`ErrorEnvelope` in contracts already types the three,
      // additively). See docErrorBody.
      const env = docErrorBody(inner.error);
      respond(env.status, env.body);
    } else {
      onOk(inner.value);
    }
  }
}

/** Decode a single URI path segment; returns null on malformed percent-encoding. */
export function tryDecodeSegment(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}
