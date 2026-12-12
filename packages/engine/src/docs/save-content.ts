// ---------------------------------------------------------------------------
// Save-body content discipline (issue #139): the ONE implementation of the
// "exactly one of content / contentBase64, chosen by the path's descriptor
// encoding" rule, shared by FsDocStore, BackendDocStore, the daemon PUT
// route's response hash (saveBodyHash) and MCP save_doc — so no two doors can
// disagree about which body shape a path accepts.
//
// Base64 is decoded HERE, once, at the seam: everything below this function
// works in `Uint8Array` and nothing above it ever re-decodes.
// ---------------------------------------------------------------------------

import {
  FORMAT_DESCRIPTORS,
  assetContentTypeForPath,
  formatDescriptorForPath,
  isSyncableAssetPath,
  isWritableAssetPath,
  sniffImageContentType,
} from "@draftmesh/contracts";

export type SaveContentResolution =
  | { ok: true; kind: "text"; content: string }
  | { ok: true; kind: "binary"; bytes: Uint8Array }
  | { ok: false; detail: string };

/** Canonical base64 (standard alphabet, correct padding). Checked before the
 * lenient `Buffer.from(s, "base64")` so garbage can't silently decode. */
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeStrictBase64(s: string): Uint8Array | null {
  if (s.length % 4 !== 0 || !BASE64_RE.test(s)) return null;
  const decoded = Buffer.from(s, "base64");
  // Round-trip check catches non-canonical trailing bits ("AB==" et al.) that
  // Buffer accepts: two spellings of the same bytes must not both be valid,
  // or a byte-identity assertion against the sent encoding could lie.
  if (decoded.toString("base64") !== s) return null;
  return decoded;
}

/**
 * Resolve a save body's content against the path's format descriptor
 * (issue #139 D2/I3). A `false` result maps to `bad_request` with the detail
 * naming the rule the caller broke. Callers gate path validity (safe,
 * listable/known) separately — an unknown extension resolves here under the
 * text rule, and the surface gates refuse it before or after as they always
 * have.
 *
 * A writable image path (issue #473, spec D5) resolves as BINARY, and its
 * decoded bytes must sniff as the image type its extension names — the
 * extension alone never vouches for the content. Doing it here, in the one
 * body-discipline function, is what makes every door (both stores, the PUT
 * route's response hash, MCP save_doc) agree on what an image save is.
 */
export function resolveSaveContent(
  path: string,
  body: { content?: string; contentBase64?: string }
): SaveContentResolution {
  const hasText = body.content !== undefined;
  const hasBase64 = body.contentBase64 !== undefined;
  if (hasText === hasBase64) {
    return {
      ok: false,
      detail: 'exactly one of "content" (text formats) or "contentBase64" (binary formats) must be present',
    };
  }

  if (isWritableAssetPath(path)) {
    if (!hasBase64) {
      return { ok: false, detail: 'an image is saved via "contentBase64", not "content"' };
    }
    const bytes = decodeStrictBase64(body.contentBase64!);
    if (bytes === null) {
      return { ok: false, detail: '"contentBase64" is not valid base64' };
    }
    const expected = assetContentTypeForPath(path);
    const actual = sniffImageContentType(bytes);
    if (actual === null || actual !== expected) {
      return {
        ok: false,
        detail:
          `the bytes are not ${describeImageType(expected)} image` +
          (actual === null ? "" : ` (they are ${describeImageType(actual)}; match the file extension to it)`),
      };
    }
    return { ok: true, kind: "binary", bytes };
  }

  const encoding = formatDescriptorForPath(path)?.encoding ?? "text";
  if (encoding === "binary") {
    if (!hasBase64) {
      return { ok: false, detail: 'a binary-format document is saved via "contentBase64", not "content"' };
    }
    const bytes = decodeStrictBase64(body.contentBase64!);
    if (bytes === null) {
      return { ok: false, detail: '"contentBase64" is not valid base64' };
    }
    return { ok: true, kind: "binary", bytes };
  }

  if (!hasText) {
    return { ok: false, detail: 'a text-format document is saved via "content", not "contentBase64"' };
  }
  return { ok: true, kind: "text", content: body.content! };
}

function describeImageType(contentType: string | null): string {
  switch (contentType) {
    case "image/png":
      return "a PNG";
    case "image/jpeg":
      return "a JPEG";
    case "image/gif":
      return "a GIF";
    case "image/webp":
      return "a WebP";
    default:
      return "a recognized";
  }
}

/**
 * The `bad_request` detail for a save to a path outside every document format
 * the store can save (issue #454). Both stores refused such a save with a BARE
 * `bad_request`, so an agent sending a PNG through MCP `save_doc` got "That
 * request was rejected" and nothing else — it could not tell "binary writes
 * are impossible" from "this path is wrong". The detail names the rule.
 *
 * Raster images are savable since issue #473 (`isWritableAssetPath`), so the
 * image sentence now fires only for `.svg`: readable and syncable, but kept
 * out of every write door because it can carry script (#168, spec D5). It
 * still enters a workspace as a file in its folder (a cloud workspace
 * receives it by sync). The path itself is never echoed — the caller has it.
 */
export function unsavableDocPathDetail(path: string): string {
  const documents = FORMAT_DESCRIPTORS.flatMap((d) => d.extensions).join(", ");
  const binary = FORMAT_DESCRIPTORS.filter((d) => d.encoding === "binary")
    .flatMap((d) => d.extensions)
    .join(", ");
  if (isSyncableAssetPath(path) && !isWritableAssetPath(path)) {
    return (
      "SVG images cannot be saved through a door because they can carry script; add the .svg file " +
      "to the workspace folder instead (a cloud workspace receives it by sync). \"contentBase64\" " +
      `saves .png, .jpg, .jpeg, .gif and .webp images and binary documents (${binary}).`
    );
  }
  return `this path's extension is not a document format; document extensions are ${documents}`;
}
