// Cloud-host workspace creation + seeding (ADR-018).
//
// Two calls, both plain request wrappers — deliberately NOT a subscribable
// store: the only consumer is the picker modal's "New workspace" form, which
// owns its own progress/failure state for the duration of one submit.
//
//   create(name, originPath?) → POST /v1/workspaces { name, originPath? }
//     The cloud host's create-empty route (the daemon's register-a-folder POST
//     shares the URL but takes `{ path }` — see workspaces-store.register).
//     The 200 body is a WorkspaceSummary, parsed through the LIST parser on a
//     one-element array so the single-row shape can never drift from the list's.
//
//   uploadDoc(ws, path, content) → PUT /v1/workspaces/{ws}/docs/{path}
//     with `{ content, baseVersionId: "" }`. The empty base is the wire's
//     create-a-new-doc token (backend-doc-store: `!exists && baseVersionId === ""`
//     commits a create; an existing doc with an empty base is a conflict).
//     Deliberately NOT routed through docSaveStore: that store dedups
//     concurrent saves into one in-flight promise and coalesces queued bytes
//     into a single follow-up, so an N-file upload would collapse to two
//     writes — and it is bound to the *active document's* state machine, which
//     the shell's autosave UI reads.
//
// Failure classification is workspaces-store's, verbatim: a validated envelope
// is carried through (the modal renders its message verbatim), everything else
// (transport, timeout, unparseable body, malformed 200) collapses to
// unreachable. Neither call ever rejects.

import { isErrorEnvelope, type WorkspaceKind, type WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { docSavePath, parseSaveBody } from "./doc-save-store";
import type { ListFailure } from "./list-failure";
import { parseWorkspaceList } from "./workspaces-store";

/** Result of create(name, originPath?) — never rejects. */
export type CreateWorkspaceResult =
  | { ok: true; workspace: WorkspaceSummary }
  | { ok: false; failure: ListFailure };

/** Result of uploadDoc(ws, path, content) — never rejects. */
export type UploadDocResult = { ok: true; versionId: string } | { ok: false; failure: ListFailure };

/**
 * Issue #257: the kind the new workspace is created AS. Optional and omitted
 * from the body when absent — a host that predates kinds rejects nothing it
 * never sees. A THIRD argument rather than a widened positional list, so the
 * existing `create(name, originPath)` call shape is untouched.
 */
export interface CreateWorkspaceOptions {
  kind?: WorkspaceKind;
  /**
   * A named datastore's id (Settings → Storage). Sent as `datastore` only when
   * set and not the built-in "default": absent is the server's default store.
   */
  datastore?: string;
}

export interface CloudWorkspaceCreator {
  /**
   * Create an empty, owned workspace in the account. `originPath` is the
   * user's own hint for where the workspace should land on their machine; it
   * is omitted from the body entirely when undefined (the route rejects a
   * blank string).
   */
  create(
    name: string,
    originPath?: string,
    options?: CreateWorkspaceOptions
  ): Promise<CreateWorkspaceResult>;
  /**
   * Seed one document into a freshly created workspace. `path` is the
   * workspace-relative document path (no leading slash).
   */
  uploadDoc(ws: string, path: string, content: string): Promise<UploadDocResult>;
}

export interface CloudWorkspaceCreatorDeps {
  request: DaemonRequest;
  /** Abort each call after this many ms (default 15000 — uploads carry bodies). */
  timeoutMs?: number;
}

export function createCloudWorkspaceCreator(
  deps: CloudWorkspaceCreatorDeps
): CloudWorkspaceCreator {
  const timeoutMs = deps.timeoutMs ?? 15000;

  /**
   * Issue one request and hand back the response plus its parsed body, or a
   * classified failure. `null` body (unparseable) is a legitimate success
   * value here — each caller decides whether it can use it.
   */
  async function send(
    path: string,
    init: { method: string; body: string }
  ): Promise<{ ok: true; res: Response; body: unknown } | { ok: false; failure: ListFailure }> {
    const controller = new AbortController();
    // The timer stays armed until the body is fully consumed, so an abort
    // mid-body still routes to the unreachable path.
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(path, {
        method: init.method,
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: init.body,
      });
    } catch {
      clearTimeout(timer);
      return { ok: false, failure: { kind: "unreachable" } };
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      if (isErrorEnvelope(body)) {
        return { ok: false, failure: { kind: "envelope", envelope: body } };
      }
      return { ok: false, failure: { kind: "unreachable" } };
    }
    return { ok: true, res, body };
  }

  async function create(
    name: string,
    originPath?: string,
    options?: CreateWorkspaceOptions
  ): Promise<CreateWorkspaceResult> {
    const payload: {
      name: string;
      originPath?: string;
      kind?: WorkspaceKind;
      datastore?: string;
    } = { name };
    if (originPath !== undefined) payload.originPath = originPath;
    // Issue #257: absent, never null — an omitted kind is "never chosen".
    if (options?.kind !== undefined) payload.kind = options.kind;
    const datastore = options?.datastore;
    if (datastore !== undefined && datastore !== "" && datastore !== "default") payload.datastore = datastore;

    let sent: Awaited<ReturnType<typeof send>>;
    try {
      sent = await send("/v1/workspaces", { method: "POST", body: JSON.stringify(payload) });
    } catch {
      // send() is written to never throw; last-resort net.
      return { ok: false, failure: { kind: "unreachable" } };
    }
    if (!sent.ok) return { ok: false, failure: sent.failure };

    // Validate-then-use, reusing the list parser on a one-element array.
    const parsed = parseWorkspaceList([sent.body]);
    const workspace = parsed?.[0];
    if (workspace === undefined) {
      return { ok: false, failure: { kind: "malformed-response" } };
    }
    return { ok: true, workspace };
  }

  async function uploadDoc(ws: string, path: string, content: string): Promise<UploadDocResult> {
    let sent: Awaited<ReturnType<typeof send>>;
    try {
      sent = await send(docSavePath(ws, path), {
        method: "PUT",
        body: JSON.stringify({ content, baseVersionId: "" }),
      });
    } catch {
      // send() is written to never throw; last-resort net.
      return { ok: false, failure: { kind: "unreachable" } };
    }
    if (!sent.ok) return { ok: false, failure: sent.failure };
    const saved = parseSaveBody(sent.body);
    if (saved === null) return { ok: false, failure: { kind: "malformed-response" } };
    return { ok: true, versionId: saved.versionId };
  }

  return { create, uploadDoc };
}
