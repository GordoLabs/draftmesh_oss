// Raw-bytes document download (#141), over the #139 `?raw=1` door.
//
// The daemon serves a BINARY document's exact bytes on the plain doc path with
// `?raw=1` (Content-Disposition: attachment + nosniff + no-store — the asset
// route's header recipe, one route for both hosts). A plain `<a href>` cannot
// be used: on the local host `/v1` requires the bearer token, which never
// leaves the `DaemonRequest` closure — so the bytes are fetched through
// `request` and handed to the browser as a short-lived object URL, the
// `downloadDocExport` recipe verbatim (doc-export.ts).
//
// Placed under `workspaces/` (not `viewer/`) so the mobile arm can import it
// without touching the desktop viewer tree: the import chain is a TYPE-ONLY
// `DaemonRequest` plus DOM — provably editor-free, the same proof as
// doc-export/asset-fetch under the root.tsx chunk-boundary rule.

import type { DaemonRequest } from "../connection/connection-store";
import { docReadPath } from "./doc-read-store";

/** `GET /v1/workspaces/{ws}/docs/{path}?raw=1` — a binary doc's exact bytes. */
export function docRawPath(ws: string, path: string): string {
  return `${docReadPath(ws, path)}?raw=1`;
}

/**
 * Filename for the downloaded file: the server's Content-Disposition when
 * present (RFC 5987 `filename*` preferred over the ASCII fallback), else the
 * doc path's basename — the raw door serves the file as-is, so no extension
 * rewriting applies (unlike doc-export's format suffix).
 */
export function downloadFilename(res: Response, path: string): string {
  const header = res.headers?.get?.("content-disposition") ?? "";
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header ?? "");
  if (star?.[1] !== undefined) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      // fall through to the plain filename
    }
  }
  const plain = /filename="([^"]+)"/i.exec(header ?? "");
  if (plain?.[1] !== undefined) return plain[1];
  return path.split("/").pop() ?? path;
}

export type DocDownloadOutcome = { ok: true } | { ok: false; message: string };

export async function downloadDocBytes(
  request: DaemonRequest,
  ws: string,
  path: string
): Promise<DocDownloadOutcome> {
  let res: Response;
  try {
    res = await request(docRawPath(ws, path));
  } catch {
    return { ok: false, message: "Download failed — couldn't reach DraftMesh." };
  }
  if (!res.ok) {
    return { ok: false, message: `Download failed (${res.status}).` };
  }
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch {
    return { ok: false, message: "Download failed — couldn't read the file." };
  }

  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = downloadFilename(res, path);
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // The click has already handed the blob to the download machinery; the
    // revoke only invalidates the URL string itself.
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }
  return { ok: true };
}
