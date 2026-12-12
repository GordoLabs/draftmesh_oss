/**
 * The workspace export and import routes (#1407 Phase 3, plan PR 7):
 * `GET /v1/workspaces/{ws}/export` — two routes on one path, chosen by
 * `?format=` in the chain's order: the workspace zip (`zip`), then the block
 * that answers the skill package or, for any other format, its 400 — and
 * `POST /v1/workspaces/{ws}/import`. Each handler is the inline `http.ts`
 * block it replaced, verbatim. Statuses, body bytes, headers, `req.resume()`
 * drains, error mapping and the `logServerError` labels are unchanged.
 *
 * The one-import-at-a-time guard, the zip export limiter and the import spool
 * settings are PER-LISTENER state: a handler reads them through
 * `ctx.listener`, the one object the listener built, and the guard is read
 * and written there (never copied into a local), so it keeps guarding across
 * requests exactly as the listener's own `let importActive` did.
 *
 * As for the workspace collaboration routes, the chain decoded `{ws}` and
 * read the bearer BEFORE any of these blocks read the method, so every
 * handler starts with `workspaceScope` and every entry sets
 * `wrongMethodToHandler`: an undeclared method runs the block, whose own
 * answer is the wrong-method answer, exactly as inline.
 */
import { maxDocBytesForPath } from "@draftmesh/contracts";
import type { SkillInstallGate, SkillProblem } from "@draftmesh/contracts";
import type { DocPrincipal } from "@draftmesh/engine/docs/doc-store";
import { judgeImportContent } from "@draftmesh/engine/export/import-content";
import { zipSkillExportAsync } from "@draftmesh/engine/export/skill-export";
import {
  WORKSPACE_ARCHIVE_MAX_ENTRIES,
  openWorkspaceArchive,
  planWorkspaceArchive,
  workspaceExportFileName,
  writeWorkspaceArchive,
} from "@draftmesh/engine/export/workspace-archive";
import { increment, record } from "@draftmesh/platform/obs/metrics";
import { randomUUID } from "node:crypto";
import {
  IMPORT_SPOOL_ROOM_CHECK_BYTES,
  IMPORT_SPOOL_STALE_MARGIN_MS,
  createImportSpool,
  drainRequestBody,
  spoolRequestBody,
  sweepStaleImportSpools,
  type ImportSpool,
} from "../docs/import-spool.js";
// #257 D6: the one skill package builder behind the export zip.
import { buildGatedSkillPackage } from "../docs/skill-package.js";
import { endRequestTimeoutExemption, exemptFromRequestTimeout } from "../host/request-timeout-exemption.js";
import type { DaemonDeps, DocError } from "../types.js";
import {
  ReturnedServerError,
  docErrorBody,
  errorEnvelope,
  finishOutcome,
  returnedServerErrorCauses,
} from "./respond.js";
import type { InnerResult } from "./respond.js";
import type { Params, RouteCtx, RouteEntry } from "./types.js";
import { listVisibleWorkspaces } from "./workspaces.js";
import { emptyWorkspaceTwin, workspaceScope } from "./ws-collab.js";


/**
 * The 422 a failed skill check answers with (#257 D6). `problems` rides
 * BESIDE `detail`, not inside it: `ErrorEnvelope.detail` is typed `string`
 * and `isErrorEnvelope` rejects any other type, so a structured detail would
 * fail the client's own guard and the export panel would fall back to a
 * generic message instead of listing what is wrong. Any other refusal
 * (`payload_too_large`, a store error) travels the ordinary envelope.
 */
function respondSkillRefusal(
  refusal: { error: DocError; problems?: SkillProblem[] },
  respond: (status: number, body: unknown) => void
): void {
  const env = errorEnvelope(refusal.error.code, refusal.error.limitMb, refusal.error.detail);
  if (refusal.problems === undefined) {
    respond(env.status, env.body);
    return;
  }
  respond(env.status, { ...env.body, problems: refusal.problems });
}

/**
 * D15: room the spool volume must have past a declared body (or past one
 * free-space re-check interval, for a chunked body) before an import is
 * admitted, and the floor the spool stops at while writing — the archive is
 * not the only thing on that disk.
 */
const IMPORT_SPOOL_HEADROOM_BYTES = 64 * 1024 * 1024;

/** D15: what a refused import (busy, or no spool room) is told to wait. */
const IMPORT_BUSY_RETRY_AFTER_S = 30;

/** The caller of an import hung up before the store read every entry. */
class ImportAbandoned extends Error {
  constructor() {
    super("the import's caller disconnected");
  }
}

/** A size for a person: "1 GiB", "203.4 MiB", "12 KiB". */
function formatZipSize(bytes: number): string {
  const tenths = (n: number): string => String(Math.round(n * 10) / 10);
  if (bytes >= 1024 * 1024 * 1024) return `${tenths(bytes / (1024 * 1024 * 1024))} GiB`;
  if (bytes >= 1024 * 1024) return `${tenths(bytes / (1024 * 1024))} MiB`;
  return `${Math.ceil(bytes / 1024)} KiB`;
}

// -----------------------------------------------------------------------
// Skill export (#257 D6): GET /v1/workspaces/{ws}/export?format=skill
//
// Answers a zip whose single top-level folder is the frontmatter `name`,
// holding every document with DraftMesh markers stripped where supported.
// Registered `.py`/`.sh` scripts arrive through the DocStore. Nothing is
// added: no provenance keys, no sidecar. Provenance is DraftMesh's
// version history.
//
// Authorization is `action: "read"`, workspace-grained and with no
// docPath — the same call `/map` makes, and for the same reason: the
// package spans every document, and the RESOLVED store is the caller's,
// so a doc-scoped grant fails closed inside it. A read-only grantee may
// therefore export a skill shared with them, which D5 states outright.
//
// The refusal is the interesting shape. A skill that does not pass the D3
// check is `skill_invalid` (422) carrying `problems` BESIDE `detail` —
// `detail` is typed `string` on the wire and `isErrorEnvelope` rejects
// anything else, so a structured detail would fail the client's guard and
// the panel would show a generic message instead of the problem list. It
// travels out of the authorize handler as a VALUE rather than a
// `doc_error` for exactly that reason: `finishOutcome`'s error arm builds
// the envelope itself and has nowhere to put them.
/**
 * Issue #707 D5: this workspace's install gate, and whether packaging must
 * take the approved version — the gate is "approved".
 */
async function skillInstallGateFor(
  deps: DaemonDeps,
  skillWs: string
): Promise<{ gate: SkillInstallGate; required: boolean }> {
  const facts = await deps.workspaceFacts.get(skillWs);
  const gate = facts.skillInstallGate ?? "latest";
  return { gate, required: gate === "approved" };
}

// -----------------------------------------------------------------------
// Workspace zip export / import (Phase 2 wave A, #1407;
// specs/workspace-export-import-design.md). "Export is how you be local"
// (ADR-040 d2): every document and image at its own path, markers IN the
// bytes, plus one manifest, at the current head or any version.
//
//   GET  /v1/workspaces/{ws}/export?format=zip[&versionId=<id>] → application/zip
//   POST /v1/workspaces/{ws}/import  (application/zip body)      → { versionId, imported, skipped }
//
// Authorization is workspace-grained (D9): `read` for export, `write`
// for import, no docPath. The store the resolver hands a document-scoped
// grantee is path-pinned and carries neither seam method, so both routes
// fail closed (404) for them without a second rule here.
//
// Who may export (#1580): exactly the callers whose store carries
// `exportSnapshot` — the account that owns the workspace (a personal
// account's holder) or an admin homed in the organization that holds it,
// through any door (session, personal API token, connector). Everyone else
// the resolver serves the workspace to at view gets a store without it. Of
// those, a caller who demonstrably reaches the WHOLE workspace (a '*' grant,
// directly or through a group, or the auditor role) is told the rule,
// `export_owner_only` (403), through the store's `exportRefusal`; a caller
// holding only document grants keeps the byte-identical 404.
//
// Every admitted export writes one `workspace.exported` audit row (#1579)
// BEFORE its first byte, and is refused 500 when the row cannot be written:
// the rule the audit-log CSV export follows (#1081). A refused export writes
// none; one torn down mid-stream keeps its row.
// -----------------------------------------------------------------------
function zipExportRoute(ctx: RouteCtx, params: Params): void {
  const { req, res, method, parsedUrl, respond, respondRaw, deps, callerCtx, requestId, logServerError, appendRequestRecord, t0 } = ctx;
  const { zipExportLimiter, zipStallMs, zipMaxMs, maxImportBytes } = ctx.listener;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, sessionToken } = scope;
  if (method !== "GET") {
    req.resume();
    respond(405, { error: "method_not_allowed" });
    return;
  }
  req.on("error", () => {
    if (!ctx.isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  req.resume();
  const versionParam = parsedUrl.searchParams.get("versionId");
  const requestedVersion = versionParam === null || versionParam === "" ? null : versionParam;

  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "read" },
    async () => {
      // `workspaceExport` (#1580): the one resolve that asks the resolver
      // whether a caller it cannot let export may be told why.
      const resolved = await deps.docStores.resolve(ws, { ...callerCtx, workspaceExport: true });
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;
      // D9: no whole-tree seam on this store (a path pin, a section scope)
      // is "there is no such thing to export", never a partial zip — unless
      // the resolver named the refusal for a caller who reaches the whole
      // workspace (#1580).
      if (store.exportSnapshot === undefined) {
        increment("docs.export_zip.no_seam");
        return { kind: "doc_error" as const, error: store.exportRefusal ?? { code: "not_found" as const } };
      }
      const rows = await listVisibleWorkspaces(deps, callerCtx);
      // On the hosted directory `path` IS the display name (cloud-doc-access:
      // "path: the display name"); an unnamed row carries its id.
      const name = rows.ok ? (rows.value.find((row) => row.ws === ws)?.path ?? ws) : ws;
      return { kind: "ok" as const, value: { store, name } };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, ({ store, name }) => {
        const exportedAt = new Date().toISOString();
        // Bounded by the zip export limiter (one at a time, a short
        // queue, a deadline up to the first byte) but NEVER served from
        // its cache: the
        // key carries a nonce, because a head export cached for a minute
        // would hand back a zip from before the last save, and "export
        // then import" is exactly the flow that notices. Nothing is PUT
        // in that cache either: the job answers the limiter with no
        // bytes, because the zip goes to the socket as it is written.
        const key = JSON.stringify(["workspace-zip", ws, requestedVersion ?? "head", randomUUID()]);
        const noFile = { bytes: new Uint8Array(0), contentType: "application/zip", extension: "zip" };
        const limitMb = Math.round(maxImportBytes / (1024 * 1024));
        let refusal: DocError | null = null;
        // Issue #1501: a caller that hangs up stops its export. Three
        // abandoned requests once ran their whole trees back to back.
        const clientGone = new AbortController();
        const onClose = (): void => {
          if (!res.writableFinished) clientGone.abort(new Error("the client disconnected"));
        };
        if (res.destroyed) onClose();
        else res.once("close", onClose);

        // Issue #1501: once the first byte is out, the limiter's
        // deadline no longer applies (it would cut off every download
        // slower than it, and every retry the same way). The stream is
        // bounded by PROGRESS instead: torn down when no slice has been
        // taken by the socket and no file read has completed for
        // `zipStallMs` — a client that stopped reading, a store that
        // stopped answering — and at `zipMaxMs` whatever is moving.
        const streamStopped = new AbortController();
        let streamStartedAt = 0;
        let lastProgressAt = 0;
        let watchdog: ReturnType<typeof setTimeout> | undefined;
        const progress = (): void => {
          lastProgressAt = Date.now();
        };
        const watch = (): void => {
          const at = Date.now();
          const left = Math.min(zipStallMs - (at - lastProgressAt), zipMaxMs - (at - streamStartedAt));
          if (left <= 0) {
            streamStopped.abort(new Error("the export stream stalled or passed its cap"));
            return;
          }
          watchdog = setTimeout(watch, left);
          watchdog.unref?.();
        };

        /**
         * Give one chunk to the socket in slices, each resolving once the
         * socket has room for the next. Slices, so a slow client that is
         * still reading shows progress inside one large entry.
         */
        const ZIP_WRITE_SLICE_BYTES = 64 * 1024;
        const writeChunk = async (chunk: Uint8Array): Promise<void> => {
          for (let at = 0; at < chunk.byteLength; at += ZIP_WRITE_SLICE_BYTES) {
            if (streamStopped.signal.aborted || clientGone.signal.aborted) return;
            if (!res.write(chunk.subarray(at, at + ZIP_WRITE_SLICE_BYTES))) {
              await new Promise<void>((resolve) => res.once("drain", resolve));
            }
            progress();
          }
        };

        zipExportLimiter
          .run(key, async (deadline, job) => {
            const admission = AbortSignal.any([deadline, clientGone.signal]);
            let signal = admission;
            // Queued behind another export and already abandoned: read nothing.
            if (signal.aborted) return noFile;
            const snapshot = await store.exportSnapshot!(requestedVersion);
            if (signal.aborted) return noFile;
            if (!snapshot.ok) {
              refusal = snapshot.error;
              return noFile;
            }
            const identity = {
              workspaceId: ws,
              workspaceName: name,
              versionId: snapshot.value.versionId,
              exportedAt,
            };
            // Paths and recorded sizes only: no file has been read yet.
            const plan = planWorkspaceArchive({ files: snapshot.value.files, ...identity });
            // What goes out must be able to come back in (D7), decided
            // BEFORE a blob is read: the import refuses a body or an
            // inflated total over `maxImportBytes` and an archive of more
            // than WORKSPACE_ARCHIVE_MAX_ENTRIES entries. `maxArchiveBytes`
            // bounds both sizes from the version rows' recorded sizes.
            // D17 (#1506): the refusal says how big this workspace is and
            // what one zip holds — "too large" alone left the owner of a
            // 203 MiB workspace with nothing to act on.
            if (plan.files.length + 1 > WORKSPACE_ARCHIVE_MAX_ENTRIES) {
              increment("docs.export_zip.too_large");
              refusal = {
                code: "payload_too_large",
                limitMb,
                detail:
                  `This workspace has ${plan.files.length.toLocaleString("en-US")} files; ` +
                  `one export zip holds at most ${(WORKSPACE_ARCHIVE_MAX_ENTRIES - 1).toLocaleString("en-US")}.`,
              };
              return noFile;
            }
            if (plan.maxArchiveBytes !== null && plan.maxArchiveBytes > maxImportBytes) {
              increment("docs.export_zip.too_large");
              refusal = {
                code: "payload_too_large",
                limitMb,
                detail:
                  `This workspace is about ${formatZipSize(plan.maxArchiveBytes)} as a zip; ` +
                  `one export zip holds at most ${formatZipSize(maxImportBytes)}.`,
              };
              return noFile;
            }
            // The deadline covered the queue wait and the listing; it
            // ends here, unless it has just passed (the caller is being
            // answered 429).
            if (!job.endDeadline()) return noFile;
            // #1579: the export is admitted. Its audit row goes in before the
            // first byte, and an export whose row cannot be written is
            // refused (the #1081 rule for a copy leaving the system). A
            // caller already gone gets neither.
            if (clientGone.signal.aborted) return noFile;
            if (store.recordWorkspaceExport !== undefined) {
              try {
                await store.recordWorkspaceExport({
                  versionId: snapshot.value.versionId,
                  files: plan.files.length,
                  omitted: plan.skipped.length,
                  requestId,
                });
              } catch (err) {
                logServerError("GET /export?format=zip", ws, err);
                increment("docs.export_zip.audit_failed");
                refusal = { code: "server_error", cause: "docs.export_zip.audit_failed" };
                return noFile;
              }
            }
            signal = AbortSignal.any([streamStopped.signal, clientGone.signal]);
            streamStartedAt = Date.now();
            progress();
            watch();
            const readFile = snapshot.value.read;
            // From here the answer is a stream: the counts are known from
            // the listing, the length is not, and a failure can no longer
            // be a status — it is a destroyed response, never a zip that
            // ends cleanly short of its directory.
            ctx.markResponded();
            res.writeHead(200, {
              "Content-Type": "application/zip",
              // The name is reduced to [a-z0-9-] by construction, so no
              // RFC 5987 escape is needed and none is offered.
              "Content-Disposition": `attachment; filename="${workspaceExportFileName(name, snapshot.value.versionId)}"`,
              "Cache-Control": "no-store",
              // A zip body has nowhere to carry these; a client that
              // wants to say "N files, M left out" reads the headers.
              "X-DM-Export-Version": snapshot.value.versionId,
              "X-DM-Export-Files": String(plan.files.length),
              "X-DM-Export-Omitted": String(plan.skipped.length),
              "x-request-id": requestId,
            });
            try {
              await writeWorkspaceArchive({
                ...identity,
                files: plan.files,
                read: async (path) => {
                  const content = await readFile(path);
                  progress();
                  return content;
                },
                write: writeChunk,
                signal,
                // #1517: the manifest marks each file an import would
                // refuse, by the import's own content rules.
                judge: (path, data) => {
                  const verdict = judgeImportContent(path, data, maxDocBytesForPath(path, deps.maxDocumentBytes));
                  if (verdict.ok) return null;
                  increment("docs.export_zip.not_importable");
                  return verdict.reason;
                },
                // The backstop for a store that could not list sizes.
                maxContentBytes: maxImportBytes,
              });
            } catch (err) {
              clearTimeout(watchdog);
              res.destroy();
              if (streamStopped.signal.aborted) {
                increment("docs.export_zip.timeout");
                appendRequestRecord("aborted");
              } else if (clientGone.signal.aborted) {
                increment("docs.export_zip.abandoned");
                appendRequestRecord("aborted");
              } else if (deadline.aborted) {
                increment("docs.export_zip.timeout");
                appendRequestRecord("aborted");
              } else {
                logServerError("GET /export?format=zip", ws, err);
                increment("daemon.server_error");
                increment("api.request.count");
                increment("api.request.status.500");
                appendRequestRecord(500);
              }
              return noFile;
            }
            clearTimeout(watchdog);
            res.end();
            increment("docs.export_zip");
            increment("api.request.count");
            record("api.request.latency", Date.now() - t0);
            increment("api.request.status.200");
            appendRequestRecord(200);
            return noFile;
          })
          .then((outcome) => {
            res.off("close", onClose);
            // Streamed (or torn down mid-stream) by the job itself.
            if (ctx.isResponded()) return;
            if (clientGone.signal.aborted) {
              // Nobody to answer; the `close` fallback filed the request `aborted`.
              increment("docs.export_zip.abandoned");
              return;
            }
            if (outcome.kind !== "ok") {
              increment(outcome.kind === "busy" ? "docs.export_zip.busy" : "docs.export_zip.timeout");
              const env = errorEnvelope("rate_limited");
              respondRaw(
                env.status,
                {
                  "Content-Type": "application/json",
                  "Cache-Control": "no-store",
                  "Retry-After": String(Math.max(1, Math.ceil(outcome.retryAfterMs / 1000))),
                },
                JSON.stringify(env.body)
              );
              return;
            }
            if (refusal !== null) {
              const env = docErrorBody(refusal);
              respond(env.status, env.body);
              return;
            }
            // Unreachable: an `ok` job either streamed, refused or was abandoned.
            respond(500, errorEnvelope("server_error").body);
          })
          .catch((err: unknown) => {
            res.off("close", onClose);
            logServerError("GET /export?format=zip", ws, err);
            increment("daemon.server_error");
            if (!ctx.isResponded()) respond(500, errorEnvelope("server_error").body);
          });
      });
    })
    .catch((err) => {
      logServerError("GET /export?format=zip", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
  return;
}

function importRoute(ctx: RouteCtx, params: Params): void {
  const { req, res, method, respond, deps, callerCtx, requestId, logServerError, callerPrincipal, appendRequestRecord, t0, routeTemplate, wsId } = ctx;
  // The listener's ONE state object: `importActive` is read and written on it, never copied.
  const listener = ctx.listener;
  const { maxImportBytes, importSpoolRoot, importStallMs, importMaxMs, importFreeBytes } = listener;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, sessionToken } = scope;
  /**
   * #1506 R1: answer a request whose body may still be arriving. The
   * answer goes out whole — its length declared, `Connection: close` —
   * and the response is ended only once the rest of the body has been
   * read and discarded, within IMPORT_REFUSAL_DRAIN. Ending it at once
   * would close the socket on unread bytes, which resets the connection:
   * a client still uploading saw ECONNRESET instead of its 403 or 429.
   * Past a bound the socket is destroyed; the answer was out long before.
   * A body already read whole takes the ordinary `respond`.
   */
  const respondDraining = (status: number, body: unknown, extraHeaders?: Record<string, string>): void => {
    if (ctx.isResponded()) return;
    if (req.complete) {
      respond(status, body, extraHeaders);
      return;
    }
    ctx.markResponded();
    // The same #1490 rule as `respond`.
    const cause = typeof body === "object" && body !== null ? returnedServerErrorCauses.get(body) : undefined;
    if (status === 500 && !ctx.isServerErrorLogged() && (cause !== undefined || (!ctx.isRecorded() && !res.destroyed))) {
      logServerError(`${req.method ?? ""} ${routeTemplate}`, wsId, new ReturnedServerError(cause));
    }
    const json = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, {
      ...extraHeaders,
      "x-request-id": requestId,
      "Content-Type": "application/json",
      "Content-Length": String(json.byteLength),
      Connection: "close",
    });
    res.write(json);
    increment("api.request.count");
    record("api.request.latency", Date.now() - t0);
    increment("api.request.status." + status);
    appendRequestRecord(status);
    void drainRequestBody(req, listener.importRefusalDrain).then((how) => {
      // Ended only now, so the socket closes now (`Connection: close`).
      // A cut socket is destroyed once the answer has left this process:
      // a destroy before that would discard it with the unsent writes.
      if (how === "ended") res.end();
      else res.end(() => req.socket?.destroy());
    });
  };
  if (method !== "POST") {
    respondDraining(405, { error: "method_not_allowed" });
    return;
  }
  const contentType = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (!["application/zip", "application/x-zip-compressed", "application/octet-stream"].includes(contentType)) {
    respondDraining(400, errorEnvelope("bad_request", undefined, "send the workspace archive as application/zip").body);
    return;
  }
  let principal: DocPrincipal;
  try {
    principal = callerPrincipal();
  } catch {
    increment("daemon.server_error");
    respondDraining(500, errorEnvelope("server_error").body);
    return;
  }
  const limitMb = Math.round(maxImportBytes / (1024 * 1024));
  // #1506 (D13/D15): nothing below reads the body until the caller is
  // authorized, the store can import, the one import slot is free and the
  // spool volume has room. Every answer given before the body is in goes
  // out through `respondDraining`.
  const declaredHeader = req.headers["content-length"];
  const declared = declaredHeader === undefined ? null : Number(declaredHeader);
  if (declared !== null && Number.isFinite(declared) && declared > maxImportBytes) {
    // Refused on the header alone, before a byte of the body is spooled.
    increment("docs.import.too_large");
    respondDraining(413, errorEnvelope("payload_too_large", limitMb).body);
    return;
  }
  // The client hanging up: before the body ends, the spool stops; after
  // it, no further entry is read (a commit already in flight finishes).
  const clientGone = new AbortController();
  const onClose = (): void => {
    if (!res.writableFinished) clientGone.abort(new Error("the client disconnected"));
  };
  if (res.destroyed) onClose();
  else res.once("close", onClose);
  const corrupt: { path: string; reason: "corrupt" }[] = [];
  type ImportAnswer = { versionId: string; imported: string[]; skipped: { path: string; reason: string; detail?: string }[] };
  type ImportResult =
    | InnerResult<ImportAnswer>
    | { kind: "busy" }
    | { kind: "no_room" }
    /** The route already answered or tore the request down. */
    | { kind: "answered" };

  deps.authorize<ImportResult>(
    // `commit` is the action every document write authorizes with.
    { sessionToken, targetWorkspaceId: ws, action: "commit" },
    async () => {
      // Resolve as a WRITE (`docOp: "save"`, no docPath): the choke point
      // then classifies the resolve as content growth and applies the
      // storage/index quotas and the free-space floor exactly as a
      // document save does. A plain resolve is a read and skips them.
      const resolved = await deps.docStores.resolve(ws, { ...callerCtx, docOp: "save" });
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;
      if (store.importFiles === undefined) {
        increment("docs.import.no_seam");
        return { kind: "doc_error" as const, error: { code: "not_found" as const } };
      }
      // #1506: a store that refuses every import says so here, before the
      // slot is taken or a byte of the body is read (D13).
      if (store.importRefusal !== undefined) {
        increment("docs.import.refused_before_body");
        return { kind: "doc_error" as const, error: store.importRefusal };
      }
      // D15: one import at a time per instance — what bounds the spool
      // volume to one ceiling's worth and the store to one batch.
      if (listener.importActive) return { kind: "busy" as const };
      listener.importActive = true;
      let spool: ImportSpool | null = null;
      // R7: the slot and the spool go together, and are given back BEFORE
      // a refusal made inside this section is answered, so a client that
      // retries the moment its socket closes finds the slot free.
      let released = false;
      const release = async (): Promise<void> => {
        if (released) return;
        released = true;
        endRequestTimeoutExemption(req);
        await spool?.dispose();
        listener.importActive = false;
      };
      try {
        // R4: before the room check, which leftovers would otherwise fail —
        // on EVERY import, not once per listener: a leftover still young at
        // one import is old by a later one, and until it goes it eats the
        // room every later admission sees. The slot is held and this
        // import's spool is not made yet, so the only spools present are
        // other processes' (spared by the age guard) or leftovers. One
        // readdir plus an lstat per spool-named entry.
        await sweepStaleImportSpools(importSpoolRoot, {
          olderThanMs: importMaxMs + IMPORT_SPOOL_STALE_MARGIN_MS,
        }).catch(() => []);
        // R5: with a declared length, room for it; with none (chunked),
        // room for one re-check interval — the spool re-reads free space
        // every IMPORT_SPOOL_ROOM_CHECK_BYTES and stops at the headroom
        // floor, so a small chunked body is not refused on a volume that
        // lacks room for the whole ceiling. Either way the headroom stays free.
        const needed =
          (declared !== null && Number.isFinite(declared) ? declared : IMPORT_SPOOL_ROOM_CHECK_BYTES) +
          IMPORT_SPOOL_HEADROOM_BYTES;
        const free = await importFreeBytes(importSpoolRoot);
        if (free !== null && free < needed) return { kind: "no_room" as const };
        if (clientGone.signal.aborted) {
          increment("docs.import.abandoned");
          return { kind: "answered" as const };
        }
        spool = await createImportSpool(importSpoolRoot);
        // From here the upload is bounded by its own progress, not by the
        // server's whole-request timeout (#1049), which a moving 1 GiB
        // upload outlasts. The caller is authorized; nobody else gets this.
        exemptFromRequestTimeout(req);
        const spooled = await spoolRequestBody(req, spool, {
          maxBytes: maxImportBytes,
          stallMs: importStallMs,
          maxMs: importMaxMs,
          gone: clientGone.signal,
          room: {
            freeBytes: () => importFreeBytes(importSpoolRoot),
            floorBytes: IMPORT_SPOOL_HEADROOM_BYTES,
            everyBytes: IMPORT_SPOOL_ROOM_CHECK_BYTES,
          },
        });
        endRequestTimeoutExemption(req);
        if (!spooled.ok) {
          switch (spooled.why) {
            case "too_large":
              increment("docs.import.too_large");
              await release();
              respondDraining(413, errorEnvelope("payload_too_large", limitMb).body);
              return { kind: "answered" as const };
            case "no_room":
              return { kind: "no_room" as const };
            case "stalled":
              increment("docs.import.timeout");
              await release();
              ctx.markResponded();
              appendRequestRecord("aborted");
              req.destroy();
              return { kind: "answered" as const };
            case "gone":
              increment("docs.import.abandoned");
              return { kind: "answered" as const };
            case "write_failed":
              throw spooled.error;
          }
        }
        // D7/D8: the directory is vetted exactly as before; entries are
        // checked as they inflate, one at a time — per-class cap by path,
        // the running total against the same ceiling as the body.
        const opened = await openWorkspaceArchive(spool.source(), {
          maxEntryBytes: (path) => maxDocBytesForPath(path, deps.maxDocumentBytes),
          maxTotalBytes: maxImportBytes,
        });
        if (!opened.ok) {
          if (opened.error === "too_large") {
            return { kind: "doc_error" as const, error: { code: "payload_too_large" as const, limitMb } };
          }
          return { kind: "doc_error" as const, error: { code: "bad_request" as const, detail: opened.detail } };
        }
        const archive = opened.value;
        const manifest = archive.manifest;
        const message =
          manifest === null
            ? `import: ${archive.files.length} file(s) from an archive`
            : `import: ${archive.files.length} file(s) from workspace ${manifest.workspaceId} at version ${manifest.versionId}`;
        // D14: the store reads ONE entry at a time and keeps only what it
        // staged. A read that cannot be trusted is reported here, as
        // `corrupt`, and the store leaves it out. A caller that has gone
        // stops the reads: a throw, so the store writes no version at all
        // rather than committing what it read before the hang-up.
        const files = archive.files.map((f) => ({
          path: f.path,
          bytes: f.bytes,
          read: async (): Promise<Uint8Array | null> => {
            if (clientGone.signal.aborted) throw new ImportAbandoned();
            const data = await archive.read(f.path);
            if (data === null) corrupt.push({ path: f.path, reason: "corrupt" });
            return data;
          },
        }));
        const result = await store.importFiles!({ files, message }, principal);
        if (!result.ok) {
          if (clientGone.signal.aborted) {
            increment("docs.import.abandoned");
            return { kind: "answered" as const };
          }
          return { kind: "doc_error" as const, error: result.error };
        }
        const skipped = [...archive.skipped, ...corrupt, ...result.value.skipped].sort((a, b) =>
          a.path < b.path ? -1 : a.path > b.path ? 1 : 0
        );
        return {
          kind: "ok" as const,
          value: { versionId: result.value.versionId, imported: result.value.imported, skipped },
        };
      } finally {
        await release();
      }
    }
  )
    .then((outcome) => {
      res.off("close", onClose);
      if (outcome.status === "ok") {
        const inner = outcome.result;
        if (inner.kind === "answered") return;
        if (inner.kind === "busy" || inner.kind === "no_room") {
          increment(inner.kind === "busy" ? "docs.import.busy" : "docs.import.no_room");
          const env = errorEnvelope(
            "rate_limited",
            undefined,
            inner.kind === "busy"
              ? "another workspace import is running on this server; try again shortly"
              : "the server has no room to receive an archive this size right now; try again later"
          );
          respondDraining(env.status, env.body, { "Retry-After": String(IMPORT_BUSY_RETRY_AFTER_S) });
          return;
        }
        finishOutcome({ status: "ok", result: inner }, respondDraining, (value) => {
          increment("docs.import.ok");
          respond(200, value);
        });
        return;
      }
      finishOutcome(outcome, respondDraining, () => {});
    })
    .catch((err) => {
      res.off("close", onClose);
      if (err instanceof ImportAbandoned || clientGone.signal.aborted) {
        increment("docs.import.abandoned");
        return;
      }
      logServerError("POST /import", ws, err);
      increment("daemon.server_error");
      respondDraining(500, errorEnvelope("server_error").body);
    });
  return;
}

// The bare `/export` block: the skill package (`?format=skill`), or the 400
// for any format the two blocks above did not take.
function skillExportRoute(ctx: RouteCtx, params: Params): void {
  const { req, method, parsedUrl, respond, respondRaw, deps, callerCtx, logServerError } = ctx;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, sessionToken } = scope;
  if (method !== "GET") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  const exportFormat = parsedUrl.searchParams.get("format");
  if (exportFormat !== "skill") {
    req.resume();
    respond(
      400,
      errorEnvelope(
        "bad_request",
        undefined,
        'a workspace exports as "zip" (every document, markers kept) or "skill"'
      ).body
    );
    return;
  }
  req.on("error", () => {
    if (!ctx.isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  req.resume();

  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "read" },
    async () => {
      // Issue #1529: the package is HEAD or the strictly verified approved
      // version, never a caller-chosen one, so it is exempt from the
      // history read window: an approved skill installs whatever its age.
      const resolved = await deps.docStores.resolve(ws, { ...callerCtx, approvedVersionsRead: true });
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const { required } = await skillInstallGateFor(deps, ws);
      const { result: built } = await buildGatedSkillPackage({
        store: resolved.value,
        workspaceId: ws,
        required,
      });
      return { kind: "ok" as const, value: built };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (built) => {
        if (!built.ok) {
          respondSkillRefusal(built, respond);
          return;
        }
        // ASYNC deflate (fflate offloads it to a worker). The package
        // ceiling is 64 MiB and this route is mounted on the multi-tenant
        // cloud host too, so a synchronous compress here is seconds of
        // blocked event loop — every other tenant's request stalled, on
        // demand, by anyone who can fill a workspace with images.
        zipSkillExportAsync(built.value.entries)
          .then((zip) => {
            increment("skills.export");
            respondRaw(
              200,
              {
                "Content-Type": "application/zip",
                // The name passed the D3 check, so it is `[a-z0-9-]` — no
                // RFC 5987 escape hatch is needed and none is offered.
                "Content-Disposition": `attachment; filename="${built.value.skillName}.zip"`,
                "Cache-Control": "no-store",
                "Content-Length": String(zip.byteLength),
                // A zip body has nowhere to carry a warning, so the two
                // counts ride as headers. D3's declaration ("N files are
                // on this computer only") and D6's "preserved verbatim"
                // both need them: an export that quietly left files out
                // must not look identical to a complete one.
                "X-DM-Skill-Extra-Files": String(built.value.extraCount),
                "X-DM-Skill-Omitted": String(built.value.skipped.length),
              },
              zip
            );
          })
          .catch((err: unknown) => {
            logServerError("GET /export", ws, err);
            increment("daemon.server_error");
            if (!ctx.isResponded()) respond(500, errorEnvelope("server_error").body);
          });
      });
    })
    .catch((err) => {
      logServerError("GET /export", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
  return;
}

const WS = "/v1/workspaces/{ws}";

const isZipFormat = (q: URLSearchParams): boolean => q.get("format") === "zip";

/**
 * `order` keeps the inline chain's relative order: these blocks sat between
 * the map (1520) and image assets (1530), in this sequence — the zip
 * export, the import, then the bare `/export` block. Between
 * the table's slot and their old place the chain held only the non-workspace
 * 404, the empty-suffix 404 (`/v1/workspaces/{id}` with no further slash),
 * the `{ws}` decode and the bearer read: the first two match none of these
 * paths and the last two are each handler's `workspaceScope`, so dispatching
 * them from the table's one slot changes no request's owner. They match
 * `/export` and `/import` exactly, disjoint from every other table path.
 *
 * `/export` is two routes on one path, chosen by query: `zip`, then
 * everything else (the skill package, or the 400 for an
 * unknown format) — the chain's order. The wrong-method answer differs per
 * route: the zip block drained its 405, the bare block did not,
 * and the import's 405 goes out through its draining responder.
 */
const EXPORT_IMPORT_BASE: readonly RouteEntry[] = [
  { id: "export.zip", method: "GET", path: `${WS}/export`, query: isZipFormat, order: 1522, admittedBy: "session-or-token", tokenClass: "export", wrongMethod: 405, wrongMethodDrains: true, wrongMethodToHandler: true, handler: zipExportRoute },
  { id: "import.zip", method: "POST", path: `${WS}/import`, order: 1523, admittedBy: "session-or-token", tokenClass: "import", wrongMethod: 405, wrongMethodDrains: true, wrongMethodToHandler: true, handler: importRoute },
  { id: "export.skill", method: "GET", path: `${WS}/export`, order: 1524, admittedBy: "session-or-token", tokenClass: "export", wrongMethod: 405, wrongMethodDrains: false, wrongMethodToHandler: true, handler: skillExportRoute },
];

/**
 * The chain decoded `/v1/workspaces//export` to the empty workspace id and
 * ran these blocks against it, as it did the ws-collab paths: each entry gets
 * the same literal twin (`emptyWorkspaceTwin`), ordered after every
 * non-empty-id entry, in the same relative order.
 */
export const EXPORT_IMPORT_ROUTES: readonly RouteEntry[] = [
  ...EXPORT_IMPORT_BASE,
  ...EXPORT_IMPORT_BASE.map(emptyWorkspaceTwin),
];
