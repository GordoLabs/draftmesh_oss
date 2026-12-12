// What a workspace import will not take, judged from one file's path and
// bytes alone (issue #1517). ONE definition, used twice: the import refuses
// by it (`BackendDocStore.importFiles`), and the export marks by it
// (`writeWorkspaceArchive`'s `judge`), so a zip says, in its own manifest,
// which of its files would not come back. A workspace can hold such a file:
// one saved before a rule existed, or bytes damaged on the way in.
//
// Path SAFETY (`unsafe_path`) and tree-wide rules (a name that collides, the
// document ceiling) are not here: an export never emits an unsafe path, and
// the tree rules depend on the workspace being imported into.

import {
  assetContentTypeForPath,
  formatDescriptorForPath,
  isKnownDocPath,
  isWritableAssetPath,
  sniffImageContentType,
  validateDocContentForSave,
} from "@draftmesh/contracts";

export type ImportContentRefusalReason = "out_of_scope" | "too_large" | "invalid_content";

export type ImportContentVerdict =
  /** `content` is what the import commits: the decoded text (BOM kept), else the bytes. */
  | { ok: true; content: string | Uint8Array }
  | { ok: false; reason: ImportContentRefusalReason; detail?: string };

export function importTooLargeDetail(limit: number): string {
  return `over the ${Math.round(limit / (1024 * 1024))} MiB ceiling`;
}

/** True when an import can take a file at `path` at all (a document type, or an image it may write). */
export function isImportablePath(path: string): boolean {
  return isKnownDocPath(path) || isWritableAssetPath(path);
}

/**
 * Judge one file's bytes as the import does. `limit` is the store's
 * per-class byte cap for `path`.
 */
export function judgeImportContent(path: string, data: Uint8Array, limit: number): ImportContentVerdict {
  if (!isImportablePath(path)) return { ok: false, reason: "out_of_scope" };
  if (data.byteLength > limit) return { ok: false, reason: "too_large", detail: importTooLargeDetail(limit) };
  if (isWritableAssetPath(path)) {
    const expected = assetContentTypeForPath(path);
    const actual = sniffImageContentType(data);
    if (actual === null || actual !== expected) {
      return { ok: false, reason: "invalid_content", detail: "the bytes are not the image type the extension names" };
    }
    return { ok: true, content: data };
  }
  if ((formatDescriptorForPath(path)?.encoding ?? "text") === "binary") return { ok: true, content: data };
  let text: string;
  try {
    // `ignoreBOM: true` KEEPS a leading U+FEFF in the string: the default
    // decoder silently drops it, and a file that exported with a byte-order
    // mark must import with it (D10, byte-identical).
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return { ok: false, reason: "invalid_content", detail: "a text document must be valid UTF-8" };
  }
  // Validate past the BOM (a parser like JSON.parse refuses U+FEFF); the
  // import commits `text` with it, verbatim.
  const valid = validateDocContentForSave(path, text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  if (!valid.ok) {
    return { ok: false, reason: "invalid_content", ...(valid.detail === undefined ? {} : { detail: valid.detail }) };
  }
  return { ok: true, content: text };
}
