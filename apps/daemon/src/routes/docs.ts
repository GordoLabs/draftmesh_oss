/**
 * The document routes under `/v1/workspaces/{ws}/docs` (#1407 Phase 3, plan
 * PR 8): the document list, the document read / write core (`?raw`,
 * `?section`, `?versionId`, `?export`, PUT), `saveThroughStore`, embed-image,
 * and the dispatch of the suffix routes in `routes/doc-sub.ts`. Each block is
 * the inline `http.ts` code it replaced, verbatim. Statuses, body bytes,
 * headers, `req.resume()` drains, error mapping and the `logServerError`
 * labels are unchanged.
 *
 * A suffix route matches on the LAST decoded document segment with at least
 * two segments, so a document at `x/history` or `y/markers/abc` is shadowed
 * by the history or marker PATCH block, and an undecodable segment anywhere
 * is the 400 before any suffix is read. No route pattern can express a
 * last-segment match (`{rest*}` must end a pattern), so the table holds ONE
 * handler for `/docs/{rest*}` — an entry per method it serves, all sharing
 * it — and that handler keeps the chain's segment decode and its ordered
 * suffix tests exactly as they were.
 */
import type * as http from "node:http";
import { createGunzip } from "node:zlib";
import { collapseInteriorSeparators, formatDescriptorForPath, maxDocBytesForPath } from "@draftmesh/contracts";
import type { DocAccessSource, DocStore, SaveDocBody } from "@draftmesh/engine/docs/doc-store";
import { planImageEmbed } from "@draftmesh/engine/docs/image-embed";
import { checkWholeSaveMarkerPreservation } from "@draftmesh/engine/docs/marker-preservation";
import { binaryContentHash, saveBodyHash } from "@draftmesh/engine/docs/content-hash";
import { saveOrphanedMarkersField } from "@draftmesh/engine/docs/read-result";
import { decorateDocListPage, projectDocSection } from "@draftmesh/engine/docs/workspace-map";
import { exportDocument, isExportFormat } from "@draftmesh/engine/export/export-document";
import { resolveRecordZone } from "@draftmesh/engine/export/signoff-record";
import type { SignoffRecordEditor } from "@draftmesh/engine/export/signoff-record";
import { VERSION_NUMBERING_BUDGET } from "@draftmesh/engine/history/version-history";
import type { DocVersionIds } from "@draftmesh/engine/history/version-history";
import { increment } from "@draftmesh/platform/obs/metrics";
import { OptionalModuleMissingError } from "@draftmesh/platform/optional-module";
import { accessSourceHeaders } from "@draftmesh/server/docs/access-source";
import { docScoped } from "../docs/access-context.js";
import { exportCacheKey } from "../docs/export-limiter.js";
import { parseListQuery, tryParseEmbedImageBody, tryParseWriteBody } from "../parse.js";
import type { DocResult } from "../types.js";
import {
  addMarkerRoute,
  approvalsRoute,
  historyRoute,
  patchMarkerRoute,
  questionsRoute,
  restoreRoute,
  rollbackRoute,
  summaryRoute,
  vouchedAuthorFields,
} from "./doc-sub.js";
import type { DocRoute } from "./doc-sub.js";
import { errorEnvelope, finishOutcome, tryDecodeSegment, withJsonBody } from "./respond.js";
import type { Params, RouteCtx, RouteEntry } from "./types.js";
import { emptyWorkspaceTwin, workspaceScope } from "./ws-collab.js";

async function observeSuccessfulDirectRead(
  store: DocStore,
  path: string,
  versionId: string
): Promise<void> {
  try {
    await store.recordRead?.(path, versionId);
  } catch {
    // The hosted observer is non-throwing; this is defense in depth for any
    // future host implementation of the optional seam.
    increment("audit.write_failed", { action: "doc.read" });
  }
}

/**
 * The one request-body door that understands Content-Encoding. Plain document
 * saves still use `withJsonBody` byte-for-byte; gzip is accepted only when the
 * header names that single encoding. Both the compressed envelope and the
 * expanded JSON share the existing PUT envelope cap.
 */
function withDocumentSaveJsonBody(
  req: http.IncomingMessage,
  respond: (status: number, body: unknown) => void,
  maxBytes: number,
  cb: (parsed: unknown) => void
): void {
  const contentEncoding = req.headers["content-encoding"];
  if (contentEncoding === undefined) {
    withJsonBody(req, respond, maxBytes, cb);
    return;
  }

  if (
    Array.isArray(contentEncoding) ||
    contentEncoding.includes(",") ||
    contentEncoding.trim().toLowerCase() !== "gzip"
  ) {
    req.resume();
    respond(400, errorEnvelope("bad_request").body);
    return;
  }

  const chunks: Buffer[] = [];
  let encodedBytes = 0;
  let settled = false;

  const fail = (status: 400 | 413 | 500): void => {
    if (settled) return;
    settled = true;
    if (status === 413) {
      const limitMb = Math.round(maxBytes / (1024 * 1024));
      respond(status, errorEnvelope("payload_too_large", limitMb).body);
      return;
    }
    if (status === 500) increment("daemon.server_error");
    respond(status, errorEnvelope(status === 500 ? "server_error" : "bad_request").body);
  };

  req.on("data", (chunk: Buffer) => {
    if (settled) return;
    encodedBytes += chunk.length;
    if (encodedBytes > maxBytes) {
      chunks.length = 0;
      fail(413);
      return;
    }
    chunks.push(chunk);
  });

  req.on("error", () => fail(500));

  req.on("end", () => {
    if (settled) return;

    const gunzip = createGunzip();
    const expanded: Buffer[] = [];
    let expandedBytes = 0;

    gunzip.on("data", (chunk: Buffer) => {
      if (settled) return;
      expandedBytes += chunk.length;
      if (expandedBytes > maxBytes) {
        expanded.length = 0;
        fail(413);
        gunzip.destroy();
        return;
      }
      expanded.push(chunk);
    });
    gunzip.on("error", () => fail(400));
    gunzip.on("end", () => {
      if (settled) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(expanded).toString("utf8"));
      } catch {
        fail(400);
        return;
      }
      settled = true;
      cb(parsed);
    });
    gunzip.end(Buffer.concat(chunks));
  });
}

/** Document title stamped into an exported file's metadata: basename, no extension. */
function exportDocTitle(docRelPath: string): string {
  const base = docRelPath.split("/").pop() ?? docRelPath;
  return base.replace(/\.(md|markdown|json)$/i, "") || base;
}

/**
 * Content-Disposition for an export download. The plain `filename` carries an
 * ASCII-safe fallback (quotes and control characters replaced); `filename*`
 * carries the real UTF-8 name per RFC 5987 so non-ASCII titles survive.
 */
function exportContentDisposition(docRelPath: string, extension: string): string {
  const name = `${exportDocTitle(docRelPath)}.${extension}`;
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * Content-Disposition for the binary-doc raw door (issue #139): the document's
 * own basename, extension included — unlike an export there is no conversion,
 * so nothing is appended or rewritten. Same ASCII-fallback + RFC 5987 shape as
 * exportContentDisposition.
 */
function rawDocContentDisposition(docRelPath: string): string {
  const name = docRelPath.split("/").pop() ?? docRelPath;
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * Response headers for raw binary-document bytes (issue #139 D3): descriptor
 * MIME (octet-stream fallback), nosniff, attachment, no-store — the assets
 * door's recipe on the doc route.
 */
function rawDocHeaders(docRelPath: string, byteLength: number): Record<string, string> {
  return {
    "Content-Type": formatDescriptorForPath(docRelPath)?.contentType ?? "application/octet-stream",
    "Content-Length": String(byteLength),
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": rawDocContentDisposition(docRelPath),
    "Cache-Control": "private, no-store",
  };
}

/**
 * The history facts an exported Sign-off record needs (issue #1186, spec
 * D11): the document's version list from the served tip, and — only when an
 * approval stands and the list is complete and within the numbering budget —
 * the matching history page for the "also edited this text" notice. Every
 * miss (method absent, error answer, throw, partial page) is null, never a
 * failed export.
 */
async function lookupExportRecordFacts(
  store: DocStore,
  docRelPath: string,
  read: { versionId: string; markers: readonly { type: string }[] }
): Promise<{ versions: DocVersionIds | null; editors: SignoffRecordEditor[] | null }> {
  // A version number counts text versions (#740 D1), so the list is always
  // classified: without the flags the record could print no number at all.
  const hasApproval = read.markers.some((m) => m.type === "approval");
  let versions: DocVersionIds | null = null;
  try {
    const answered = await store.versionIds?.(docRelPath, {
      classifyText: true,
      ref: read.versionId,
    });
    versions = answered !== undefined && answered.ok ? answered.value : null;
  } catch {
    versions = null;
  }
  let editors: SignoffRecordEditor[] | null = null;
  if (
    versions !== null &&
    versions.complete &&
    versions.ids.length > 0 &&
    versions.ids.length <= VERSION_NUMBERING_BUDGET &&
    hasApproval
  ) {
    try {
      const page = await store.history(docRelPath, { pageSize: versions.ids.length, cursor: null });
      if (page.ok && page.value.items.length === versions.ids.length && page.value.nextCursor === null) {
        editors = page.value.items.map((item) => ({
          versionId: item.versionId,
          principalId: item.principalId,
          textChange: item.textChange,
          delegated: item.actor !== undefined || item.onBehalfOf !== undefined,
        }));
      }
    } catch {
      editors = null;
    }
  }
  return { versions, editors };
}

/** List route: `…/docs` or `…/docs/` (the chain's `afterDocs === "" || afterDocs === "/"`). */
function docListRoute(ctx: RouteCtx, ws: string, sessionToken: string | null): void {
  const { req, method, parsedUrl, respond, deps, callerCtx, logServerError, isResponded } = ctx;
  if (method !== "GET") {
    respond(405, { error: "method_not_allowed" });
    return;
  }

  req.on("error", () => {
    if (!isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  req.resume();

  const queryResult = parseListQuery(parsedUrl.searchParams);
  if (!queryResult.ok) {
    respond(400, errorEnvelope("bad_request").body);
    return;
  }
  const query = queryResult.value;

  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "read" },
    async () => {
      const resolved = await deps.docStores.resolve(ws, callerCtx);
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;

      const result = await store.list(query);
      if (result.ok) {
        // Issue #246: `title` per row from the map the host ALREADY holds —
        // the entry's last known title, kept across an edit until the map
        // refreshes (#448). Never a sweep — a listing reads no document.
        return {
          kind: "ok" as const,
          value: await decorateDocListPage(ws, result.value, deps.workspaceMap),
        };
      }
      return { kind: "doc_error" as const, error: result.error };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        increment("docs.list");
        respond(200, value);
      });
    })
    .catch((err) => {
      logServerError("GET /docs", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });

  return;
}

/**
 * The document save door's post-parse core, shared by `PUT …/docs/{path}`
 * and `POST …/docs/{path}/embed-image` (issue #478) so the embed skips
 * NOTHING the save route does: the same `commit` authorization, the same
 * `save` DocOp resolution (every cloud decorator — pin, member/auditor
 * restriction, section scope, billing entitlement, origin recording — sees
 * an ordinary `save()`), the same local-agent author stamping, principal,
 * error mapping, response augmentation and metric. `prepare` runs INSIDE
 * the authorized, resolved store and builds the wire body `save()` gets;
 * a refusal from it is answered like any other store error.
 */
// A module function over the one request's scope; the chain held it as an
// arrow inside the listener, after the `{ws}` decode.
function saveThroughStore(
  d: DocRoute,
  docRelPath: string,
  routeLabel: string,
  prepare: (store: DocStore) => Promise<DocResult<SaveDocBody>>
): void {
  const { ctx, ws, sessionToken } = d;
  const { respond, deps, callerCtx, logServerError, callerPrincipal } = ctx;
  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "commit" },
    async () => {
      const resolved = await deps.docStores.resolve(ws, docScoped(callerCtx, docRelPath, "save"));
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;

      const prepared = await prepare(store);
      if (!prepared.ok) return { kind: "doc_error" as const, error: prepared.error };
      const writeBody: SaveDocBody = vouchedAuthorFields(ctx, prepared.value);

      const preservation = await checkWholeSaveMarkerPreservation(store, docRelPath, writeBody);
      if (!preservation.ok) return { kind: "doc_error" as const, error: preservation.error };

      // Author-stamp resolution (IDENT-005) happens inside the store —
      // the seam takes the wire body + per-call principal so the cloud
      // implementation can attribute saves from its session principal
      // (CWEB-003) without route changes.
      const result = await store.save(docRelPath, writeBody, callerPrincipal());

      if (result.ok) {
        // contentHash is of the written content (D2/AC4): the daemon is
        // the sole hash authority, so the write response must carry it
        // rather than making the web re-GET or compute its own — the
        // save path is otherwise the only doc-mutating response that
        // omits it, which left approval-staleness badges stuck stale
        // after autosave (feat-2026-07-16-signoff AC4 live gap).
        // saveBodyHash branches text/binary by the path's descriptor
        // (issue #139 D3) so this route and the stores share one rule.
        //
        // orphanedMarkers (issue #453, additive, present only when
        // non-empty): the open markers this save left with no quote to
        // point at — the same verdict the next read stamps `orphaned`.
        //
        // reanchoredMarkers (issue #1295, additive, spread from the store
        // result only when non-empty): row-line comments and questions the
        // store moved to the row this save rewrote. The orphan verdict
        // above reads the body as SENT, which still carries their old
        // quotes, so those ids are excluded from it: the stored bytes
        // point them at the new row.
        const movedIds = (result.value.reanchoredMarkers ?? []).map((m) => m.markerId);
        return {
          kind: "ok" as const,
          value: {
            ...result.value,
            contentHash: saveBodyHash(docRelPath, writeBody),
            ...saveOrphanedMarkersField(docRelPath, writeBody, movedIds),
          },
        };
      }
      return { kind: "doc_error" as const, error: result.error };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        increment("docs.write");
        respond(200, value);
      });
    })
    .catch((err) => {
      logServerError(routeLabel, ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
}

// Embed-image route (issue #478, spec phone-image-upload D5):
// POST …/docs/{docPath}/embed-image { baseVersionId, src, alt, after? }.
// The phone's one direct write: the SERVER builds `![alt](src)` and places
// it at a block boundary (planImageEmbed), then the result goes through
// the ordinary save door with the CLIENT's base — so the per-document
// stale-base rule refuses it (412) if the document moved since the client
// read it, including between this read and the save, while an image
// upload that only moved the workspace head does not. No new DocStore
// method (a decorator spreading `...store` would pass one through
// fail-open — the #473 lesson). POST only, so a document that happens to
// be named `embed-image` still reads and saves on the plain route.
function embedImageRoute(d: DocRoute): void {
  const { req, respond, deps } = d.ctx;
  const { segments } = d;
  const docRelPath = segments.slice(0, -1).join("/");

  withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
    const parsed = tryParseEmbedImageBody(body);
    if (!parsed.ok) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    // Markdown only: the image block is markdown syntax, and a phone
    // entry point exists only for `.md` documents (D1).
    if (formatDescriptorForPath(docRelPath)?.format !== "markdown") {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    const embed = parsed.value;

    saveThroughStore(d, docRelPath, "POST /docs/{path}/embed-image", async (store) => {
      // The RAW document, marker envelopes included (buildReadResult keeps
      // `content` verbatim). Saving a marker-stripped read would delete
      // every comment on the document.
      const read = await store.read(docRelPath);
      if (!read.ok) return read;
      if (read.value.encoding !== "text") return { ok: false, error: { code: "bad_request" } };
      const plan = planImageEmbed(read.value.content, {
        src: embed.src,
        alt: embed.alt,
        ...(embed.after !== undefined ? { after: embed.after } : {}),
      });
      if (!plan.ok) {
        // The plan reads HEAD before save() checks the base, so a passage
        // that moved since the client's read would otherwise surface as a
        // bad anchor (409, no retry) instead of a stale base (412: re-read,
        // re-derive, retry). Whenever the base is not HEAD the document
        // may have moved, so it is a 412; only an anchor that misses
        // against the head it was sent with is a 409.
        const stale = embed.after !== undefined && read.value.versionId !== embed.baseVersionId;
        return { ok: false, error: { code: stale ? "precondition_failed" : plan.code } };
      }
      return { ok: true, value: { content: plan.content, baseVersionId: embed.baseVersionId } };
    });
  });

  return;
}

/**
 * The plain read / write door: `GET` (JSON, `?raw=1`, `?section=`),
 * `?versionId=` and `?export=` (GET only), and `PUT`; any other method is the
 * final undrained 405.
 */
function docCoreRoute(d: DocRoute): void {
  const { ctx, ws, sessionToken, segments } = d;
  const { req, method, parsedUrl, respond, respondRaw, deps, callerCtx, logServerError, isResponded } = ctx;
  const exportLimiter = ctx.listener.exportLimiter;
  const renderExport = deps.exportRenderer ?? exportDocument;
  // Plain read/write doc route
  // NOTE: version content is served on this same path via ?versionId= query param
  // (see below). Using a path-segment approach (/versions/{id}) would collide
  // with any document living under a `versions/` directory, so the versionId is
  // carried as a query parameter to keep the doc namespace free.
  const docRelPath = segments.join("/");

  // Raw-bytes dispatch (issue #139 D3): `?raw=1` — alone or combined with
  // `?versionId=` — serves a BINARY document's exact bytes with the assets
  // door's header recipe, using the same query-param disambiguation as
  // versionId/export below. Binary-only by design: a text document already
  // has exactly one representation (the JSON read), and a second
  // marker-bearing text serialization would invite drift.
  const rawParam = parsedUrl.searchParams.get("raw");
  if (rawParam !== null && rawParam !== "1") {
    req.resume();
    respond(400, errorEnvelope("bad_request").body);
    return;
  }
  const wantsRaw = rawParam !== null;
  if (wantsRaw && formatDescriptorForPath(docRelPath)?.encoding !== "binary") {
    req.resume();
    respond(400, errorEnvelope("bad_request").body);
    return;
  }
  // Section read (issue #246): GET …/docs/{docPath}?section={heading-slug}
  // narrows the JSON read to one heading's span — a convenience projection
  // over a whole-document authorization, never a scope boundary. Text
  // documents only; combining it with the raw or version doors is a 400
  // rather than a silently ignored parameter.
  const sectionParam = parsedUrl.searchParams.get("section");
  if (sectionParam !== null) {
    if (
      sectionParam === "" ||
      wantsRaw ||
      formatDescriptorForPath(docRelPath)?.encoding !== "text"
    ) {
      req.resume();
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
  }

  // Version content route: GET …/docs/{docPath}?versionId={versionId}
  // Disambiguated from the plain doc read by the presence of the `versionId`
  // query param — no path-segment collision with documents under a `versions/`
  // directory (ITER-2: replaces the prior secondLastSeg === "versions" check).
  const versionIdParam = parsedUrl.searchParams.get("versionId");
  if (versionIdParam !== null) {
    if (method !== "GET") {
      respond(405, { error: "method_not_allowed" });
      return;
    }
    if (versionIdParam === "") {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }

    req.on("error", () => {
      if (!isResponded()) {
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      }
    });
    req.resume();

    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "read" },
      async () => {
        const resolved = await deps.docStores.resolve(ws, docScoped(callerCtx, docRelPath, "read_version"));
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        const store = resolved.value;

        const result = await store.readVersion(docRelPath, versionIdParam);
        if (result.ok) {
          await observeSuccessfulDirectRead(store, docRelPath, versionIdParam);
          return { kind: "ok" as const, value: result.value };
        }
        return { kind: "doc_error" as const, error: result.error };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          if (value.encoding === "binary") {
            const bytes = Buffer.from(value.bytes.buffer, value.bytes.byteOffset, value.bytes.byteLength);
            if (wantsRaw) {
              // `?versionId=v&raw=1` — the version's exact bytes (I1).
              respondRaw(200, rawDocHeaders(docRelPath, bytes.byteLength), bytes);
              return;
            }
            // JSON read of a binary version: bounded metadata, never bytes
            // or base64 (issue #139 I7).
            respond(200, {
              encoding: "binary",
              byteSize: bytes.byteLength,
              contentHash: binaryContentHash(bytes),
            });
            return;
          }
          respond(200, value);
        });
      })
      .catch((err) => {
        logServerError("GET /docs/{path}?versionId", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });

    return;
  }

  // Export route: GET …/docs/{docPath}?export=docx|pdf — the same
  // query-param disambiguation as versionId above (an `/export` path
  // segment would collide with documents under an `export/` directory).
  // Reads the doc, strips markers, converts, and serves the file as an
  // attachment; errors still travel the JSON envelope like the audit CSV
  // export does.
  const exportParam = parsedUrl.searchParams.get("export");
  if (exportParam !== null) {
    if (method !== "GET") {
      respond(405, { error: "method_not_allowed" });
      return;
    }
    if (!isExportFormat(exportParam)) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    // Export converts marker-stripped TEXT; a binary document has no text
    // to convert (issue #139 D7) — refused before the read costs anything.
    if (formatDescriptorForPath(docRelPath)?.encoding === "binary") {
      req.resume();
      respond(400, errorEnvelope("bad_request").body);
      return;
    }

    req.on("error", () => {
      if (!isResponded()) {
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      }
    });
    req.resume();

    // Issue #1186 (spec D11): `record=1|true` appends the Sign-off record;
    // anything else is off, never an error. `tz` is the reader's IANA zone;
    // an invalid or absent one falls back to UTC (labelled), never an error.
    const recordParam = parsedUrl.searchParams.get("record");
    const recordOn = recordParam === "1" || recordParam === "true";
    const tzParam = parsedUrl.searchParams.get("tz");

    let recordSuccessfulExportRead: (() => Promise<void>) | undefined;
    // The record's history facts. Bound to the store inside the authorized
    // handler, but RUN inside the limiter's job, so a cache hit or a busy
    // refusal never pays the version walk (#1064's guarantees hold for a
    // record export too). Both lookups are best-effort: a miss prints
    // "version number unavailable" / no "also edited" notice.
    let lookupExportRecord: (() => Promise<{ versions: DocVersionIds | null; editors: SignoffRecordEditor[] | null }>) | undefined;

    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "read" },
      async () => {
        // Issue #1529: a Sign-off record numbers every approval's pin over
        // the document's whole history, as History does, so its store is
        // exempt from the history read window. The export itself is the tip.
        const scoped = docScoped(callerCtx, docRelPath, "read");
        const resolved = await deps.docStores.resolve(
          ws,
          recordOn ? { ...scoped, approvedVersionsRead: true } : scoped
        );
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        const store = resolved.value;

        const result = await store.read(docRelPath);
        if (result.ok) {
          recordSuccessfulExportRead =
            store.recordRead === undefined
              ? undefined
              : () => observeSuccessfulDirectRead(store, docRelPath, result.value.versionId);
          if (recordOn && result.value.encoding === "text") {
            const read = result.value;
            lookupExportRecord = () => lookupExportRecordFacts(store, docRelPath, read);
          }
          return { kind: "ok" as const, value: result.value };
        }
        return { kind: "doc_error" as const, error: result.error };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          if (value.encoding !== "text") {
            // Unreachable behind the descriptor gate above; keeps the
            // narrow honest rather than casting.
            respond(400, errorEnvelope("bad_request").body);
            return;
          }
          const content = value.content;
          const exportNow = Date.now();
          const zone = resolveRecordZone(tzParam);
          const key = exportCacheKey({
            workspaceId: ws,
            docPath: docRelPath,
            versionId: value.versionId,
            format: exportParam,
            content,
            // The record prints the export minute and the reader's zone (or
            // the UTC-fallback label), so all three key the entry; a retry
            // within the minute still hits.
            ...(recordOn
              ? { record: { zone: zone.id, fallback: zone.fallback, minute: Math.floor(exportNow / 60_000) } }
              : {}),
          });
          exportLimiter
            .run(key, async () => {
              const facts = recordOn ? await lookupExportRecord?.() : undefined;
              return renderExport(content, exportParam, {
                title: exportDocTitle(docRelPath),
                ...(deps.pdfFontProvider === undefined ? {} : { pdfFontProvider: deps.pdfFontProvider }),
                ...(recordOn
                  ? {
                      record: {
                        docPath: docRelPath,
                        versions: facts?.versions ?? null,
                        tipVersionId: value.versionId,
                        editors: facts?.editors ?? null,
                        now: exportNow,
                        timeZone: tzParam,
                        host: "cloud",
                      },
                    }
                  : {}),
              });
            })
            .then(async (outcome) => {
              if (outcome.kind !== "ok") {
                // Issue #1064: the render queue is full or this job ran out
                // its deadline — back off and retry (a late render still
                // lands in the cache, so the retry is usually instant).
                increment(outcome.kind === "busy" ? "docs.export.busy" : "docs.export.timeout");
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
              const file = outcome.file;
              if (outcome.cached) increment("docs.export.cache_hit");
              // Export is a successful direct read only after conversion
              // succeeds. A failed conversion emits no sampled doc.read.
              await recordSuccessfulExportRead?.();
              increment("docs.export");
              respondRaw(
                200,
                {
                  "Content-Type": file.contentType,
                  "Content-Disposition": exportContentDisposition(docRelPath, file.extension),
                  "Cache-Control": "no-store",
                },
                file.bytes
              );
            })
            .catch((err) => {
              // Phase 7: the renderer needs an optional package this install lacks
              // (pdfkit for PDF). Not a server fault: an honest 501 naming the package.
              if (err instanceof OptionalModuleMissingError) {
                const env = errorEnvelope("feature_unavailable");
                respond(env.status, { ...env.body, message: err.message });
                return;
              }
              logServerError("GET /docs/{path}?export", ws, err);
              increment("daemon.server_error");
              respond(500, errorEnvelope("server_error").body);
            });
        });
      })
      .catch((err) => {
        logServerError("GET /docs/{path}?export", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });

    return;
  }

  if (method === "GET") {
    req.on("error", () => {
      if (!isResponded()) {
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      }
    });
    req.resume();

    // The capability a share grant authorized this read with, when the
    // caller is a grantee rather than the owner (ADR-008 §3). Captured off
    // the resolved store and echoed as `x-dm-capability` so the client can
    // cap its mode UI to what the server will actually accept. Advisory
    // only — every write still re-authorizes.
    let readGrantCapability: string | undefined;
    let readImageUploadAllowed: true | undefined;
    let readDeleteAllowed: true | undefined;
    // …and whether the read was admitted by the caller's ROLE rather than by
    // a grant (`x-dm-role-admitted: 1`, issue #285). Capability alone cannot
    // tell a client whether to draw a decision control: the addressee of an
    // open sign-off request may answer it whatever they hold, but an auditor
    // may not. Same advisory posture as the capability header.
    let readRoleAdmitted: true | undefined;
    // …and, for a Reviewer seat (issue #428 D3/D4), the UNCAPPED rung the
    // approval ops run at (`x-dm-approval-capability`). Sent only when it
    // differs from `x-dm-capability`: absent means "the same".
    let readApprovalCapability: string | undefined;
    // …and WHERE a capped caller's access comes from (issue #1185):
    // `x-dm-access-source` (+ `x-dm-access-group` for a named group). Set
    // only by the cloud host on a grantee, member or auditor store; the
    // local daemon never sets it, so local reads are unchanged. Advisory.
    let readAccessSource: DocAccessSource | undefined;
    const readEchoHeaders = (): Record<string, string> | undefined => {
      const headers: Record<string, string> = { ...accessSourceHeaders(readAccessSource) };
      if (readGrantCapability !== undefined) headers["x-dm-capability"] = readGrantCapability;
      if (readImageUploadAllowed === true) headers["x-dm-image-upload-allowed"] = "1";
      // Issue #1648 (spec §4.4): the advisory delete fact, only with the
      // switch on (the store's fact is decided whatever the switch).
      if (readDeleteAllowed === true && deps.documentDelete === true) headers["x-dm-delete-allowed"] = "1";
      if (readApprovalCapability !== undefined && readApprovalCapability !== readGrantCapability) {
        headers["x-dm-approval-capability"] = readApprovalCapability;
      }
      if (readRoleAdmitted === true) headers["x-dm-role-admitted"] = "1";
      return Object.keys(headers).length === 0 ? undefined : headers;
    };

    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "read" },
      async () => {
        // Issue #1185 D4: this route echoes the access source, so it alone
        // opts the resolve into naming a winning group (one extra query).
        const resolved = await deps.docStores.resolve(ws, {
          ...docScoped(callerCtx, docRelPath, "read"),
          reportAccessSource: true,
        });
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        const store = resolved.value;
        readGrantCapability = store.grantCapability;
        readImageUploadAllowed = store.imageUploadAllowed;
        readDeleteAllowed = store.deleteAllowed;
        readApprovalCapability = store.approvalCapability;
        readRoleAdmitted = store.roleAdmitted;
        readAccessSource = store.accessSource;

        const whole = await store.read(docRelPath);
        // Issue #246: project to one section when asked. Resolved AFTER
        // the read (and its authorization), on the store's own bytes.
        const result =
          whole.ok && sectionParam !== null
            ? whole.value.encoding === "text"
              ? projectDocSection(whole.value, sectionParam)
              : ({ ok: false, error: { code: "bad_request" } } as const)
            : whole;
        if (result.ok) {
          await observeSuccessfulDirectRead(store, docRelPath, result.value.versionId);
          return { kind: "ok" as const, value: result.value };
        }
        return { kind: "doc_error" as const, error: result.error };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          increment("docs.read");
          if (value.encoding === "binary") {
            const bytes = Buffer.from(value.bytes.buffer, value.bytes.byteOffset, value.bytes.byteLength);
            if (wantsRaw) {
              // The raw door (issue #139 D3): the document's exact stored
              // bytes, assets-door header recipe, same doc-grained
              // authorization as the JSON read above.
              respondRaw(200, rawDocHeaders(docRelPath, bytes.byteLength), bytes);
              return;
            }
            // JSON read of a binary doc: the BinaryReadResult MINUS bytes —
            // bounded metadata only (issue #139 I7). Bytes leave the daemon
            // exclusively through the raw door.
            respond(
              200,
              {
                path: value.path,
                encoding: "binary",
                byteSize: value.byteSize,
                versionId: value.versionId,
                contentHash: value.contentHash,
              },
              readEchoHeaders()
            );
            return;
          }
          respond(
            200,
            value,
            readEchoHeaders()
          );
        });
      })
      .catch((err) => {
        logServerError("GET /docs/{path}", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });

    return;
  }

  if (method === "PUT") {
    // The JSON ENVELOPE cap, not the document cap (issue #139 D5): a
    // max-size binary document arrives base64-encoded (+33%) inside a JSON
    // body, so the transport limit is ceil(cap × 4/3) plus envelope
    // headroom. The cap is per CONTENT CLASS since issue #140
    // (`maxDocBytesForPath`): binary-encoding paths get the opaque
    // ceiling. The store still enforces the same per-class limit on the
    // DECODED bytes — one number per class, same on every surface.
    const putEnvelopeCap =
      Math.ceil((maxDocBytesForPath(docRelPath, deps.maxDocumentBytes) * 4) / 3) + 16 * 1024;
    withDocumentSaveJsonBody(req, respond, putEnvelopeCap, (body) => {
      const parsed = tryParseWriteBody(body);
      if (!parsed.ok) {
        respond(400, errorEnvelope("bad_request").body);
        return;
      }
      const writeBody = parsed.value;
      saveThroughStore(d, docRelPath, "PUT /docs/{path}", async () => ({ ok: true, value: writeBody }));
    });

    return;
  }

  respond(405, { error: "method_not_allowed" });
}

/**
 * Every `/v1/workspaces/{ws}/docs[/…]` request. The prelude is the chain's
 * (`workspaceScope`: the `{ws}` decode, an undrained 400 whatever the method,
 * then the bearer), then the list, the segment decode and the suffix blocks
 * in the chain's order, then the read / write core.
 */
function documentsRoute(ctx: RouteCtx, params: Params): void {
  const { method, respond } = ctx;
  const scope = workspaceScope(ctx, params);
  if (scope === null) return;
  const { ws, afterWs, sessionToken } = scope;

  const afterDocs = afterWs.slice("/docs".length);

  // List route: afterDocs === "" or "/"
  if (afterDocs === "" || afterDocs === "/") {
    docListRoute(ctx, ws, sessionToken);
    return;
  }

  // The entries' paths are `/docs` and `/docs/{rest*}`, so `afterDocs` here
  // always starts with "/" (the chain's 404 for `/docsx` stays in http.ts).
  // Parse path segments (all decoded). An interior run of "/" names the same
  // document as one "/" (issue #1656), for the read and every suffix route
  // alike.
  const rawPath = collapseInteriorSeparators(afterDocs.slice(1)); // strip leading "/"
  const segments: string[] = [];
  for (const s of rawPath.split("/")) {
    const decoded = tryDecodeSegment(s);
    if (decoded === null) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    segments.push(decoded);
  }

  const lastSeg = segments[segments.length - 1];
  const secondLastSeg = segments.length >= 2 ? segments[segments.length - 2] : undefined;

  const d: DocRoute = { ctx, ws, sessionToken, segments, lastSeg, secondLastSeg };

  if (lastSeg === "approvals" && segments.length >= 2) {
    approvalsRoute(d);
    return;
  }

  if (lastSeg === "markers" && segments.length >= 2) {
    addMarkerRoute(d);
    return;
  }

  if (segments.length >= 3 && secondLastSeg === "markers") {
    patchMarkerRoute(d);
    return;
  }

  if (lastSeg === "summary" && segments.length >= 2) {
    summaryRoute(d);
    return;
  }

  if (lastSeg === "history" && segments.length >= 2) {
    historyRoute(d);
    return;
  }

  if (lastSeg === "questions" && segments.length >= 2) {
    questionsRoute(d);
    return;
  }

  // POST only, so a document that happens to be named `embed-image` still
  // reads and saves on the plain route.
  if (lastSeg === "embed-image" && segments.length >= 2 && method === "POST") {
    embedImageRoute(d);
    return;
  }

  if (lastSeg === "rollback" && segments.length >= 2) {
    rollbackRoute(d);
    return;
  }

  // Issue #1648 (spec §4.2, §4.1, D22): with the switch on, a POST to
  // `…/{path}/restore`, then a DELETE of the document itself. POST only, so a
  // document named `restore` still reads and saves on the plain route; off,
  // both take the core's path (its 405) exactly as before the build.
  // `classifyApiTokenRoute` tests the same two, in this order.
  if (method === "POST" && lastSeg === "restore" && segments.length >= 2 && ctx.deps.documentDelete === true) {
    restoreRoute(d);
    return;
  }
  if (method === "DELETE" && ctx.deps.documentDelete === true) {
    deleteDocRoute(d);
    return;
  }

  docCoreRoute(d);
}

/**
 * Issue #1648 (specs/document-delete-design.md D1, D5, §4.1):
 * `DELETE …/docs/{path}?baseVersionId=<versionId>`. The base rides the query
 * (a DELETE body is not reliably delivered); without one the answer is
 * `base_required`, the same for every path and every caller. The resolve is
 * rated for `delete` (Edit on the whole workspace, D2-D4), and only such a
 * store carries `remove` (`shapeDeleteSurface`). An unknown, already deleted
 * or unreachable path is `not_found` — so a DELETE retried after it landed
 * answers `not_found`, exactly as for any path with nothing live there (the
 * CLI reads that as "already gone"). `referencedBy` (images) is not computed
 * here; its absence means "not computed", never "none" (§4.1).
 */
function deleteDocRoute(d: DocRoute): void {
  const { ctx, ws, sessionToken, segments } = d;
  const { req, parsedUrl, respond, deps, callerCtx, logServerError, isResponded } = ctx;
  const docRelPath = segments.join("/");
  req.on("error", () => {
    if (!isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  req.resume();
  const base = parsedUrl.searchParams.get("baseVersionId");
  if (base === null || base === "") {
    const env = errorEnvelope("base_required");
    respond(env.status, env.body);
    return;
  }

  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "commit" },
    async () => {
      const resolved = await deps.docStores.resolve(ws, docScoped(callerCtx, docRelPath, "delete"));
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;
      if (store.remove === undefined) return { kind: "doc_error" as const, error: { code: "not_found" as const } };
      const result = await store.remove(docRelPath, base);
      if (result.ok) return { kind: "ok" as const, value: result.value };
      return { kind: "doc_error" as const, error: result.error };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        increment("docs.delete_route");
        respond(200, {
          versionId: value.versionId,
          path: docRelPath,
          ...(value.lastVersionId !== undefined ? { lastVersionId: value.lastVersionId } : {}),
        });
      });
    })
    .catch((err) => {
      logServerError("DELETE /docs/{path}", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
}

const WS = "/v1/workspaces/{ws}";

/**
 * `order` keeps the inline chain's relative order: the document routes sat
 * last in the chain, after image assets (1530) and the export / import
 * blocks. Between the table's slot and their old place the chain held only
 * the non-workspace 404, the empty-suffix 404 (`/v1/workspaces/{id}` with no
 * further slash), the `{ws}` decode, the bearer read and the not-`/docs` 404:
 * the first two and the last match none of these paths, and the decode and
 * bearer read are each handler's `workspaceScope`, so dispatching them from
 * the table's one slot changes no request's owner. `/docs` and `/docs/…` are
 * disjoint from every other table path.
 *
 * `/docs` is the list alone; `/docs/{rest*}` is the list (`/docs/`), every
 * suffix route and the read / write core, one entry per method the chain
 * served there, sharing the one handler. Every entry sets
 * `wrongMethodToHandler`: the chain decoded `{ws}` before it read the method,
 * and on `/docs/{rest*}` which block owns the request depends on the decoded
 * segments, so an undeclared method runs the handler and the owning block's
 * own answer stands — the list's, the core's and most suffix blocks' 405 is
 * undrained, which is what `wrongMethod` / `wrongMethodDrains` record.
 * `tokenClass` is `classifyApiTokenRoute`'s answer for each entry's sample
 * (the list, a plain read, an added marker, a save, a marker patch); on
 * `/docs/{rest*}` it varies with the suffix exactly as dispatch does.
 */
const DOC_BASE: readonly RouteEntry[] = [
  { id: "docs.list", method: "GET", path: `${WS}/docs`, order: 1540, admittedBy: "session-or-token", tokenClass: "document-list", wrongMethod: 405, wrongMethodDrains: false, wrongMethodToHandler: true, handler: documentsRoute },
  { id: "docs.get", method: "GET", path: `${WS}/docs/{rest*}`, order: 1541, admittedBy: "session-or-token", tokenClass: "document-read", wrongMethod: 405, wrongMethodDrains: false, wrongMethodToHandler: true, handler: documentsRoute },
  { id: "docs.post", method: "POST", path: `${WS}/docs/{rest*}`, order: 1542, admittedBy: "session-or-token", tokenClass: "marker-add", wrongMethod: 405, wrongMethodDrains: false, wrongMethodToHandler: true, handler: documentsRoute },
  { id: "docs.put", method: "PUT", path: `${WS}/docs/{rest*}`, order: 1543, admittedBy: "session-or-token", tokenClass: "document-save", wrongMethod: 405, wrongMethodDrains: false, wrongMethodToHandler: true, handler: documentsRoute },
  { id: "docs.patch", method: "PATCH", path: `${WS}/docs/{rest*}`, order: 1544, admittedBy: "session-or-token", tokenClass: "marker-patch", wrongMethod: 405, wrongMethodDrains: false, wrongMethodToHandler: true, handler: documentsRoute },
  // Issue #1648 (§4.1, D22): exists only with the switch on. Off, a DELETE
  // here is an undeclared method again and runs the same handler, whose core
  // answers its undrained 405 as before the build. `POST …/{path}/restore`
  // rides `docs.post` like every other suffix route.
  { id: "docs.delete", method: "DELETE", path: `${WS}/docs/{rest*}`, order: 1545, admittedBy: "session-or-token", tokenClass: "document-delete", wrongMethod: 405, wrongMethodDrains: false, wrongMethodToHandler: true, enabled: (deps) => deps.documentDelete === true, handler: documentsRoute },
];

/**
 * The chain decoded `/v1/workspaces//docs/…` to the empty workspace id and
 * ran these blocks against it, as it did the ws-collab paths: each entry gets
 * the same literal twin (`emptyWorkspaceTwin`), ordered after every
 * non-empty-id entry, in the same relative order.
 */
export const DOC_ROUTES: readonly RouteEntry[] = [
  ...DOC_BASE,
  ...DOC_BASE.map(emptyWorkspaceTwin),
];
