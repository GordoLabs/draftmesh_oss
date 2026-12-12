// ---------------------------------------------------------------------------
// Shared doc-read assembly (CWEB-002).
//
// The marker-parsing + suggestion-staleness stamping that turns a document's
// raw content into the wire ReadResult is purely content-based, so it is
// lifted here out of the daemon's fs read path and shared with the cloud
// host's BackendDocStore — both implementations MUST produce byte-identical
// ReadResult bodies for the same (path, content, versionId) triple.
//
// I/O (fs vs VersionBackend snapshot), mutexing, size limits, and metrics
// stay in each implementation; this module is pure.
// ---------------------------------------------------------------------------

import type { Annotation, SuggestionPayload, TableSpan, ThreadContextStamp } from "@draftmesh/contracts";
import {
  parseMarkers,
  findCommentRegions,
  resolveAnchor,
  isAmbiguousTableQuote,
  docFormatForPath,
  supportsMarkers,
} from "@draftmesh/contracts";
import type { BinaryReadResult, DocReadOptions, TextReadResult } from "./doc-store.js";
import { binaryContentHash, textContentHash } from "./content-hash.js";
import { resolveSaveContent } from "./save-content.js";
import { createAnchoredBlockIndex, measuresThreadContext, type AnchoredBlockIndex } from "./anchored-block.js";

/**
 * A suggestion payload the accept path can actually apply. `replace` needs a
 * string replacement (empty string = deletion is fine); `insert` needs a
 * NON-empty replacement (inserting nothing is malformed). Moved here from the
 * daemon's docs/markers.ts (which re-exports it) so the read path's
 * `payloadInvalid` stamping and the accept path's 400 gate share one rule
 * across both DocStore implementations.
 */
export function suggestionReplacementIsValid(payload: SuggestionPayload): boolean {
  if (payload.op === "replace") {
    return typeof payload.replacement === "string";
  }
  if (payload.op === "insert") {
    return typeof payload.replacement === "string" && payload.replacement !== "";
  }
  return true;
}

/**
 * Stamp the response-only `orphaned` / `payloadInvalid` flags onto parsed
 * annotations, in place. The ONE rule both the read path (buildReadResult)
 * and the save response's `orphanedMarkers` (findOrphanedMarkers) apply, so a
 * save can never report a different orphan set from the read that follows it.
 *
 * - A SUGGESTION is stamped whatever its status (unchanged since CWEB-002): its
 *   Accept gate reads the flag, and one with no anchor at all is orphaned.
 * - Any other OPEN marker carrying a non-empty quote is stamped orphaned when
 *   that quote no longer occurs verbatim in the prose (issue #453: a save that
 *   deleted a question's anchored phrase left it pointing at nothing, silently).
 *   Same resolution as the suggestion rule — exact match, outside comment
 *   regions, near the marker's own offset — which is also the rule a new marker
 *   is placed by (`reAnchorOffset`) and the one the web's highlighter paints by
 *   (`anchorRangeFor` needs the verbatim quote), so "orphaned" means exactly
 *   "there is nothing on screen this could point at". A RESOLVED thread is left
 *   alone: nobody owes it anything, and the panel keeps it in the resolved
 *   disclosure rather than in the orphaned section.
 * - A SUGGESTION that directly follows a table in which its quote occurs more
 *   than once is orphaned too (#1172): resolution would pick the table's last
 *   copy whichever was meant, and Accept refuses the same shape
 *   (`computeDecideSuggestion` makes this exact call). Comments keep their
 *   highlight: that is display, not a byte change, and create now refuses the
 *   shape for every marker type.
 */
function stampAnchorStaleness(content: string, annotations: Annotation[]): ReturnType<typeof findCommentRegions> {
  const commentRegions = findCommentRegions(content);
  // Stacked markers share the table they follow; walk each stack once.
  const tableCache = new Map<number, TableSpan | null>();
  const quoteIsGone = (annotation: Annotation, quote: string): boolean => {
    const anchorRes = resolveAnchor(content, quote, commentRegions, {
      minSurvivingFraction: 1,
      nearOffset: annotation.spliceByteOffset,
    });
    return anchorRes.orphaned || anchorRes.offset === null;
  };
  for (const annotation of annotations) {
    if (annotation.type === "suggestion") {
      if (!suggestionReplacementIsValid(annotation.payload as SuggestionPayload)) {
        annotation.payloadInvalid = true;
      }
      if (
        annotation.anchor === undefined ||
        quoteIsGone(annotation, annotation.anchor) ||
        isAmbiguousTableQuote(content, annotation.anchor, annotation.spliceByteOffset, commentRegions, tableCache)
      ) {
        annotation.orphaned = true;
      }
      continue;
    }
    if (annotation.status !== "open") continue;
    const quote = annotation.anchor;
    if (quote === undefined || quote === "") continue;
    if (quoteIsGone(annotation, quote)) annotation.orphaned = true;
  }
  return commentRegions;
}

/**
 * #741 D13: stamp the response-only `contextChanged` on every OPEN comment or
 * question whose recorded `blockHash` differs from the hash of the block its
 * anchor sits in now. `orphaned` wins (stamped first, by the same resolution),
 * and a marker with no recorded hash — every comment written before D13, and
 * any written as raw bytes — shows no state. Pure over `content`; the block
 * parse runs only when some open thread carries a hash, and then once.
 */
function stampContextChanged(
  content: string,
  annotations: Annotation[],
  commentRegions: ReturnType<typeof findCommentRegions>
): void {
  let index: AnchoredBlockIndex | undefined;
  for (const annotation of annotations) {
    if (annotation.type !== "comment" && annotation.type !== "question") continue;
    if (annotation.status !== "open" || annotation.orphaned === true) continue;
    const recorded = (annotation.payload as ThreadContextStamp).blockHash;
    if (recorded === undefined) continue;
    index ??= createAnchoredBlockIndex(content, commentRegions);
    const now = index.hashFor(annotation);
    if (now !== null && now !== recorded) annotation.contextChanged = true;
  }
}

/** One open marker whose anchored quote a save left with nothing to point at (issue #453). */
export interface OrphanedMarker {
  markerId: string;
  type: Annotation["type"];
  quote: string;
}

/**
 * The OPEN markers in `content` whose anchored quote no longer occurs in the
 * prose — the same verdict `buildReadResult` stamps as `orphaned: true`. A
 * marker with no quote (a document-level ask, a block marker) is never listed:
 * it anchors to nothing, so nothing can be removed from under it. Markerless
 * formats have no markers and answer `[]`.
 */
export function findOrphanedMarkers(path: string, content: string): OrphanedMarker[] {
  if (!supportsMarkers(docFormatForPath(path))) return [];
  const { annotations } = parseMarkers(content);
  stampAnchorStaleness(content, annotations);
  const orphaned: OrphanedMarker[] = [];
  for (const annotation of annotations) {
    if (annotation.orphaned !== true || annotation.status !== "open") continue;
    if (annotation.anchor === undefined || annotation.anchor === "") continue;
    orphaned.push({ markerId: annotation.id, type: annotation.type, quote: annotation.anchor });
  }
  return orphaned;
}

/**
 * The additive `orphanedMarkers` field a successful save's response carries
 * (issue #453), shared by the `/v1` PUT route and MCP `save_doc` on both hosts
 * — like `saveBodyHash`, computed from the body the store just accepted. `{}`
 * when nothing is orphaned (or the save is binary), so a clean save's response
 * is unchanged.
 */
export function saveOrphanedMarkersField(
  path: string,
  body: { content?: string; contentBase64?: string },
  /**
   * Markers the store re-anchored on this save (issue #1295, the save
   * result's `reanchoredMarkers`). The caller computes orphans from the body
   * it SENT, which still carries their old quotes; the stored bytes moved
   * them, so they are never reported orphaned.
   */
  excludeMarkerIds: readonly string[] = []
): { orphanedMarkers?: OrphanedMarker[] } {
  const resolved = resolveSaveContent(path, body);
  if (!resolved.ok || resolved.kind !== "text") return {};
  const excluded = new Set(excludeMarkerIds);
  const orphanedMarkers = findOrphanedMarkers(path, resolved.content).filter((m) => !excluded.has(m.markerId));
  return orphanedMarkers.length > 0 ? { orphanedMarkers } : {};
}

/** How much of the read a caller needs (#1642): `DocStore.read`'s own options. */
export type BuildReadOptions = DocReadOptions;

/**
 * Assemble the wire ReadResult. Marker-capable prose is parsed and stamped as
 * below; markerless text formats return literal source/data and empty marker
 * metadata without invoking the marker parser.
 *
 * Stamps `orphaned` and `payloadInvalid` on suggestion annotations so a
 * reload reports the same staleness/malformation the client would hit on
 * accept — the web client's Accept button gates on these response-only
 * fields and must not stay enabled for a suggestion that would fail on the
 * server (409 suggestion_orphaned, or 400 bad_request for a malformed
 * payload). Since issue #453 it also stamps `orphaned` on any OPEN marker whose
 * quote is gone — see stampAnchorStaleness — which is what lands such a marker
 * in the web panel's "Orphaned comments" section instead of the live list.
 *
 * `orphaned` uses resolveAnchor with the same options decideSuggestion's
 * accept path uses (findCommentRegions + minSurvivingFraction: 1,
 * nearOffset: the marker's own position), but resolved against
 * marker-INCLUSIVE content (`content`, which still contains the marker's
 * own `<!-- @draftmesh{...} --> ` span) rather than the marker-STRIPPED
 * content decideSuggestion re-anchors against after removeMarkerSpan. The
 * orphaned VERDICT is nevertheless identical between the two: with
 * minSurvivingFraction: 1 the verdict depends only on whether an exact,
 * outside-comment-regions match for the quote exists somewhere in the
 * content — the marker's own span is itself inside a comment region (so
 * findCommentRegions excludes it from candidate occurrences either way),
 * and `nearOffset` only ever selects WHICH occurrence wins when several
 * exist, never WHETHER one exists. So the presence/absence of the marker's
 * few extra bytes cannot flip orphaned true/false, only (in principle)
 * which duplicate occurrence orphaned:false would point at — a distinction
 * this field doesn't expose.
 */
export function buildReadResult(
  path: string,
  content: string,
  versionId: string,
  opts: BuildReadOptions = {}
): TextReadResult {
  if (!supportsMarkers(docFormatForPath(path))) {
    return {
      encoding: "text",
      path,
      content,
      markers: [],
      degradedCount: 0,
      duplicateIdCount: 0,
      versionId,
      contentHash: textContentHash(path, content),
    };
  }
  const parsed = parseMarkers(content);
  const commentRegions = stampAnchorStaleness(content, parsed.annotations);
  if (opts.threadContext !== false && measuresThreadContext(path)) {
    stampContextChanged(content, parsed.annotations, commentRegions);
  }

  return {
    encoding: "text",
    path,
    content,
    markers: parsed.annotations,
    degradedCount: parsed.degradedCount,
    duplicateIdCount: parsed.duplicateIdCount,
    versionId,
    contentHash: textContentHash(path, content),
  };
}

/**
 * Assemble the wire read of a binary-format document (issue #139): the exact
 * stored bytes, their size, and the raw-bytes hash — computed in this one
 * place so both stores report identical hashes for identical bytes (I2). No
 * marker parsing touches the bytes, ever.
 */
export function buildBinaryReadResult(path: string, bytes: Uint8Array, versionId: string): BinaryReadResult {
  return {
    encoding: "binary",
    path,
    bytes,
    byteSize: bytes.byteLength,
    versionId,
    contentHash: binaryContentHash(bytes),
  };
}
