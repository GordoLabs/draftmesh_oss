// Workspace zip export from the web app (issues #1579 / #1580, web half).
//
// EXPORT — `GET /v1/workspaces/{ws}/export?format=zip[&versionId=]` answers a
// zip of the workspace's real files, every comment, suggestion and sign-off
// still in the bytes (ADR-040: export is how a workspace leaves the service).
// The bytes are fetched through the `DaemonRequest` closure, which carries the
// session, and handed to the browser as a short-lived object URL: the same
// plumbing as the skill export (`skill-actions.ts`).
//
// WHO MAY EXPORT is the host's rule: the `export` action, which owners and
// editors hold (a policy file may narrow it). It is mirrored here only to
// decide whether the control is offered (`canExportWorkspace`). The host stays
// the authority: a refusal it answers anyway is shown in its own words, never
// swallowed.

import { isErrorEnvelope, type WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { skillExportFilename } from "./skill-actions";

/** The control's label, shared by the landing button and the command palette. */
export const EXPORT_WORKSPACE_LABEL = "Export workspace (.zip)";

export function workspaceZipExportPath(ws: string, versionId?: string): string {
  const version = versionId === undefined || versionId === "" ? "" : `&versionId=${encodeURIComponent(versionId)}`;
  return `/v1/workspaces/${encodeURIComponent(ws)}/export?format=zip${version}`;
}

/**
 * Is the export control offered on this workspace? The client offers it on a
 * workspace the caller owns; the host decides the `export` action itself and
 * answers any refusal in its own words. No row yet reads as "no".
 *
 * The second parameter is ignored. It stays only until its last legacy caller
 * is deleted.
 */
export function canExportWorkspace(
  summary: Pick<WorkspaceSummary, "access"> | undefined | null,
  _legacyOptions?: unknown
): boolean {
  return summary?.access === "owner";
}

/** Hand `blob` to the browser as a download: object URL, anchor click, revoke. */
function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
    }
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
}

/**
 * The host's refusal in its own words. A limit refusal (`payload_too_large`)
 * carries the sentence that names the limit in `detail`, beside a generic
 * message written for a single document, so the detail is what is shown; any
 * other `detail` string is appended, as the CLI does.
 */
function refusalText(body: unknown, status: number): string {
  if (!isErrorEnvelope(body)) return `Export failed (${status}).`;
  const detail = (body as { detail?: unknown }).detail;
  const detailText = typeof detail === "string" ? detail.trim() : "";
  if (body.code === "payload_too_large" && detailText !== "") return detailText;
  if (body.message === "") return detailText !== "" ? detailText : `Export failed (${status}).`;
  return detailText !== "" ? `${body.message} ${detailText}` : body.message;
}

export type WorkspaceExportOutcome = { ok: true; filename: string } | { ok: false; message: string };

/**
 * Fetch the zip and hand it to the browser. Never rejects: a refusal comes
 * back as the host's own sentence (`export_owner_only` names the owner rule,
 * an export limit names the limit), a failure without an envelope as the
 * status.
 */
export async function downloadWorkspaceExport(
  request: DaemonRequest,
  ws: string,
  fallbackName: string,
  versionId?: string
): Promise<WorkspaceExportOutcome> {
  let res: Response;
  try {
    res = await request(workspaceZipExportPath(ws, versionId), { cache: "no-store" });
  } catch {
    return { ok: false, message: "Export failed — couldn't reach DraftMesh." };
  }
  if (!res.ok) {
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { ok: false, message: refusalText(body, res.status) };
  }
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch {
    return { ok: false, message: "Export failed — couldn't read the file." };
  }
  const base = fallbackName.trim() === "" ? "workspace" : fallbackName;
  const filename = skillExportFilename(res, base);
  downloadBlob(blob, filename);
  return { ok: true, filename };
}
