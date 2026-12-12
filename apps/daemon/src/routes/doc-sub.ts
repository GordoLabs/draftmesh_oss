/**
 * The document suffix routes under `/v1/workspaces/{ws}/docs/{docPath}/…`
 * (#1407 Phase 3, plan PR 8): approvals, add and patch marker, the contributed summary, history, questions and
 * rollback. Each function is the inline
 * `http.ts` block it replaced, verbatim. Statuses, body bytes, headers,
 * `req.resume()` drains, error mapping and the `logServerError` labels are
 * unchanged.
 *
 * These are not table entries of their own: a sub-route matches on the LAST
 * decoded document segment (with at least two segments), which no route
 * pattern can express, so `routes/docs.ts`'s one document handler decodes
 * the segments and tests each block's condition in the chain's order, then
 * calls the block here.
 */
import { docFormatForPath, supportsMarkers } from "@draftmesh/contracts";
import type { Annotation, MarkerType, PrincipalKind } from "@draftmesh/contracts";
import { detectEmbeddedQuestions } from "@draftmesh/engine/docs/question-detect";
import type { DocQuestions } from "@draftmesh/engine/docs/question-detect";
import { describeDoc, parseDescribeDocRequest } from "@draftmesh/engine/docs/workspace-map";
import { increment } from "@draftmesh/platform/obs/metrics";
import { docScoped } from "../docs/access-context.js";
import { resolveAuthorStamp } from "../docs/author-stamp.js";
import {
  parseListQuery,
  tryParseAddMarkerBody,
  tryParseApprovalBody,
  tryParseDescribeBody,
  tryParsePatchMarkerBody,
  tryParseRollbackBody,
} from "../parse.js";
import { docErrorBody, errorEnvelope, finishOutcome, withJsonBody } from "./respond.js";
import type { InnerResult } from "./respond.js";
import type { RouteCtx } from "./types.js";
import { localAgentAuthorFields } from "./ws-collab.js";

/** Doc scope a marker POST is rated at, keyed by the marker's own type. Typed
 *  over the full MarkerType so a new type is a compile error here rather than a
 *  silent fall-through to the comment tier. */
const MARKER_POST_SCOPE: Readonly<Record<MarkerType, "marker_suggest" | "marker_comment">> = {
  comment: "marker_comment",
  question: "marker_comment",
  answer: "marker_comment",
  suggestion: "marker_suggest",
  approval: "marker_comment",
  approval_request: "marker_comment",
};

/**
 * One document request, as the chain held it when it reached the suffix
 * blocks: the decoded workspace id and bearer (`workspaceScope`), and the
 * decoded document segments with their last two.
 */
export interface DocRoute {
  readonly ctx: RouteCtx;
  readonly ws: string;
  readonly sessionToken: string | null;
  readonly segments: string[];
  readonly lastSeg: string | undefined;
  readonly secondLastSeg: string | undefined;
}

/**
 * The author trio a write body may carry into the store (issue #1068).
 * A scoped agent credential is stamped with its own identity, as above.
 * On the cloud host every other caller is a verified human session, and
 * whatever trio it supplied is DROPPED, so the store's principal fallback
 * stamps the session principal: a cookie session can no longer put
 * another person's name and id on a marker, a reply or a save. The
 * host-vouched agent and guest doors reach the store directly, not
 * through these routes. The local daemon keeps the supplied-author path
 * (IDENT-005): its one human is the device owner.
 */
export function vouchedAuthorFields<T extends { author?: string | null; principalKind?: PrincipalKind; principalId?: string }>(
  ctx: RouteCtx,
  body: T
): T {
  const agent = localAgentAuthorFields(ctx.callerCtx);
  if (agent !== undefined) return { ...body, ...agent };
  if (ctx.deps.requestPrincipal === undefined) return body;
  const rest = { ...body };
  delete rest.author;
  delete rest.principalKind;
  delete rest.principalId;
  return rest;
}

// Approvals route (feat-2026-07-16-signoff): POST …/docs/{docPath}/approvals
export function approvalsRoute(d: DocRoute): void {
  const { req, method, respond, deps, callerCtx, logServerError, callerPrincipal } = d.ctx;
  const { ws, sessionToken, segments } = d;
  if (method !== "POST") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  const docRelPath = segments.slice(0, -1).join("/");

  withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
    const parsed = tryParseApprovalBody(body);
    if (!parsed.ok) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    const approvalBody = parsed.value;

    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "commit" },
      async () => {
        // ADR-008 Amendment (2026-09-06) §A.2: two doors, tried in the
        // order that keeps the ledger honest (#274, the admin's pair of
        // rows). `approval_answer` — rated `view`, "may read the document
        // at all" — goes FIRST: an owner or an edit-holder passes through
        // it unwrapped, and a caller below `edit` gets a store that admits
        // only the resolved addressee of someone else's open sign-off
        // request, verified inside the write (addressee-decide-right.ts,
        // #274/#269). Only when THAT refuses is the edit-rated `approval`
        // op consulted — the one whose refusal the choke-point audits as
        // share.grant_denied — so an admitted addressee's decision writes
        // signoff.approval_recorded and no denial beside it, while a
        // caller who is refused still sees the edit-rated refusal, with
        // its ceiling (#280). A stranger fails both doors the same way
        // and learns nothing from the second attempt.
        const answer = await deps.docStores.resolve(
          ws,
          docScoped(callerCtx, docRelPath, "approval_answer")
        );
        if (answer.ok) {
          const answered = await answer.value.recordApproval(
            docRelPath,
            approvalBody,
            callerPrincipal()
          );
          if (answered.ok) return { kind: "ok" as const, value: answered.value };
          // `forbidden` is the addressee store's own refusal — no open
          // request admits this caller. Any other outcome is the write's
          // (stale base, missing document, …) and the second door could
          // not change it.
          if (answered.error.code !== "forbidden") {
            return { kind: "doc_error" as const, error: answered.error };
          }
        }
        const resolved = await deps.docStores.resolve(ws, docScoped(callerCtx, docRelPath, "approval"));
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        const result = await resolved.value.recordApproval(docRelPath, approvalBody, callerPrincipal());
        if (result.ok) {
          return { kind: "ok" as const, value: result.value };
        }
        return { kind: "doc_error" as const, error: result.error };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          respond(200, value);
        });
      })
      .catch((err) => {
        logServerError("POST /docs/{path}/approvals", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });
  });

  return;
}

// Add-marker route: POST …/docs/{docPath}/markers
export function addMarkerRoute(d: DocRoute): void {
  const { ctx } = d;
  const { req, method, respond, deps, callerCtx, logServerError, callerPrincipal } = ctx;
  const { ws, sessionToken, segments } = d;
  if (method !== "POST") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  const docRelPath = segments.slice(0, -1).join("/");

  withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
    const parsed = tryParseAddMarkerBody(body);
    if (!parsed.ok) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    const markerBody = vouchedAuthorFields(ctx, parsed.value);
    // Phase 4: an API token or agent may assign like anyone else; the
    // workspace policy decorator behind the store decides each call. There is
    // no assignment trigger seam on this host, so no task is ever minted.

    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "commit" },
      async () => {
        const resolved = await deps.docStores.resolve(
          ws,
          docScoped(callerCtx, docRelPath, MARKER_POST_SCOPE[markerBody.type])
        );
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        const store = resolved.value;

        const result = await store.addMarker(docRelPath, markerBody, callerPrincipal());
        if (result.ok) {
          return { kind: "ok" as const, value: result.value };
        }
        return { kind: "doc_error" as const, error: result.error };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          respond(200, value);
        });
      })
      .catch((err) => {
        logServerError("POST /docs/{path}/markers", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });
  });

  return;
}

// Patch-marker route: PATCH …/docs/{docPath}/markers/{markerId}
export function patchMarkerRoute(d: DocRoute): void {
  const { ctx } = d;
  const { req, method, respond, deps, callerCtx, logServerError, callerPrincipal } = ctx;
  const { ws, sessionToken, segments, lastSeg } = d;
  if (method !== "PATCH") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  const markerId = lastSeg ?? "";
  const docRelPath = segments.slice(0, -2).join("/");

  withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
    const parsed = tryParsePatchMarkerBody(body);
    if (!parsed.ok) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    const agentAuthor = localAgentAuthorFields(callerCtx);
    const patchBody = {
      ...parsed.value,
      ...(agentAuthor ?? {}),
      ...(parsed.value.addReply !== undefined
        ? { addReply: vouchedAuthorFields(ctx, parsed.value.addReply) }
        : {}),
    };
    // Phase 4: a token or agent may reassign (see the add route); the
    // policy decorator decides.
    // #1188: the reply-author gate compares a reply's stamp against the
    // store principal. A personal API token's principal is its OWNER,
    // while the token's own replies carry the token stamp, so on this
    // door the gate would admit the owner's replies and refuse the
    // token's. Refuse reply edits and withdrawals for tokens outright.
    if (callerCtx.apiToken !== undefined && (patchBody.editReply !== undefined || patchBody.withdrawReply !== undefined)) {
      const env = docErrorBody({ code: "forbidden", reason: "api_token_not_permitted" });
      respond(env.status, env.body);
      return;
    }

    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "commit" },
      async (): Promise<
        InnerResult<{ marker: Annotation; versionId: string } | { versionId: string; content: string }>
      > => {
        const resolved = await deps.docStores.resolve(ws, docScoped(callerCtx, docRelPath, patchBody.action !== undefined ? "marker_decide" : "marker_comment"));
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        const store = resolved.value;

        if (patchBody.action !== undefined) {
          const decideResult = await store.decideSuggestion(docRelPath, markerId, {
            baseVersionId: patchBody.baseVersionId,
            action: patchBody.action,
            ...(patchBody.reason !== undefined ? { reason: patchBody.reason } : {}),
            ...(agentAuthor ?? {}),
          }, callerPrincipal());
          if (decideResult.ok) {
            return { kind: "ok" as const, value: decideResult.value };
          }
          return { kind: "doc_error" as const, error: decideResult.error };
        }

        const result = await store.patchMarker(docRelPath, markerId, patchBody, callerPrincipal());
        if (!result.ok) {
          return { kind: "doc_error" as const, error: result.error };
        }

        return { kind: "ok" as const, value: result.value };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          respond(200, value);
        });
      })
      .catch((err) => {
        logServerError("PATCH /docs/{path}/markers/{markerId}", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });
  });

  return;
}

// Contributed summary route (issue #246, slice 5):
//   PUT …/docs/{docPath}/summary   { contentHash, summary, author?… }
// Writes to the workspace MAP cache, never to the document. DOC-grained
// with the comment op — the capability that lets a caller leave a
// comment on the document is the one that lets them describe it, so a
// view-only grantee is refused by the store and a doc-scoped comment
// grant is admitted. The hash is checked against the caller's OWN read
// through that store (`describeDoc`), and the same engine function
// serves the MCP `describe_doc` tool.
export function summaryRoute(d: DocRoute): void {
  const { ctx } = d;
  const { req, method, respond, deps, callerCtx, logServerError, callerPrincipal } = ctx;
  const { ws, sessionToken, segments } = d;
  if (method !== "PUT") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  const docRelPath = segments.slice(0, -1).join("/");

  withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
    const parsed = tryParseDescribeBody(body);
    if (!parsed.ok) {
      respond(400, errorEnvelope("bad_request", undefined, parsed.error).body);
      return;
    }
    const describeReq = parseDescribeDocRequest({
      path: docRelPath,
      contentHash: parsed.value.contentHash,
      summary: parsed.value.summary,
    });
    if (!describeReq.ok) {
      respond(400, errorEnvelope("bad_request", undefined, describeReq.detail).body);
      return;
    }
    const authorInput = vouchedAuthorFields(ctx, parsed.value);

    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "commit" },
      async () => {
        const resolved = await deps.docStores.resolve(
          ws,
          docScoped(callerCtx, docRelPath, "marker_comment")
        );
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        // The supplied-author path every marker write takes; absent, the
        // calling principal is the author.
        const stamp = resolveAuthorStamp(
          {
            ...(authorInput.author !== undefined ? { author: authorInput.author } : {}),
            ...(authorInput.principalKind !== undefined ? { principalKind: authorInput.principalKind } : {}),
            ...(authorInput.principalId !== undefined ? { principalId: authorInput.principalId } : {}),
          },
          callerPrincipal()
        ).marker;
        const result = await describeDoc(resolved.value, describeReq.value, {
          workspaceId: ws,
          ...(deps.workspaceMap !== undefined ? { store: deps.workspaceMap } : {}),
          author: stamp,
        });
        if (result.ok) return { kind: "ok" as const, value: result.value };
        return { kind: "doc_error" as const, error: result.error };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          respond(200, value);
        });
      })
      .catch((err) => {
        logServerError("PUT /docs/{path}/summary", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });
  });

  return;
}

// History route: GET …/docs/{docPath}/history?pageSize&cursor
export function historyRoute(d: DocRoute): void {
  const { req, method, parsedUrl, respond, deps, callerCtx, logServerError, isResponded } = d.ctx;
  const { ws, sessionToken, segments } = d;
  if (method !== "GET") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  const docRelPath = segments.slice(0, -1).join("/");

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
      const resolved = await deps.docStores.resolve(ws, docScoped(callerCtx, docRelPath, "history"));
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;

      const result = await store.history(docRelPath, query);
      if (result.ok) {
        return { kind: "ok" as const, value: result.value };
      }
      return { kind: "doc_error" as const, error: result.error };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        respond(200, value);
      });
    })
    .catch((err) => {
      logServerError("GET /docs/{path}/history", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });

  return;
}

// Questions route (issue #250, spec D4):
//   GET …/docs/{docPath}/questions
//   → { versionId, contentHash, open, resolved, candidates, truncated }
//
// COMPOSED OVER THE READ, not over a store method. Everything this answers
// is a pure function of the bytes `store.read` already returned — the
// marker counts, the marker-stripped contentHash the read itself computed,
// and the D3 line scan — so the route needs no DocStore change.
//
// DocOp "read", deliberately NOT a new one. The capability floor is `view`,
// which `read` already carries, and both choke-point tables
// (`requiredCapabilityFor`, `isWriteClassified`) are exhaustive
// `Record<DocOp, …>` — a new op would be a two-table typecheck obligation
// buying nothing. A doc-scoped share grant therefore governs this route
// exactly as it governs reading the document, which is the intent.
export function questionsRoute(d: DocRoute): void {
  const { req, method, respond, deps, callerCtx, logServerError, isResponded } = d.ctx;
  const { ws, sessionToken, segments } = d;
  if (method !== "GET") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  const docRelPath = segments.slice(0, -1).join("/");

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
      const resolved = await deps.docStores.resolve(ws, docScoped(callerCtx, docRelPath, "read"));
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;

      const result = await store.read(docRelPath);
      // A missing document 404s exactly as the plain read does — the error
      // is the store's, passed through untouched.
      if (!result.ok) return { kind: "doc_error" as const, error: result.error };
      const value = result.value;

      // Non-text and markerless formats answer zeros rather than 400: a
      // client that renders a Needs-deciding block for every open document
      // should get an honest empty answer for a .json or a .docx, not an
      // error it has to special-case. The gate is `supportsMarkers`, NOT
      // `encoding` — a `.json` document is encoding:"text" and markerless
      // (paths.ts FORMAT_DESCRIPTORS), so gating on encoding would run the
      // prose detector over a data file.
      const emptyFor = (versionId: string, contentHash: string): DocQuestions => ({
        versionId,
        contentHash,
        open: 0,
        resolved: 0,
        candidates: [],
        truncated: false,
      });
      if (value.encoding === "binary") {
        return { kind: "ok" as const, value: emptyFor(value.versionId, value.contentHash) };
      }
      if (!supportsMarkers(docFormatForPath(docRelPath))) {
        return { kind: "ok" as const, value: emptyFor(value.versionId, value.contentHash) };
      }

      let open = 0;
      let resolvedCount = 0;
      // Anchors of EVERY question marker, open or resolved — spec D3:
      // "tracked once is tracked". Splitting this by status would make a
      // resolved question's sentence pop back up as an untracked candidate.
      // `Annotation.anchor` is an optional STRING (the quoted passage), so
      // a marker without one contributes nothing to the de-dup set.
      const existingAnchors: string[] = [];
      for (const marker of value.markers) {
        if (marker.type !== "question") continue;
        // `status` is REQUIRED on Annotation (markers/types.ts:73 — parse
        // defaults it to "open"), so this two-way split is total and
        // agrees with the `?type=question&status=open` marker query.
        if (marker.status === "resolved") resolvedCount += 1;
        else open += 1;
        if (marker.anchor !== undefined) existingAnchors.push(marker.anchor);
      }

      // The RAW, marker-inclusive content: the detector strips markers
      // itself and maps its offsets back to these coordinates. Candidates
      // are passed through unmodified — their `spliceByteOffset` is a
      // JS-string index (the whole marker stack's shared misnomer), so
      // re-encoding it here would break the anchor a Track-as-question
      // POST sends straight back.
      const detected = detectEmbeddedQuestions(value.content, { existingAnchors });
      const body: DocQuestions = {
        versionId: value.versionId,
        contentHash: value.contentHash,
        open,
        resolved: resolvedCount,
        candidates: detected.candidates,
        truncated: detected.truncated,
      };
      return { kind: "ok" as const, value: body };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        increment("docs.questions");
        respond(200, value);
      });
    })
    .catch((err) => {
      logServerError("GET /docs/{path}/questions", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });

  return;
}

// Rollback route: POST …/docs/{docPath}/rollback { versionId }
/**
 * Issue #1648 (specs/document-delete-design.md D13, §4.2):
 * `POST …/docs/{path}/restore`, no body. Dispatched only with the switch on
 * (`deps.documentDelete`) and only for POST, beside `rollback`: off, the
 * request takes the read / write core's path exactly as before the build.
 * The resolve is rated for `restore` (Edit on the whole workspace, D2-D4), and
 * only such a store carries `restoreDeleted` (`shapeDeleteSurface`); a store
 * without it is `not_found`, the answer for a path with no delete to undo.
 */
export function restoreRoute(d: DocRoute): void {
  const { req, respond, deps, callerCtx, logServerError, isResponded } = d.ctx;
  const { ws, sessionToken, segments } = d;
  const docRelPath = segments.slice(0, -1).join("/");
  req.on("error", () => {
    if (!isResponded()) {
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    }
  });
  // The route takes no body: whatever was sent is drained, never read.
  req.resume();

  deps.authorize(
    { sessionToken, targetWorkspaceId: ws, action: "commit" },
    async () => {
      const resolved = await deps.docStores.resolve(ws, docScoped(callerCtx, docRelPath, "restore"));
      if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
      const store = resolved.value;
      if (store.restoreDeleted === undefined) return { kind: "doc_error" as const, error: { code: "not_found" as const } };
      const result = await store.restoreDeleted(docRelPath);
      if (result.ok) return { kind: "ok" as const, value: result.value };
      return { kind: "doc_error" as const, error: result.error };
    }
  )
    .then((outcome) => {
      finishOutcome(outcome, respond, (value) => {
        increment("docs.restore_route");
        respond(200, { versionId: value.versionId, path: value.path, restoredFrom: value.restoredFrom });
      });
    })
    .catch((err) => {
      logServerError("POST /docs/{path}/restore", ws, err);
      increment("daemon.server_error");
      respond(500, errorEnvelope("server_error").body);
    });
}

export function rollbackRoute(d: DocRoute): void {
  const { req, method, respond, deps, callerCtx, logServerError } = d.ctx;
  const { ws, sessionToken, segments } = d;
  if (method !== "POST") {
    respond(405, { error: "method_not_allowed" });
    return;
  }
  const docRelPath = segments.slice(0, -1).join("/");

  withJsonBody(req, respond, deps.maxDocumentBytes, (body) => {
    const parsed = tryParseRollbackBody(body);
    if (!parsed.ok) {
      respond(400, errorEnvelope("bad_request").body);
      return;
    }
    const rollbackBody = parsed.value;

    deps.authorize(
      { sessionToken, targetWorkspaceId: ws, action: "commit" },
      async () => {
        const resolved = await deps.docStores.resolve(ws, docScoped(callerCtx, docRelPath, "rollback"));
        if (!resolved.ok) return { kind: "doc_error" as const, error: resolved.error };
        const store = resolved.value;

        const result = await store.rollback(docRelPath, rollbackBody.versionId);
        if (result.ok) {
          return { kind: "ok" as const, value: result.value };
        }
        return { kind: "doc_error" as const, error: result.error };
      }
    )
      .then((outcome) => {
        finishOutcome(outcome, respond, (value) => {
          respond(200, value);
        });
      })
      .catch((err) => {
        logServerError("POST /docs/{path}/rollback", ws, err);
        increment("daemon.server_error");
        respond(500, errorEnvelope("server_error").body);
      });
  });

  return;
}
