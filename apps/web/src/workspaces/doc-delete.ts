// Document delete and restore, client half (issue #1648,
// specs/document-delete-design.md §4 and §7; units U6 and U7).
//
// THE SWITCH. The host builds this dark behind DRAFTMESH_DOCUMENT_DELETE
// (spec D22). A host with the switch on says so on the workspace listing the
// shell already fetches at mount: each row carries `deletedFiles` for a caller
// allowed to read that workspace's deleted files, `"restore"` for one who may
// delete and restore there and `"view"` for one who may only read them (an
// auditor). No field means none of this is offered there: a host without
// document delete, or a caller outside the deleted-file set. Nothing is
// remembered between sessions, so it follows the account, the workspace and
// the host's switch as the listing reports them. Nothing here probes.
//
// `x-dm-delete-allowed` on a document read is a different, narrower fact: the
// host's advisory "this caller may delete THIS document". It can show Delete
// on that document; it never stands in for the listing.
//
// Everything else is one request per act, each answering a classified outcome
// (the house `ListFailure`), and the copy the spec fixes for each refusal.

import { isErrorEnvelope, type WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { historyPath } from "./doc-history-store";
import { parseHistoryPurged } from "./history-rows";
import type { ListFailure } from "./list-failure";

// ---------------------------------------------------------------------------
// The switch, per workspace, from the listing
// ---------------------------------------------------------------------------

/** What the caller may do with a workspace's deleted files; null: nothing is offered. */
export type DeletedFilesAuthority = "restore" | "view" | null;

/** The listing row's answer. An unknown row (list still loading) offers nothing. */
export function deletedFilesAuthority(
  summary: Pick<WorkspaceSummary, "deletedFiles"> | null | undefined
): DeletedFilesAuthority {
  const value = summary?.deletedFiles;
  return value === "restore" || value === "view" ? value : null;
}

/** Validate-then-use parse of the wire field; anything else is absent. */
export function parseDeletedFilesField(raw: unknown): "restore" | "view" | undefined {
  return raw === "restore" || raw === "view" ? raw : undefined;
}

/**
 * The advisory per-document delete fact off a document read's response.
 * Missing, malformed and old-host headers are false.
 */
export function readDeleteAllowedHeader(res: Response): boolean {
  try {
    return res.headers?.get?.("x-dm-delete-allowed") === "1";
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

function encodeDocPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function docPath(ws: string, path: string): string {
  return `/v1/workspaces/${encodeURIComponent(ws)}/docs/${encodeDocPath(path)}`;
}

/** `DELETE …/docs/{path}?baseVersionId=` — the base rides the query (§4.1). */
export function deleteDocPath(ws: string, path: string, baseVersionId: string): string {
  return `${docPath(ws, path)}?baseVersionId=${encodeURIComponent(baseVersionId)}`;
}

export function restoreDocPath(ws: string, path: string): string {
  return `${docPath(ws, path)}/restore`;
}

export function deletedListPath(ws: string, cursor: string | null): string {
  const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  return `/v1/workspaces/${encodeURIComponent(ws)}/deleted${query}`;
}

/** The file's own name: the last path segment. */
export function fileNameOf(path: string): string {
  return path.split("/").pop() ?? path;
}

/** The folder a path sits in, "" at the workspace root. */
export function folderOfPath(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut);
}

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

const TIMEOUT_MS = 15000;
export type Sent = { ok: true; body: unknown } | { ok: false; failure: ListFailure };

/** One request, its answer classified as a `ListFailure` (shared with rename, #1734). */
export async function send(
  request: DaemonRequest,
  path: string,
  init: { method?: string; cache?: RequestCache; body?: string; headers?: Record<string, string> } = {},
  timeoutMs: number = TIMEOUT_MS
): Promise<Sent> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res: Response;
  try {
    res = await request(path, { ...init, signal: controller.signal });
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
    return isErrorEnvelope(body)
      ? { ok: false, failure: { kind: "envelope", envelope: body } }
      : { ok: false, failure: { kind: "unreachable" } };
  }
  return { ok: true, body };
}

/** What the confirmation counts (spec §7): only what leaves someone's inbox. */
export interface DeleteMarkerCounts {
  comments: number;
  questions: number;
  suggestions: number;
  signoffRequests: number;
}

export interface DeleteBase {
  /** The version the delete is sent against. */
  versionId: string;
  counts: DeleteMarkerCounts;
}

export function countOpenMarkers(markers: readonly { type: string; status: string }[]): DeleteMarkerCounts {
  const counts: DeleteMarkerCounts = { comments: 0, questions: 0, suggestions: 0, signoffRequests: 0 };
  for (const marker of markers) {
    if (marker.status !== "open") continue;
    if (marker.type === "comment") counts.comments += 1;
    else if (marker.type === "question") counts.questions += 1;
    else if (marker.type === "suggestion") counts.suggestions += 1;
    else if (marker.type === "approval_request") counts.signoffRequests += 1;
  }
  return counts;
}

/**
 * The confirmation's fresh read (spec §7): the base version, and the open
 * markers to count. A binary document's envelope carries a version and no
 * markers. This read is not a person opening the document, so it carries no
 * `x-dm-doc-open`.
 */
export async function readDeleteBase(
  request: DaemonRequest,
  ws: string,
  path: string
): Promise<{ ok: true; value: DeleteBase } | { ok: false; failure: ListFailure }> {
  const sent = await send(request, docPath(ws, path), { cache: "no-store" });
  if (!sent.ok) return sent;
  const body = sent.body;
  if (body === null || typeof body !== "object") return { ok: false, failure: { kind: "malformed-response" } };
  const rec = body as Record<string, unknown>;
  const versionId = rec["versionId"];
  if (typeof versionId !== "string" || versionId === "") {
    return { ok: false, failure: { kind: "malformed-response" } };
  }
  // Counted off the wire shape directly (type + status): a marker this build
  // cannot fully parse still leaves an inbox when the document goes.
  const markers: { type: string; status: string }[] = [];
  const rawMarkers = rec["markers"];
  if (Array.isArray(rawMarkers)) {
    for (const raw of rawMarkers) {
      if (raw === null || typeof raw !== "object") continue;
      const m = raw as Record<string, unknown>;
      if (typeof m["type"] !== "string") continue;
      markers.push({ type: m["type"], status: typeof m["status"] === "string" ? m["status"] : "open" });
    }
  }
  return { ok: true, value: { versionId, counts: countOpenMarkers(markers) } };
}

export interface DeletedDoc {
  path: string;
  /** The delete's own version. */
  versionId: string;
  lastVersionId: string;
}

export async function deleteDocument(
  request: DaemonRequest,
  ws: string,
  path: string,
  baseVersionId: string
): Promise<{ ok: true; value: DeletedDoc } | { ok: false; failure: ListFailure }> {
  const sent = await send(request, deleteDocPath(ws, path, baseVersionId), { method: "DELETE" });
  if (!sent.ok) return sent;
  const rec = (sent.body ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    value: {
      path: typeof rec["path"] === "string" ? rec["path"] : path,
      versionId: typeof rec["versionId"] === "string" ? rec["versionId"] : "",
      lastVersionId: typeof rec["lastVersionId"] === "string" ? rec["lastVersionId"] : "",
    },
  };
}

export async function restoreDocument(
  request: DaemonRequest,
  ws: string,
  path: string
): Promise<{ ok: true; value: { path: string; versionId: string } } | { ok: false; failure: ListFailure }> {
  const sent = await send(request, restoreDocPath(ws, path), { method: "POST" });
  if (!sent.ok) return sent;
  const rec = (sent.body ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    value: {
      path: typeof rec["path"] === "string" ? rec["path"] : path,
      versionId: typeof rec["versionId"] === "string" ? rec["versionId"] : "",
    },
  };
}

export interface DeletedFileItem {
  path: string;
  kind: "document" | "image";
  deletedAt: string;
  deletedByName: string;
  deleteVersionId: string;
  lastVersionId: string;
  /**
   * #1708 (D20): deleted before the host's history window. It cannot be
   * restored or read, so Deleted files does not list it.
   */
  outsideHistoryWindow: boolean;
}

export interface DeletedFilesPage {
  items: DeletedFileItem[];
  nextCursor: string | null;
  /** Present only when the host's history window cut the list (§4.3). */
  historyWindowStart: string | null;
}

export function parseDeletedFilesPage(raw: unknown): DeletedFilesPage | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const rawItems = rec["items"];
  if (!Array.isArray(rawItems)) return null;
  const items: DeletedFileItem[] = [];
  for (const rawItem of rawItems) {
    if (rawItem === null || typeof rawItem !== "object") return null;
    const item = rawItem as Record<string, unknown>;
    if (typeof item["path"] !== "string" || item["path"] === "") return null;
    const by = item["deletedBy"];
    const name =
      by !== null && typeof by === "object" && typeof (by as Record<string, unknown>)["name"] === "string"
        ? ((by as Record<string, unknown>)["name"] as string)
        : "";
    items.push({
      path: item["path"],
      kind: item["kind"] === "image" ? "image" : "document",
      deletedAt: typeof item["deletedAt"] === "string" ? item["deletedAt"] : "",
      deletedByName: name,
      deleteVersionId: typeof item["deleteVersionId"] === "string" ? item["deleteVersionId"] : "",
      lastVersionId: typeof item["lastVersionId"] === "string" ? item["lastVersionId"] : "",
      outsideHistoryWindow: item["outsideHistoryWindow"] === true,
    });
  }
  const nextCursor = typeof rec["nextCursor"] === "string" && rec["nextCursor"] !== "" ? rec["nextCursor"] : null;
  const historyWindowStart = typeof rec["historyWindowStart"] === "string" ? rec["historyWindowStart"] : null;
  return {
    items,
    nextCursor,
    historyWindowStart,
  };
}

export async function listDeletedFiles(
  request: DaemonRequest,
  ws: string,
  cursor: string | null
): Promise<{ ok: true; value: DeletedFilesPage } | { ok: false; failure: ListFailure }> {
  const sent = await send(request, deletedListPath(ws, cursor), { cache: "no-store" });
  if (!sent.ok) return sent;
  const page = parseDeletedFilesPage(sent.body);
  if (page === null) return { ok: false, failure: { kind: "malformed-response" } };
  return { ok: true, value: page };
}

/** History's `deleted` block (§4.4): the path has no live file and was deleted. */
export interface DeletedBlock {
  versionId: string;
  at: string;
  byName: string;
  lastVersionId: string;
}

export function parseDeletedBlock(raw: unknown): DeletedBlock | null {
  if (raw === null || typeof raw !== "object") return null;
  const block = (raw as Record<string, unknown>)["deleted"];
  if (block === null || typeof block !== "object") return null;
  const rec = block as Record<string, unknown>;
  if (typeof rec["versionId"] !== "string" || typeof rec["at"] !== "string") return null;
  const by = rec["by"];
  const byName =
    by !== null && typeof by === "object" && typeof (by as Record<string, unknown>)["name"] === "string"
      ? ((by as Record<string, unknown>)["name"] as string)
      : "";
  return {
    versionId: rec["versionId"],
    at: rec["at"],
    byName,
    lastVersionId: typeof rec["lastVersionId"] === "string" ? rec["lastVersionId"] : "",
  };
}

/**
 * After a 404 on the document itself: is this path a DELETED document the
 * caller may read (spec §7, "A deleted document's page")? One History read;
 * `null` for everything else, including a failure, which keeps the existing
 * not-found state.
 */
export async function readDeletedBlock(
  request: DaemonRequest,
  ws: string,
  path: string
): Promise<DeletedBlock | null> {
  const sent = await send(request, historyPath(ws, path, null, 1), { cache: "no-store" });
  if (!sent.ok) return null;
  return parseDeletedBlock(sent.body);
}

/** Issue #1708 (specs/self-serve-purge-design.md section 4.8): the purge that erased a document. */
export interface PurgedBlock {
  at: string;
  byName: string;
  versions: number;
}

/**
 * History's answer for a path with NOTHING left but purge records: no
 * version, no `deleted` block, and a `purged` block (which the host sends
 * only to a caller who reads deleted files). The newest record, or null. A
 * path that still has a version of any kind is not "a purged document".
 */
export function parsePurgedBlock(raw: unknown): PurgedBlock | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec["items"]) || rec["items"].length > 0) return null;
  if (rec["deleted"] !== undefined && rec["deleted"] !== null) return null;
  const [newest] = parseHistoryPurged(rec["purged"]);
  if (newest === undefined) return null;
  return { at: newest.at, byName: newest.by.name, versions: newest.versions };
}

/** What a `not_found` document turns out to be, for a caller who reads deleted files. */
export type DocumentFate = { kind: "deleted"; block: DeletedBlock } | { kind: "purged"; block: PurgedBlock } | null;

/**
 * As `readDeletedBlock`, and from the same ONE History read: a deleted
 * document, a fully purged one (#1708), or null for everything else,
 * including a failure, which keeps the existing not-found state.
 */
export async function readDocumentFate(request: DaemonRequest, ws: string, path: string): Promise<DocumentFate> {
  const sent = await send(request, historyPath(ws, path, null, 1), { cache: "no-store" });
  if (!sent.ok) return null;
  const deleted = parseDeletedBlock(sent.body);
  if (deleted !== null) return { kind: "deleted", block: deleted };
  const purged = parsePurgedBlock(sent.body);
  return purged === null ? null : { kind: "purged", block: purged };
}

// ---------------------------------------------------------------------------
// Copy (spec §7 — the same words on desktop and phone)
// ---------------------------------------------------------------------------

export const CANT_REACH_COPY = "Can't reach DraftMesh right now";
export const DELETE_STALE_COPY =
  "This document changed while you were deciding. Open it to see the change, then delete it again.";
export const RESTORE_EXISTS_COPY = "A document with this name exists now. Rename or delete it, then restore.";
export const RESTORE_GONE_COPY = "This file is no longer in Deleted files.";
export const DELETED_EMPTY_COPY = "Nothing has been deleted from this workspace.";
export const DELETE_UNSAVED_COPY =
  "Your unsaved changes to this document will be discarded. They are not in its history.";
export const DELETED_UNSAVED_KEPT_COPY =
  "Your unsaved changes are still here. Copy them, or restore the document and save again.";

export function deleteConfirmTitle(path: string): string {
  return `Delete "${fileNameOf(path)}"?`;
}

export const DELETE_CONFIRM_LEAVES =
  "It leaves this workspace, search and new exports. People it is shared with, and its guest links, stop opening it.";
export const DELETE_CONFIRM_KEPT_PREFIX = "Its history is kept. Anyone who can edit this workspace can bring it back from ";

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The confirmation's third line, or null when nothing is open on the document.
 * Names only the kinds present: "3 open comments and 1 sign-off request on it
 * leave people's inboxes."
 */
export function deleteCountsLine(counts: DeleteMarkerCounts): string | null {
  const parts: string[] = [];
  if (counts.comments > 0) parts.push(plural(counts.comments, "open comment", "open comments"));
  if (counts.questions > 0) parts.push(plural(counts.questions, "open question", "open questions"));
  if (counts.suggestions > 0) parts.push(plural(counts.suggestions, "open suggestion", "open suggestions"));
  if (counts.signoffRequests > 0) parts.push(plural(counts.signoffRequests, "sign-off request", "sign-off requests"));
  if (parts.length === 0) return null;
  const total = counts.comments + counts.questions + counts.suggestions + counts.signoffRequests;
  const list =
    parts.length === 1
      ? parts[0]!
      : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]!}`;
  return `${list} on it ${total === 1 ? "leaves" : "leave"} people's inboxes.`;
}

/** A refusal's own sentence (`detail`, else `message`); "Can't reach DraftMesh right now" without one. */
export function envelopeSentence(failure: ListFailure): string {
  if (failure.kind !== "envelope") return CANT_REACH_COPY;
  const { envelope } = failure;
  // A reasoned refusal carries its own sentence in `detail` (§4.5: "Deleting
  // needs Edit on the whole workspace. You can edit this document only.").
  if (typeof envelope.detail === "string" && envelope.detail !== "") return envelope.detail;
  return envelope.message;
}

/** The sentence for a refused or failed delete. */
export function deleteFailureMessage(failure: ListFailure): string {
  if (failure.kind === "envelope" && failure.envelope.code === "precondition_failed") return DELETE_STALE_COPY;
  return envelopeSentence(failure);
}

/** The sentence for a refused or failed restore. */
export function restoreFailureMessage(failure: ListFailure): string {
  if (failure.kind === "envelope" && failure.envelope.code === "already_exists") return RESTORE_EXISTS_COPY;
  // Restored or re-created by someone else meanwhile, or past the history window.
  if (failure.kind === "envelope" && failure.envelope.code === "not_found") return RESTORE_GONE_COPY;
  return envelopeSentence(failure);
}

/** The sentence for a Deleted files list that would not load. */
export function deletedListFailureMessage(failure: ListFailure): string {
  return envelopeSentence(failure);
}

export function deletedToast(path: string): string {
  return `Deleted ${fileNameOf(path)}.`;
}

export function restoredToast(path: string): string {
  return `Restored ${fileNameOf(path)}.`;
}

/** How long the toast's Undo stays (spec §7: ten seconds). */
export const DELETE_UNDO_MS = 10_000;

/**
 * What the open document's view hands the shell so a delete can be decided
 * safely (see DocumentView's `onRegisterDeleteGuard`).
 */
export interface DocumentDeleteGuard {
  /** Does the open document hold edits that are not saved? */
  hasUnsaved(): boolean;
  /**
   * Stop (true) or resume (false) the open document's saves while its delete
   * is being decided. A tab being closed or hidden still saves as usual: the
   * decision is not made yet, and those edits must not be silently dropped.
   */
  hold(on: boolean): void;
  /** The delete landed: from here no path may save this document at all. */
  markDeleted(): void;
  /**
   * Rename (#1734, spec D5): save the open document's pending edits NOW, past
   * a hold this guard holds, and resolve true once nothing is left unsaved;
   * false when the save failed, went stale or could not run. Optional so a
   * guard that predates rename still compiles; the rename layer then falls
   * back to `!hasUnsaved()`.
   */
  flush?(): Promise<boolean>;
  /**
   * The rename landed: as `markDeleted`, nothing may save the OLD path again
   * (the view moves to the new one). Falls back to `markDeleted` when absent.
   */
  markRenamed?(): void;
}

/** Is this failure a write refused because the document was deleted (spec D6)? */
export function isDocumentDeletedStale(failure: ListFailure): boolean {
  return (
    failure.kind === "envelope" &&
    failure.envelope.code === "precondition_failed" &&
    (failure.envelope as { staleReason?: unknown }).staleReason === "document_deleted"
  );
}

/** Who deleted it, when the refusing host vouched for a name; "" otherwise. */
export function deletedStaleByName(failure: ListFailure): string {
  if (failure.kind !== "envelope") return "";
  const movedBy = (failure.envelope as { movedBy?: unknown }).movedBy;
  if (movedBy === null || typeof movedBy !== "object") return "";
  const rec = movedBy as Record<string, unknown>;
  if (rec["you"] === true) return "You";
  return typeof rec["name"] === "string" ? rec["name"] : "";
}
