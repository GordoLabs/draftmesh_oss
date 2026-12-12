import { createHash } from "node:crypto";
import { docFormatForPath, supportsMarkers } from "@draftmesh/contracts";
import { stripMarkers } from "./strip-markers.js";
import { resolveSaveContent } from "./save-content.js";

/**
 * Hash of the document's prose with every successfully-parsed marker span
 * removed — the pin an approval records and the value staleness compares
 * against (spec feat-2026-07-16-signoff, D2). Markers are overlay, not the
 * document: a marker-only change must not move this hash; only a real prose
 * edit may.
 *
 * The strip rule itself lives in `strip-markers.ts` (shared with document
 * export) — one rule, one implementation.
 *
 * The daemon is the sole authority for this value — the web never derives
 * its own (two implementations of the strip rule would drift and silently
 * mis-report staleness).
 */
export function contentHash(content: string): string {
  const stripped = stripMarkers(content);
  return `sha256:${createHash("sha256").update(stripped, "utf8").digest("hex")}`;
}

/** Markerless text is literal source: every UTF-8 byte contributes to its hash. */
export function textContentHash(path: string, content: string): string {
  return supportsMarkers(docFormatForPath(path))
    ? contentHash(content)
    : binaryContentHash(Buffer.from(content, "utf8"));
}

/**
 * Hash of a binary-format document (issue #139 D4): `sha256:` over EXACTLY
 * the stored bytes — no marker strip (binary formats are
 * `supportsMarkers: false`, and the strip rule is string-typed by
 * construction). Same prefix format as `contentHash`, so every consumer
 * (approval-pin comparison, the semantic index's fast path) compares the
 * value opaquely without learning a second format. For a marker-free text
 * document the two rules coincide (sha256 of the UTF-8 bytes), so no
 * consumer can observe which rule ran on the boundary cases.
 */
export function binaryContentHash(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * The contentHash a successful save's response reports (issue #139 D3): the
 * format-aware text rule for text saves (marker-stripped for prose, literal
 * UTF-8 for markerless source/data), and the raw-bytes rule for binary saves —
 * one shared implementation so the PUT route (and anything else echoing a
 * save hash) cannot fork the branching. Only meaningful AFTER a store accepted
 * the body; an invalid body shape here is a wiring bug, not a caller error.
 */
export function saveBodyHash(path: string, body: { content?: string; contentBase64?: string }): string {
  const resolved = resolveSaveContent(path, body);
  if (!resolved.ok) {
    throw new Error(`saveBodyHash: invalid save body for ${path} — the store should have refused it`);
  }
  return resolved.kind === "binary" ? binaryContentHash(resolved.bytes) : textContentHash(path, resolved.content);
}
