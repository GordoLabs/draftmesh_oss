// Workspace zip import from the web app: the other half of workspace-export.ts.
//
// `inspectWorkspaceZip` reads the picked file IN THE BROWSER, before a
// workspace is created for it: there is no deleting a workspace, so a file the
// server would refuse must be caught first. It reads the end of the zip, its
// directory and the export's own record (`.draftmesh/export.json`) — never a
// document, so a large zip costs no memory. The server judges everything again
// (`openWorkspaceArchive`); this is the early answer, never the boundary.
//
// `importWorkspaceZip` is `POST /v1/workspaces/{ws}/import`: every file lands as
// one new version, comments and sign-offs still in the bytes.

import {
  isErrorEnvelope,
  isKnownDocPath,
  isRefusedSyncLocation,
  isSafeRelativePath,
  isSyncableAssetPath,
} from "@draftmesh/contracts";
import { inflateSync } from "fflate";
import type { DaemonRequest } from "../connection/connection-store";

/** The control's label, beside `EXPORT_WORKSPACE_LABEL`. */
export const IMPORT_WORKSPACE_LABEL = "Import workspace (.zip)";

/** The export's record and its discriminators, as workspace-archive.ts writes them. */
const MANIFEST_PATH = ".draftmesh/export.json";
const MANIFEST_FORMAT = "draftmesh-workspace-export";
const MANIFEST_VERSION = 1;

const LOCAL_SIGNATURE = 0x04034b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const END_SIGNATURE = 0x06054b50;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_RECORD_BYTES = 22;
/** The end record plus the longest comment a zip can carry. */
const END_SEARCH_BYTES = END_RECORD_BYTES + 0xffff;
/** The server's own ceilings, so nothing larger is read into the page. */
const MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;

const NOT_A_ZIP = "This file isn’t a zip DraftMesh can read. It may be damaged or only partly downloaded.";
const BAD_RECORD = "The export record in this zip can’t be read. Export the workspace again and use the new zip.";
const NOTHING_TO_IMPORT = "This zip holds no documents or images DraftMesh can import.";

export interface WorkspaceZip {
  file: File;
  /** The exported workspace's name, else the file's own name without `.zip`. */
  suggestedName: string;
  /** Documents and images the zip holds. */
  fileCount: number;
}

export type InspectWorkspaceZipResult = { ok: true; zip: WorkspaceZip } | { ok: false; message: string };

async function readRange(file: File, start: number, length: number): Promise<DataView> {
  return new DataView(await file.slice(start, start + length).arrayBuffer());
}

function bytesOf(view: DataView, start: number, length: number): Uint8Array {
  return new Uint8Array(view.buffer, view.byteOffset + start, length);
}

function isImportable(path: string): boolean {
  return (
    isSafeRelativePath(path) &&
    !path.includes("\\") &&
    !isRefusedSyncLocation(path) &&
    (isKnownDocPath(path) || isSyncableAssetPath(path))
  );
}

/** The workspace name in the export's record; null when the record is not one of ours. */
function manifestWorkspaceName(bytes: Uint8Array): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record["format"] !== MANIFEST_FORMAT || record["version"] !== MANIFEST_VERSION) return null;
  return typeof record["workspaceName"] === "string" ? record["workspaceName"].trim() : null;
}

async function inspect(file: File): Promise<InspectWorkspaceZipResult> {
  const refuse = (message: string): InspectWorkspaceZipResult => ({ ok: false, message });

  const tailStart = Math.max(0, file.size - END_SEARCH_BYTES);
  const tail = await readRange(file, tailStart, file.size - tailStart);
  let end = tail.byteLength - END_RECORD_BYTES;
  while (end >= 0 && tail.getUint32(end, true) !== END_SIGNATURE) end--;
  if (end < 0) return refuse(NOT_A_ZIP);
  const count = tail.getUint16(end + 10, true);
  const directorySize = tail.getUint32(end + 12, true);
  const directoryStart = tail.getUint32(end + 16, true);
  // Also what a zip64 archive's end record says: its fields are all ones.
  if (directorySize > MAX_DIRECTORY_BYTES || directoryStart + directorySize > tailStart + end) return refuse(NOT_A_ZIP);

  const directory = await readRange(file, directoryStart, directorySize);
  let fileCount = 0;
  let manifest: { method: number; compressed: number; size: number; offset: number } | null = null;
  let at = 0;
  for (let i = 0; i < count; i++) {
    if (at + CENTRAL_HEADER_BYTES > directory.byteLength || directory.getUint32(at, true) !== CENTRAL_SIGNATURE) {
      return refuse(NOT_A_ZIP);
    }
    const nameLength = directory.getUint16(at + 28, true);
    if (at + CENTRAL_HEADER_BYTES + nameLength > directory.byteLength) return refuse(NOT_A_ZIP);
    const path = new TextDecoder().decode(bytesOf(directory, at + CENTRAL_HEADER_BYTES, nameLength));
    if (path === MANIFEST_PATH) {
      manifest = {
        method: directory.getUint16(at + 10, true),
        compressed: directory.getUint32(at + 20, true),
        size: directory.getUint32(at + 24, true),
        offset: directory.getUint32(at + 42, true),
      };
    } else if (!path.endsWith("/") && isImportable(path)) {
      fileCount++;
    }
    at += CENTRAL_HEADER_BYTES + nameLength + directory.getUint16(at + 30, true) + directory.getUint16(at + 32, true);
  }

  // A folder someone zipped by hand has no record, and the server takes it too.
  let suggestedName = file.name.replace(/\.zip$/i, "");
  if (manifest !== null) {
    if (Math.max(manifest.compressed, manifest.size) > MAX_MANIFEST_BYTES) return refuse(BAD_RECORD);
    const local = await readRange(file, manifest.offset, LOCAL_HEADER_BYTES);
    if (local.byteLength < LOCAL_HEADER_BYTES || local.getUint32(0, true) !== LOCAL_SIGNATURE) return refuse(NOT_A_ZIP);
    const bodyStart = manifest.offset + LOCAL_HEADER_BYTES + local.getUint16(26, true) + local.getUint16(28, true);
    const body = bytesOf(await readRange(file, bodyStart, manifest.compressed), 0, manifest.compressed);
    const name = manifestWorkspaceName(
      manifest.method === 0 ? body : inflateSync(body, { out: new Uint8Array(manifest.size) })
    );
    if (name === null) return refuse(BAD_RECORD);
    if (name !== "") suggestedName = name;
  }
  if (fileCount === 0) return refuse(NOTHING_TO_IMPORT);
  return { ok: true, zip: { file, suggestedName, fileCount } };
}

/** Is this a zip worth creating a workspace for? Never rejects. */
export async function inspectWorkspaceZip(file: File): Promise<InspectWorkspaceZipResult> {
  try {
    return await inspect(file);
  } catch {
    // Unreadable (moved since the pick) or damaged where it had to be read.
    return { ok: false, message: NOT_A_ZIP };
  }
}

export interface SkippedImport {
  path: string;
  /** Why, in words. */
  message: string;
}

export type WorkspaceImportOutcome =
  | { ok: true; imported: number; skipped: SkippedImport[] }
  | { ok: false; message: string };

export type WorkspaceZipImporter = (ws: string, file: File, signal: AbortSignal) => Promise<WorkspaceImportOutcome>;

const SKIP_REASONS: Record<string, string> = {
  unsafe_path: "its path isn’t one DraftMesh can use",
  out_of_scope: "not a kind of file DraftMesh stores",
  too_large: "too large",
  not_a_file: "not a file",
  corrupt: "damaged in the zip",
  invalid_content: "its contents don’t match its type",
  path_refused: "its path isn’t allowed in this workspace",
};

function parseSkipped(raw: unknown): SkippedImport[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((row: unknown) => {
    if (typeof row !== "object" || row === null) return [];
    const { path, reason, detail } = row as Record<string, unknown>;
    if (typeof path !== "string" || typeof reason !== "string") return [];
    const message = typeof detail === "string" && detail !== "" ? detail : (SKIP_REASONS[reason] ?? reason);
    return [{ path, message }];
  });
}

/**
 * The refusal in the host's own words. Its `detail` says what is wrong with
 * this zip, so it wins over the code's generic message; "too large" has only a
 * message written for one document. A 413 without an envelope comes from a
 * proxy in front of the server, which has its own, lower limit.
 */
function refusalText(body: unknown, status: number): string {
  if (!isErrorEnvelope(body)) {
    return status === 413
      ? "The zip is larger than a proxy in front of this server lets through. Import it with the draftmesh command-line tool on the server instead."
      : `Import failed (${status}).`;
  }
  if (body.code === "payload_too_large") return "The zip is larger than this server can import.";
  const detail = (body as { detail?: unknown }).detail;
  if (typeof detail !== "string" || detail.trim() === "") return body.message;
  const text = detail.trim();
  return `${text[0]!.toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? "" : "."}`;
}

/** Send the zip and wait for the server to store it. Never rejects. */
export async function importWorkspaceZip(
  request: DaemonRequest,
  ws: string,
  file: File,
  signal: AbortSignal
): Promise<WorkspaceImportOutcome> {
  const lost: WorkspaceImportOutcome = {
    ok: false,
    message: "The connection was lost, so the import may not have finished. Trying again is safe.",
  };
  let res: Response;
  try {
    // No deadline here: a large zip on a slow link takes as long as it takes,
    // and the server drops an upload that stops moving.
    res = await request(`/v1/workspaces/${encodeURIComponent(ws)}/import`, {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      fileBody: file,
      signal,
    });
  } catch {
    return signal.aborted ? { ok: false, message: "You stopped the import." } : lost;
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    if (res.ok) return signal.aborted ? { ok: false, message: "You stopped the import." } : lost;
  }
  if (!res.ok) return { ok: false, message: refusalText(body, res.status) };
  const answer = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  if (!Array.isArray(answer["imported"])) return lost;
  return { ok: true, imported: answer["imported"].length, skipped: parseSkipped(answer["skipped"]) };
}
