// ---------------------------------------------------------------------------
// Stale-base rebase planning for MCP marker writes (#587 Phase 1, D2/D3 of
// specs/mcp-long-doc-editing-design.md).
//
// A marker write whose baseVersionId is stale is answered 412 by the
// per-document gate. The MCP door may retry it ONCE against the version it has
// just read, but only when the write's meaning provably does not depend on
// which of the two versions it lands in. These pure helpers decide that; they
// never write, and the retry still goes through the ordinary CAS.
//
// Pure content-in/verdict-out, JS-string indices throughout (never byte
// offsets, never a regex over document text). marker-ops.ts is deliberately
// not edited — this module only consumes its exports.
// ---------------------------------------------------------------------------

import { commentEndAt, parseMarkers } from "@draftmesh/contracts";
import type { AuthorStamp } from "./author-stamp.js";
import type { PatchMarkerBody } from "./doc-store.js";
import { computePatchMarker, removeMarkerSpan } from "./marker-ops.js";
import { exactQuoteOccurrences } from "./quote-occurrences.js";

export { exactQuoteOccurrences };

export type AddMarkerRebasePlan =
  | { ok: true; spliceByteOffset: number }
  | { ok: false; occurrences: number };

/**
 * D2: a quote-anchored add (add_comment / ask_question / suggest_edit) may
 * rebase onto `current` iff its quote occurs exactly once (outside marker
 * comments) both at `base` and in `current`. On success the returned
 * `spliceByteOffset` is the occurrence's start in `current` — a valid
 * `withinOffset` for computeAddMarker, since containment includes the start.
 * On refusal `occurrences` is the larger of the two counts.
 */
export function planAddMarkerRebase(base: string, current: string, quote: string): AddMarkerRebasePlan {
  if (quote.length === 0) return { ok: false, occurrences: 0 };
  const atBase = exactQuoteOccurrences(base, quote);
  const now = exactQuoteOccurrences(current, quote);
  const only = now[0];
  if (atBase.length === 1 && now.length === 1 && only !== undefined) {
    return { ok: true, spliceByteOffset: only };
  }
  return { ok: false, occurrences: Math.max(atBase.length, now.length) };
}

export type PatchMarkerRebaseRefusal =
  | "missing"
  | "sign_off"
  | "envelope_changed"
  | "orphaned"
  | "occurrence_moved";

export type PatchMarkerRebasePlan = { ok: true } | { ok: false; reason: PatchMarkerRebaseRefusal };

/**
 * The stamp the position probes patch with. Neither a stamp nor a reply's
 * text has any say in WHERE computePatchMarker re-splices a marker (that is
 * the remove → re-anchor → safe-offset → pad pipeline over the document's
 * prose alone), so a fixed one stands in for the caller's.
 */
const PROBE_STAMP: AuthorStamp = {
  marker: { author: "rebase-probe", principalKind: "agent" },
  commitAuthor: { name: "rebase-probe", email: "rebase-probe@draftmesh.invalid" },
  usedFallback: true,
};

/**
 * D3: a patch-by-id (reply_to_marker / answer_question / set_marker_status)
 * may rebase onto `current` iff the patch would change ONLY the target
 * marker's own envelope bytes in `current` — never move the marker, never
 * touch another byte. Concretely:
 *
 *   - the target exists in both versions with byte-equal envelopes;
 *   - it is not a sign-off target (approval_request / approval: patched in
 *     place under a hash pin and kept strict);
 *   - its quote is still exactly present in both versions (an orphaned
 *     re-anchor re-inserts at the old offset, which a position check alone
 *     would wrongly pass);
 *   - PROBING the real patch pipeline on `current` (computePatchMarker with a
 *     reply) leaves every byte outside the marker's span unchanged, with the
 *     marker at the same start (`patchKeepsOutsideBytes`).
 *
 * An occurrence ORDINAL is deliberately not the test: the same ordinal names
 * different passages once sections are added or removed around the marker,
 * and a re-anchor that lands one passage over is a silent move (#587 R1-1).
 * Probing the exported pipeline rather than re-implementing its private
 * placement helpers is what keeps this check from drifting from the write.
 */
export function planPatchMarkerRebase(
  base: string,
  current: string,
  markerId: string,
  docPath: string = ""
): PatchMarkerRebasePlan {
  const b = locate(base, markerId);
  const c = locate(current, markerId);
  if (b === null || c === null) return { ok: false, reason: "missing" };
  if (isSignOff(b.type) || isSignOff(c.type)) return { ok: false, reason: "sign_off" };
  if (b.envelope !== c.envelope) return { ok: false, reason: "envelope_changed" };
  if (quoteOrphaned(base, b) || quoteOrphaned(current, c)) return { ok: false, reason: "orphaned" };

  const probe = computePatchMarker(
    current,
    markerId,
    { baseVersionId: "rebase-probe", addReply: { text: "rebase-probe" } },
    PROBE_STAMP,
    docPath
  );
  if (!probe.ok) return { ok: false, reason: "missing" };
  if (probe.kind !== "write") return { ok: false, reason: "occurrence_moved" };
  if (probe.orphaned) return { ok: false, reason: "orphaned" };
  if (!patchKeepsOutsideBytes(current, probe.newContent, markerId)) {
    return { ok: false, reason: "occurrence_moved" };
  }
  return { ok: true };
}

/**
 * The post-check every rebased patch must pass, shared by the planner (over
 * its probe) and the MCP door (over the real body, before the retry writes):
 * `rebased` differs from `current` ONLY inside the target marker's envelope.
 * The first marker with `markerId` (the one computePatchMarker targets) must
 * start at the same index in both, the prefix before it must be identical,
 * and everything after its `-->` must be identical. Anything else — a moved
 * marker, a padding newline gained or lost, another byte touched — is false.
 */
export function patchKeepsOutsideBytes(current: string, rebased: string, markerId: string): boolean {
  const c = locate(current, markerId);
  const r = locate(rebased, markerId);
  if (c === null || r === null) return false;
  if (c.start !== r.start) return false;
  if (rebased.slice(0, r.start) !== current.slice(0, c.start)) return false;
  return rebased.slice(r.start + r.envelope.length) === current.slice(c.start + c.envelope.length);
}

/**
 * Door-side belt for D3: run the patch the agent actually asked for over
 * `current` and confirm it is envelope-only. True when the patch would be a
 * noop or an error — the store then answers the same noop or error without
 * writing — and when it is an envelope-only write; false only for a write
 * that would move the marker or touch any byte outside its span.
 */
export function rebasedPatchIsEnvelopeOnly(
  current: string,
  markerId: string,
  body: PatchMarkerBody,
  docPath: string = ""
): boolean {
  const r = computePatchMarker(current, markerId, body, PROBE_STAMP, docPath);
  if (!r.ok || r.kind !== "write") return true;
  if (r.orphaned) return false;
  return patchKeepsOutsideBytes(current, r.newContent, markerId);
}

interface LocatedMarker {
  type: string;
  anchor: string;
  start: number;
  envelope: string;
}

function isSignOff(type: string): boolean {
  return type === "approval_request" || type === "approval";
}

function locate(content: string, markerId: string): LocatedMarker | null {
  // First match, as computePatchMarker targets it.
  const t = parseMarkers(content).annotations.find((a) => a.id === markerId);
  if (t === undefined) return null;
  const start = t.spliceByteOffset;
  const end = commentEndAt(content, start);
  if (end === -1) return null;
  return { type: t.type, anchor: t.anchor ?? "", start, envelope: content.slice(start, end) };
}

/**
 * Whether computePatchMarker's exact-only re-anchor would orphan the marker in
 * `content`: its span removed, its non-empty quote no longer found verbatim
 * outside comments. A doc-level (empty-anchor) marker cannot orphan.
 */
function quoteOrphaned(content: string, t: LocatedMarker): boolean {
  if (t.anchor.length === 0) return false;
  const without = removeMarkerSpan(content, t.start);
  if (without === null) return true;
  return exactQuoteOccurrences(without, t.anchor).length === 0;
}
