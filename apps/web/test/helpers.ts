// Shared test helpers (DOM-free — safe to import from both jsdom and node tests).

import { vi } from "vitest";
import {
  classifyError,
  syncMessage,
  type Annotation,
  type DocListItem,
  type WorkspaceSummary,
} from "@draftmesh/contracts";
import type { DiscoveryProvider } from "../src/connection/discovery";

export const TOKEN = "secret-token-shh-7f3a";

export const stubProvider = (raw: unknown): DiscoveryProvider => ({ load: async () => raw });

export function infoResponse(apiVersion = "1"): Response {
  return new Response(
    JSON.stringify({ version: "0.1.0", engine: {}, apiVersion, deviceId: "device-1" }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

export function unauthorizedResponse(message?: string): Response {
  const policy = classifyError("unauthorized");
  return new Response(
    JSON.stringify({
      code: "unauthorized",
      action: policy.action,
      message: message ?? syncMessage(policy.action),
      retryable: policy.retryable,
    }),
    { status: 401, headers: { "Content-Type": "application/json" } }
  );
}

/** A WorkspaceSummary with overridable fields — defaults to a sync-off workspace. */
export function wsSummary(over?: Partial<WorkspaceSummary>): WorkspaceSummary {
  return {
    ws: "01HXXXXXXXXXXXXXXXXXXXXXXA",
    path: "/Users/maya/notes",
    state: "local_only",
    syncEnabled: false,
    availability: "available",
    preexistingGitDetected: false,
    writesNotice: "DraftMesh saves your documents as plain markdown files in this folder.",
    // Issue #257: `kind` is required on WorkspaceSummary, `null` = never chosen.
    kind: null,
    ...over,
  };
}

/**
 * 200 response for GET /v1/identity. Returns a default test principal.
 * Override fields with `over` when a specific principal is needed.
 */
export function identityResponse(over?: {
  principalId?: string;
  displayName?: string;
  email?: string | null;
  principalKind?: "user" | "service_account" | "agent";
}): Response {
  return new Response(
    JSON.stringify({
      principalId: over?.principalId ?? "p-test-abc",
      displayName: over?.displayName ?? "Test User",
      email: over?.email !== undefined ? over.email : "test@example.com",
      principalKind: over?.principalKind ?? "user",
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

/** 200 response for GET /v1/workspaces — the wire is a raw array. */
export function workspacesResponse(list: WorkspaceSummary[]): Response {
  return new Response(JSON.stringify(list), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 200 response for DELETE /v1/workspaces/{ws} (unregister) — wire is `{ ws }`. */
export function workspaceRemoveResponse(ws: string): Response {
  return new Response(JSON.stringify({ ws }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 200 response for PATCH /v1/workspaces/{ws} (sync toggle) — wire is the updated WorkspaceSummary. */
export function workspaceSyncToggleResponse(summary: WorkspaceSummary): Response {
  return new Response(JSON.stringify(summary), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * 200 response for POST /v1/workspaces/{ws}/session/sign-in (and GET
 * .../state) — the wire is a {state, syncEnabled} pair. SIMPL-1: turning a
 * workspace's sync on signs it in first, so route maps that exercise the
 * toggle need this alongside the PATCH handler.
 */
export function sessionStateResponse(
  state: "local_only" | "signing_in" | "synced" = "synced",
  syncEnabled = true
): Response {
  return new Response(JSON.stringify({ state, syncEnabled }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 200 response for one GET /v1/workspaces/{ws}/docs page. */
export function docsPageResponse(docs: DocListItem[], nextCursor: string | null): Response {
  return new Response(JSON.stringify({ docs, nextCursor }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 404 with the flat not_found envelope, built from contracts (never re-derived). */
export function notFoundResponse(message?: string): Response {
  const policy = classifyError("not_found");
  return new Response(
    JSON.stringify({
      code: "not_found",
      action: policy.action,
      message: message ?? syncMessage(policy.action),
      retryable: policy.retryable,
    }),
    { status: 404, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * Install console spies and return a checker. Call `assertNoToken()` at the
 * end of a test to assert the token never appeared in any console output.
 */
export function installConsoleTokenSpy(token: string): {
  assertNoToken(): void;
} {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) =>
    vi.spyOn(console, m)
  );
  return {
    assertNoToken(): void {
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(JSON.stringify(call)).not.toContain(token);
        }
      }
    },
  };
}

/** 200 response for GET /v1/workspaces/{ws}/docs/{path}. */
export function docReadResponse(over: {
  content?: string;
  markers?: Annotation[];
  degradedCount?: number;
  duplicateIdCount?: number;
  versionId?: string;
  contentHash?: string;
  /**
   * `x-dm-capability` — the ceiling the server authorized this read at. Absent
   * by default, which is the unrestricted (owner) shape the suites assume.
   */
  capability?: string;
  /**
   * `x-dm-role-admitted: 1` — this read was admitted by the caller's ROLE
   * (the `auditor` role, issue #285), not by a grant. The clients read it to
   * decide whether to draw a sign-off decision control, which capability alone
   * cannot answer.
   */
  roleAdmitted?: boolean;
}): Response {
  const body: Record<string, unknown> = {
    path: "plan.md",
    content: over.content ?? "",
    markers: over.markers ?? [],
    degradedCount: over.degradedCount ?? 0,
    duplicateIdCount: over.duplicateIdCount ?? 0,
    versionId: over.versionId ?? "v-abc",
    contentHash: over.contentHash ?? "sha256:default",
  };
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (over.capability !== undefined) headers["x-dm-capability"] = over.capability;
  if (over.roleAdmitted === true) headers["x-dm-role-admitted"] = "1";
  return new Response(JSON.stringify(body), { status: 200, headers });
}

/** 413 payload_too_large envelope, built from contracts (never re-derived). */
export function payloadTooLargeResponse(limitMb = 5): Response {
  const policy = classifyError("payload_too_large");
  return new Response(
    JSON.stringify({
      code: "payload_too_large",
      action: policy.action,
      message: syncMessage("too_large", { limitMb }),
      retryable: policy.retryable,
    }),
    { status: 413, headers: { "Content-Type": "application/json" } }
  );
}

/** 501 feature_unavailable envelope, built from contracts (never re-derived). */
export function featureUnavailableResponse(): Response {
  const policy = classifyError("feature_unavailable");
  return new Response(
    JSON.stringify({
      code: "feature_unavailable",
      action: policy.action,
      message: syncMessage(policy.action),
      retryable: policy.retryable,
    }),
    { status: 501, headers: { "Content-Type": "application/json" } }
  );
}

// ---------------------------------------------------------------------------
// ACCT-004 account-workspace helpers
// ---------------------------------------------------------------------------

/** 200 response for GET /v1/cloud/session. */
export function cloudSessionResponse(signedIn: boolean, host?: "local" | "cloud"): Response {
  return new Response(JSON.stringify(host !== undefined ? { signedIn, host } : { signedIn }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 200 response for GET /v1/cloud/workspaces. */
export function accountWorkspacesResponse(
  workspaces: Array<{ workspaceId: string; name: string | null; createdAt?: string; localWs: string | null }>
): Response {
  return new Response(JSON.stringify({ workspaces }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 200 response for POST /v1/workspaces/attach-cloud (ACCT-003) — WorkspaceSummary + cloudWorkspaceId. */
export function attachCloudResponse(over: {
  ws: string;
  path: string;
  cloudWorkspaceId: string;
}): Response {
  return new Response(
    JSON.stringify({
      ...wsSummary({ ws: over.ws, path: over.path, state: "synced", syncEnabled: true }),
      cloudWorkspaceId: over.cloudWorkspaceId,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

/** 409 folder_not_empty envelope, built from contracts (never re-derived). */
export function folderNotEmptyResponse(message?: string): Response {
  const policy = classifyError("folder_not_empty");
  return new Response(
    JSON.stringify({
      code: "folder_not_empty",
      action: policy.action,
      message: message ?? syncMessage(policy.action),
      retryable: policy.retryable,
    }),
    { status: 409, headers: { "Content-Type": "application/json" } }
  );
}

/** 500 server_error envelope, built from contracts (never re-derived). */
export function serverErrorResponse(): Response {
  const policy = classifyError("server_error");
  return new Response(
    JSON.stringify({
      code: "server_error",
      action: policy.action,
      message: syncMessage(policy.action),
      retryable: policy.retryable,
    }),
    { status: 500, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * 200 response for PUT /v1/workspaces/{ws}/docs/{path}. `contentHash` is
 * optional — omitted by default so existing callers keep exercising the
 * lenient "" default (older-daemon leniency); pass it to test the AC4 live
 * gap fix (save response carries the daemon-computed hash of the new content).
 */
export function docSaveResponse(versionId = "v-next", contentHash?: string): Response {
  const body: Record<string, string> = { versionId };
  if (contentHash !== undefined) body["contentHash"] = contentHash;
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 412 precondition_failed envelope, built from contracts (never re-derived). */
export function staleResponse(message?: string): Response {
  const policy = classifyError("precondition_failed");
  return new Response(
    JSON.stringify({
      code: "precondition_failed",
      action: policy.action,
      message: message ?? syncMessage(policy.action),
      retryable: policy.retryable,
    }),
    { status: 412, headers: { "Content-Type": "application/json" } }
  );
}

/** 400 bad_request envelope, built from contracts (never re-derived). */
export function badRequestResponse(message?: string): Response {
  const policy = classifyError("bad_request");
  return new Response(
    JSON.stringify({
      code: "bad_request",
      action: policy.action,
      message: message ?? syncMessage(policy.action),
      retryable: policy.retryable,
    }),
    { status: 400, headers: { "Content-Type": "application/json" } }
  );
}

/**
 * FG-002: a write rejected because the base version is missing/stale. A
 * permanent contract violation (non-retryable, re-pull action) — NOT a
 * transient "saved locally" outage.
 */
export function baseRequiredResponse(message?: string): Response {
  const policy = classifyError("base_required");
  return new Response(
    JSON.stringify({
      code: "base_required",
      action: policy.action,
      message: message ?? syncMessage(policy.action),
      retryable: policy.retryable,
    }),
    { status: 400, headers: { "Content-Type": "application/json" } }
  );
}

/** A default valid comment Annotation with overridable fields. */
export function marker(over?: Partial<Annotation>): Annotation {
  return {
    type: "comment",
    id: "c-1",
    author: "alice",
    status: "open",
    replies: [],
    payload: { text: "hello" },
    spliceByteOffset: 10,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// WEB-005 history + rollback helpers
// ---------------------------------------------------------------------------

/** 200 response for GET .../history. */
export function historyPageResponse(
  items: Array<{
    versionId: string;
    when: string;
    whatChanged: string;
    principal?: string;
    /** The host's text-change flag (#740 D2): a list numbers only when every item carries it. */
    textChange?: boolean;
  }>,
  nextCursor: string | null
): Response {
  // Default principal when omitted so tests that don't care about by-whom
  // still produce wire-valid items.
  const wireItems = items.map((item) => ({
    ...item,
    principal: item.principal ?? "Maya",
  }));
  return new Response(
    JSON.stringify({ items: wireItems, hasMore: nextCursor !== null, nextCursor }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

/** 200 response for GET .../versions/{versionId} — prior-version content. */
export function versionContentResponse(content: string): Response {
  return new Response(JSON.stringify({ content }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** 200 response for POST .../rollback — kind: "restored". */
export function rollbackRestoredResponse(newVersionId: string): Response {
  return new Response(
    JSON.stringify({
      kind: "restored",
      version: { versionId: newVersionId, changedPaths: ["plan.md"] },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

/** 200 response for POST .../rollback — kind: "noop" (already-current). */
export function rollbackNoopResponse(): Response {
  return new Response(JSON.stringify({ kind: "noop" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Alias for notFoundResponse — a 404 on rollback means the versionId is stale.
 * Kept as a named alias so test intent is clear.
 */
export function staleVersionResponse(message?: string): Response {
  return notFoundResponse(message);
}

/**
 * Keyset-paginating stub daemon for a document's history. Cursors are minted
 * server-side as opaque strings and tracked in a map — a request carrying a
 * cursor the server never issued gets a 400, exactly like the real daemon.
 */
export function pagedHistoryDaemon(
  versions: Array<{ versionId: string; when: string; whatChanged: string }>,
  pageSize: number
): {
  request: ReturnType<typeof vi.fn<(path: string, init?: RequestInit) => Promise<Response>>>;
  issuedCursors: string[];
} {
  const cursorToStart = new Map<string, number>();
  const issuedCursors: string[] = [];
  let minted = 0;
  const request = vi.fn(async (path: string) => {
    const url = new URL(`http://127.0.0.1${path}`);
    const cursor = url.searchParams.get("cursor");
    const start = cursor === null ? 0 : cursorToStart.get(cursor);
    if (start === undefined) {
      // Forged/unknown cursor — the daemon would reject it as bad_request.
      return badRequestResponse("unknown cursor");
    }
    const page = versions.slice(start, start + pageSize);
    const end = start + pageSize;
    let nextCursor: string | null = null;
    if (end < versions.length) {
      minted += 1;
      nextCursor = `history-srv-opaque-${minted}`;
      cursorToStart.set(nextCursor, end);
      issuedCursors.push(nextCursor);
    }
    return historyPageResponse(page, nextCursor);
  });
  return { request, issuedCursors };
}

// ---------------------------------------------------------------------------
// WEB-006 marker-write helpers
// ---------------------------------------------------------------------------

/**
 * 200 response for POST /v1/workspaces/{ws}/docs/{path}/markers.
 * Mirror of docSaveResponse but for marker adds.
 */
export function markerAddResponse(m: Annotation, versionId = "V1"): Response {
  return new Response(JSON.stringify({ marker: m, versionId }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * 200 response for PATCH /v1/workspaces/{ws}/docs/{path}/markers/{id}.
 * Mirror of markerAddResponse for reply/resolve ops.
 */
export function markerPatchResponse(m: Annotation, versionId: string): Response {
  return new Response(JSON.stringify({ marker: m, versionId }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * P1-4/P1-5: 200 response for an accept/reject decision PATCH. Unlike
 * `markerPatchResponse`, there is NO `marker` field — the daemon applies the
 * byte edit and removes the marker in the same commit.
 */
export function decisionResponse(versionId: string, content: string): Response {
  return new Response(JSON.stringify({ versionId, content }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * P1-4/P1-5: 409 suggestion_orphaned envelope, built from contracts (never
 * re-derived) — accept rejected because the suggestion's anchor is gone.
 */
export function suggestionOrphanedResponse(message?: string): Response {
  const policy = classifyError("suggestion_orphaned");
  return new Response(
    JSON.stringify({
      code: "suggestion_orphaned",
      action: policy.action,
      message: message ?? syncMessage(policy.action),
      retryable: policy.retryable,
    }),
    { status: 409, headers: { "Content-Type": "application/json" } }
  );
}

// Import expect lazily so this module stays importable without vitest globals.
import { expect } from "vitest";
