import type { DaemonRequest } from "../connection/connection-store";
import { docReadPath } from "./doc-read-store";

/**
 * Document export download (Word / PDF).
 *
 * The daemon converts and serves the file on the plain doc path with an
 * `?export=` query param (same disambiguation trick as `?versionId=`). A
 * plain `<a href>` download can't be used here: on the local host `/v1`
 * requires the bearer token, which never leaves the `DaemonRequest` closure —
 * so the bytes are fetched through `request` and handed to the browser as a
 * short-lived object URL.
 */
export type DocExportFormat = "docx" | "pdf";

export const DOC_EXPORT_FORMATS: ReadonlyArray<{ format: DocExportFormat; label: string }> = [
  { format: "docx", label: "Word (.docx)" },
  { format: "pdf", label: "PDF (.pdf)" },
];

/** #1186 U3 (D11): the optional appended sign-off record. `record` asks for
 *  it; `tz` is the IANA zone its times are written in (the server falls back
 *  to UTC when absent or unknown). */
export interface DocExportOptions {
  record?: boolean;
  tz?: string;
}

export function docExportPath(
  ws: string,
  path: string,
  format: DocExportFormat,
  opts?: DocExportOptions,
): string {
  let url = `${docReadPath(ws, path)}?export=${encodeURIComponent(format)}`;
  if (opts?.record === true) url += "&record=1";
  if (typeof opts?.tz === "string" && opts.tz !== "") url += `&tz=${encodeURIComponent(opts.tz)}`;
  return url;
}

/** The browser's IANA time zone, or undefined when the runtime cannot say. */
export function browserTimeZone(): string | undefined {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return typeof zone === "string" && zone !== "" ? zone : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Filename for the downloaded file: the server's Content-Disposition when
 * present (RFC 5987 `filename*` preferred over the ASCII fallback), else
 * derived from the doc path client-side.
 */
export function exportFilename(res: Response, path: string, format: DocExportFormat): string {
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
  const base = path.split("/").pop() ?? path;
  return `${base.replace(/\.(md|markdown|json)$/i, "") || base}.${format}`;
}

export type DocExportOutcome = { ok: true } | { ok: false; message: string };

export async function downloadDocExport(
  request: DaemonRequest,
  ws: string,
  path: string,
  format: DocExportFormat,
  opts?: DocExportOptions,
): Promise<DocExportOutcome> {
  let res: Response;
  try {
    res = await request(docExportPath(ws, path, format, opts));
  } catch {
    return { ok: false, message: "Export failed — couldn't reach DraftMesh." };
  }
  if (!res.ok) {
    return { ok: false, message: `Export failed (${res.status}).` };
  }
  let blob: Blob;
  try {
    blob = await res.blob();
  } catch {
    return { ok: false, message: "Export failed — couldn't read the file." };
  }

  const url = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = exportFilename(res, path, format);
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
