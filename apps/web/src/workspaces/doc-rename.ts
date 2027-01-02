// Document rename, client half (issue #1734, specs/document-rename-design.md
// §3 and §4).
//
// The host has renamed documents since the local era:
// `POST /v1/workspaces/{ws}/rename` with `{from, to, baseVersionId}` moves the
// file as one version and rewrites confident relative links in the documents
// that point at it, answering `{versionId, updated[], skipped[]}`. Rename is
// judged against the WHOLE tree (`expectedHead`): any commit in the workspace
// since the base refuses it 412, and the host never re-runs it. So the base
// is read fresh right before the send, and a 412 is re-read and re-sent
// exactly once (D6).
//
// Rename in place (D2): the folder and the extension stay; only the name
// changes. The copy is the spec's, shared with the phone sheet.

import type { DaemonRequest } from "../connection/connection-store";
import { CANT_REACH_COPY, envelopeSentence, fileNameOf, folderOfPath, send } from "./doc-delete";
import type { ListFailure } from "./list-failure";

// ---------------------------------------------------------------------------
// Paths and names
// ---------------------------------------------------------------------------

/** `POST /v1/workspaces/{ws}/rename`: both paths travel in the body. */
export function renamePath(ws: string): string {
  return `/v1/workspaces/${encodeURIComponent(ws)}/rename`;
}

/** The file name's extension with its dot (".md"), "" when it has none. A leading dot is not one. */
export function extensionOf(path: string): string {
  const name = fileNameOf(path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

/** The file name without its extension: what the Name field holds. */
export function stemOf(path: string): string {
  const name = fileNameOf(path);
  const ext = extensionOf(path);
  return ext === "" ? name : name.slice(0, name.length - ext.length);
}

export const RENAME_EMPTY_COPY = "Enter a name.";
export const RENAME_SLASH_COPY = "Use a name without slashes.";

/** D2: the typed name's own refusal, or null when it can be sent. */
export function validateRenameName(stem: string): string | null {
  const name = stem.trim();
  if (name === "" || name === "." || name === "..") return RENAME_EMPTY_COPY;
  if (name.includes("/") || name.includes("\\")) return RENAME_SLASH_COPY;
  return null;
}

/** The typed name as a stem: trimmed, with ONE typed trailing copy of the source's extension dropped (any case). */
export function typedStem(fromPath: string, typedName: string): string {
  const name = typedName.trim();
  const ext = extensionOf(fromPath);
  if (ext !== "" && name.toLowerCase().endsWith(ext.toLowerCase())) {
    return name.slice(0, name.length - ext.length).trim();
  }
  return name;
}

/** D2 over what was typed: the refusal for the name it becomes, or null. */
export function renameNameError(fromPath: string, typedName: string): string | null {
  return validateRenameName(typedStem(fromPath, typedName));
}

/** The new path: the same folder, the typed name, the SOURCE's extension. */
export function renameTarget(fromPath: string, typedName: string): string {
  const folder = folderOfPath(fromPath);
  const name = `${typedStem(fromPath, typedName)}${extensionOf(fromPath)}`;
  return folder === "" ? name : `${folder}/${name}`;
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

export type RenameBaseResult = { ok: true; versionId: string } | { ok: false; failure: ListFailure };

function encodeDocPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

/**
 * The fresh base: a read of the document being renamed. Its `versionId` is
 * the workspace-global head, which is what the whole-tree gate judges. Not a
 * person opening the document, so no `x-dm-doc-open`.
 */
export async function readRenameBase(request: DaemonRequest, ws: string, path: string): Promise<RenameBaseResult> {
  const sent = await send(request, `/v1/workspaces/${encodeURIComponent(ws)}/docs/${encodeDocPath(path)}`, {
    cache: "no-store",
  });
  if (!sent.ok) return sent;
  const body = sent.body;
  if (body === null || typeof body !== "object") return { ok: false, failure: { kind: "malformed-response" } };
  const versionId = (body as Record<string, unknown>)["versionId"];
  if (typeof versionId !== "string" || versionId === "") {
    return { ok: false, failure: { kind: "malformed-response" } };
  }
  return { ok: true, versionId };
}

export interface RenamedDoc {
  from: string;
  to: string;
  /** The rename's own version. */
  versionId: string;
  /** The documents whose links were rewritten. */
  updated: string[];
  skipped: { path: string; reason: string }[];
}

function isStale(failure: ListFailure): boolean {
  return failure.kind === "envelope" && failure.envelope.code === "precondition_failed";
}

async function sendRename(
  request: DaemonRequest,
  ws: string,
  from: string,
  to: string,
  baseVersionId: string
): Promise<{ ok: true; value: RenamedDoc } | { ok: false; failure: ListFailure }> {
  const sent = await send(request, renamePath(ws), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ from, to, baseVersionId }),
  });
  if (!sent.ok) return sent;
  const rec = (sent.body !== null && typeof sent.body === "object" ? sent.body : {}) as Record<string, unknown>;
  const updated = Array.isArray(rec["updated"])
    ? rec["updated"].filter((p): p is string => typeof p === "string")
    : [];
  const skipped: RenamedDoc["skipped"] = [];
  if (Array.isArray(rec["skipped"])) {
    for (const raw of rec["skipped"]) {
      if (raw === null || typeof raw !== "object") continue;
      const s = raw as Record<string, unknown>;
      if (typeof s["path"] !== "string") continue;
      skipped.push({ path: s["path"], reason: typeof s["reason"] === "string" ? s["reason"] : "" });
    }
  }
  return {
    ok: true,
    value: { from, to, versionId: typeof rec["versionId"] === "string" ? rec["versionId"] : "", updated, skipped },
  };
}

/**
 * D6: read a fresh base, send; on a 412 read again and send once more. A
 * second 412 is the answer. Nothing else is retried.
 */
export async function renameDocument(
  request: DaemonRequest,
  ws: string,
  from: string,
  to: string,
  readBase: () => Promise<RenameBaseResult>
): Promise<{ ok: true; value: RenamedDoc } | { ok: false; failure: ListFailure }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const base = await readBase();
    if (!base.ok) return base;
    const result = await sendRename(request, ws, from, to, base.versionId);
    if (result.ok || !isStale(result.failure) || attempt === 1) return result;
  }
  // Unreachable: the loop returns on its second pass.
  return { ok: false, failure: { kind: "unreachable" } };
}

// ---------------------------------------------------------------------------
// Copy (spec §4 — the same words on desktop and phone)
// ---------------------------------------------------------------------------

export function renameDialogTitle(path: string): string {
  return `Rename "${fileNameOf(path)}"`;
}

export const RENAME_LINKS_COPY = "Links to it from other documents in this workspace are updated.";
export const RENAME_SHARES_COPY =
  "Shares and guest links stay with the old name: anyone it was shared with stops opening it until it is shared again.";
export const RENAME_UNSAVED_COPY = "Your latest changes aren't saved yet. Try again in a moment.";
export const RENAME_STALE_COPY = "Something in this workspace changed while you were renaming. Try again.";
export const RENAME_GONE_COPY = "This document was moved or deleted. Close this and look for it in Files.";
export { CANT_REACH_COPY };

export function renameExistsCopy(to: string): string {
  return `A document named ${fileNameOf(to)} already exists here, or that name can't be used.`;
}

/** The sentence for a refused or failed rename (spec §4's table). */
export function renameFailureMessage(failure: ListFailure, to: string): string {
  if (failure.kind !== "envelope") return CANT_REACH_COPY;
  switch (failure.envelope.code) {
    case "precondition_failed":
      return RENAME_STALE_COPY;
    case "bad_request":
      return renameExistsCopy(to);
    case "not_found":
      return RENAME_GONE_COPY;
    default:
      // path_refused carries the host's detail sentence; a 403 its reason's.
      return envelopeSentence(failure);
  }
}

/** The path a document has after moving into `folder` ("" is the top level). */
export function movedPath(from: string, folder: string): string {
  return folder === "" ? fileNameOf(from) : `${folder}/${fileNameOf(from)}`;
}

/** "Moved plan.md to specs." and, when links moved, how many documents. */
export function movedToast(from: string, to: string, updatedCount: number): string {
  const folder = folderOfPath(to);
  const head = `Moved ${fileNameOf(from)} to ${folder === "" ? "the top level" : folder}.`;
  return updatedCount <= 0 ? head : `${head} ${linksUpdated(updatedCount)}`;
}

function linksUpdated(count: number): string {
  return count === 1 ? "Links in 1 document were updated." : `Links in ${count} documents were updated.`;
}

/** D7: "Renamed plan.md to roadmap.md." and, when links moved, how many documents. */
export function renamedToast(from: string, to: string, updatedCount: number): string {
  const head = `Renamed ${fileNameOf(from)} to ${fileNameOf(to)}.`;
  return updatedCount <= 0 ? head : `${head} ${linksUpdated(updatedCount)}`;
}
