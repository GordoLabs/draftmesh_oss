/**
 * File content as the version layer carries it (issue #41): text stays a
 * string, anything not losslessly UTF-8-decodable stays raw bytes. The old
 * string-only contract decoded EVERY blob as UTF-8, turning each invalid byte
 * into U+FFFD — which silently destroyed every binary file (an image, a
 * sqlite db, a .docx) the moment a version was materialized back to disk.
 */
export type FileContent = string | Uint8Array;

/**
 * Canonical bytes → FileContent rule. Deterministic on the bytes alone, so two
 * snapshots of identical content always agree on the representation — a mixed
 * string-vs-bytes comparison of equal content cannot arise downstream.
 */
export function toFileContent(bytes: Uint8Array): FileContent {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const text = buf.toString("utf8");
  return Buffer.from(text, "utf8").equals(buf) ? text : buf;
}

/** The bytes a FileContent value stands for (strings are UTF-8). */
export function contentBytes(content: FileContent): Buffer {
  return typeof content === "string"
    ? Buffer.from(content, "utf8")
    : Buffer.isBuffer(content)
      ? content
      : Buffer.from(content);
}

/** How many bytes a FileContent value stands for, without copying it (strings are UTF-8). */
export function contentByteLength(content: FileContent): number {
  return typeof content === "string" ? Buffer.byteLength(content, "utf8") : content.byteLength;
}

/**
 * Byte-level equality. `===` is only sound for two strings — on byte values it
 * is reference equality, which would report every binary file as changed on
 * every comparison. The mixed case compares through UTF-8 encoding for
 * completeness, though the canonical `toFileContent` rule keeps equal content
 * in equal representations.
 */
export function contentEquals(
  a: FileContent | undefined,
  b: FileContent | undefined
): boolean {
  if (a === undefined || b === undefined) return a === b;
  if (typeof a === "string" && typeof b === "string") return a === b;
  return contentBytes(a).equals(contentBytes(b));
}
