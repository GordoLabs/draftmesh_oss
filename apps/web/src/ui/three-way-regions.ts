/**
 * Three-way regions — the disk-conflict ("compare and combine") decomposition.
 *
 * Pure and browser-safe: the only value import is `node-diff3`. Moved here
 * from `packages/engine/src/sync/` with the slice of `conflict-payload.ts` it
 * needs (the marker classifier and the resolution verbs) when the engine's
 * sync code was deleted (#1407 Wave E).
 *
 * WHAT THIS ADDS OVER `buildConflictPayload`
 * ------------------------------------------
 * The sync payload collapses everything that is not a conflict into one
 * "clean" run, because the sync reader only decides conflicts. On the local
 * 412 path the reader's first question is instead *"which lines are the
 * agent's?"*, so this module keeps the provenance of the non-conflicting
 * regions: `same` (nobody changed it), `ours` / `theirs` (exactly one side
 * changed it), `both` (both sides made the identical change — node-diff3's
 * "false conflict").
 *
 * Its `conflict` regions are exactly `diff3Merge`'s conflict parts (what the
 * deleted sync `buildConflictPayload` was built from), with ids numbered in
 * document order. `apps/web/test/three-way-regions.test.ts` asserts that
 * against a `diff3Merge` reference over hand cases and a seeded corpus.
 *
 * TWO DETAILS THAT LOOK LIKE NITS AND ARE NOT
 * -------------------------------------------
 * 1. **Zero lines is not one empty line.** A region side can span zero lines
 *    (a deletion on that side, or an insertion the other side made) and its
 *    joined text is then `""` — which is also what one genuinely empty line
 *    joins to. The two must never be confused: treating a deletion as an empty
 *    line injects a blank line into the combined document, and treating an
 *    empty line as a deletion drops it. So every region carries an explicit
 *    line COUNT per side (`lines` / `baseLines` / `textLines` /
 *    `oursLines` / `theirsLines`), and reassembly contributes nothing at all
 *    for a zero-line side. Read a count, never `text === ""`.
 * 2. **Lines are interned before node-diff3 sees them.** node-diff3 before
 *    3.2.1 bucketed LCS items in a plain object keyed by the item's string
 *    value, so a line spelling `constructor`, `toString` or `__proto__` read an
 *    inherited property off `Object.prototype` and threw (`.push is not a
 *    function`). Both arrays go through ONE shared table into small integers —
 *    one table, not one per side, or the sides would be disjoint and match
 *    nothing. This is the same fix `apps/web/src/ui/conflict-diff.ts` applies
 *    to `diffComm`. node-diff3 fixed this upstream in 3.2.1 and
 *    `buildConflictPayload` now agrees with this module on these inputs
 *    (tested, #1224). Interning stays as defence in depth, and the ids also
 *    feed the cheap false-conflict comparison below.
 */

import { diffIndices } from "node-diff3";

// ---------------------------------------------------------------------------
// Conflict annotations and resolution verbs (from the deleted engine
// sync/conflict-payload.ts)
// ---------------------------------------------------------------------------

/**
 * The annotation types a conflict region can carry a chip for.
 *
 * `question` joined this set with issue #250: questions are produced on every
 * surface now and render with their own chip, so clamping one to `comment`
 * (which this file did until then) would hide from the conflict viewer the one
 * fact the reader most needs — that the annotation in conflict is an open ask.
 */
export type MarkerType = "comment" | "question" | "answer" | "suggestion";

export interface ConflictMarker {
  type: MarkerType;
  author: string | null;
  body: string;
  id?: string;
  timestamp?: string;
}

export interface ConflictAnnotation {
  ours: ConflictMarker | null;
  theirs: ConflictMarker | null;
}

export type ResolutionVerb =
  | "take_ours"
  | "take_theirs"
  | "take_both_ours_first"
  | "take_both_theirs_first"
  | "custom";

export const RESOLUTION_VERBS: ResolutionVerb[] = [
  "take_ours",
  "take_theirs",
  "take_both_ours_first",
  "take_both_theirs_first",
  "custom",
];

// Structured marker token patterns — used to detect whether a side carries a
// structured annotation (and therefore must not fall back to plain-comment parsing
// if the JSON is malformed).
const STRUCTURED_TOKEN_RE =
  /@draftmesh\s*\{|@comment\s*\{|DRAFTMESH_(?:ANSWER|SUGGESTION|QUESTION)\b/i;

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/;

// Extract body text from a typed annotation payload.
function bodyOf(type: string, payload: Record<string, unknown> | undefined): string {
  if (!payload) return "";
  if (type === "answer") {
    const free = payload["free"];
    if (typeof free === "string" && free) return free;
    const selected = payload["selected"];
    if (Array.isArray(selected)) return selected.join(", ");
    return "";
  }
  if (type === "question") {
    const prompt = payload["prompt"];
    return typeof prompt === "string" ? prompt : "";
  }
  if (type === "suggestion") {
    const replacement = payload["replacement"];
    if (typeof replacement === "string") return replacement;
    const op = payload["op"];
    return typeof op === "string" ? op : "";
  }
  // comment and unknown types
  const text = payload["text"];
  return typeof text === "string" ? text : "";
}

// Parse the canonical @draftmesh{…} marker. Returns null if the token is absent
// OR if the JSON is malformed (caller treats malformed structured token as plain content).
function parseDraftmesh(text: string): ConflictMarker | null {
  const m = text.match(/<!--\s*@draftmesh(\{[\s\S]*?\})\s*-->/);
  if (!m || m[1] === undefined) return null;
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(m[1]) as Record<string, unknown>;
  } catch {
    // Malformed JSON inside a structured token — treat as parse failure, not plain comment.
    return null;
  }
  const rawType = typeof o["type"] === "string" ? o["type"] : null;
  if (!rawType) return null;

  // Every type this file can render a chip for passes through; anything else
  // (an `approval`, an `approval_request`, a type a newer build writes) falls
  // back to `comment`, which is the closest safe chip rather than a dropped
  // annotation. `question` stopped being clamped here with issue #250 — see
  // {@link MarkerType}.
  const type: MarkerType =
    rawType === "answer" || rawType === "suggestion" || rawType === "question" ? rawType : "comment";

  const author = typeof o["author"] === "string" ? o["author"] : null;
  const payload = typeof o["payload"] === "object" && o["payload"] !== null
    ? (o["payload"] as Record<string, unknown>)
    : undefined;
  const body = bodyOf(rawType, payload);

  const marker: ConflictMarker = { type, author, body };
  const id = o["id"];
  if (typeof id === "string") marker.id = id;
  const timestamp = o["timestamp"];
  if (typeof timestamp === "string") marker.timestamp = timestamp;
  return marker;
}

// Try to parse a marker from text in any supported format.
// Returns null ONLY when no annotation form is recognisable (truly plain prose).
// Returns null also when a STRUCTURED token is detected but its JSON is malformed —
// the malformed-marker rule requires that case to be treated as plain content, not
// as a legacy plain comment (which would be wrong: the structured token signals intent).
function tryParseMarker(text: string): ConflictMarker | null {
  // 1. Canonical @draftmesh{…}
  if (/<!--\s*@draftmesh\s*\{/.test(text)) {
    // Structured token present — use parseDraftmesh; do NOT fall back to other forms.
    return parseDraftmesh(text);
  }

  // 2. Legacy DRAFTMESH_ANSWER|SUGGESTION|QUESTION: {json}
  const legacy = text.match(
    /<!--\s*DRAFTMESH_(ANSWER|SUGGESTION|QUESTION):\s*([\s\S]*?)\s*-->/i
  );
  if (legacy && legacy[1] !== undefined && legacy[2] !== undefined) {
    const verbRaw = legacy[1].toLowerCase();
    const verb = verbRaw === "answer" ? "answer" : verbRaw === "suggestion" ? "suggestion" : "comment";
    const rawBody = legacy[2];
    let body = rawBody;
    let id: string | undefined;
    try {
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      const questionId = parsed["questionId"];
      const parsedId = parsed["id"];
      id = typeof questionId === "string" ? questionId : typeof parsedId === "string" ? parsedId : undefined;
      const answerFree = typeof parsed["answer"] === "object" && parsed["answer"] !== null
        ? (parsed["answer"] as Record<string, unknown>)["free"]
        : undefined;
      const answerSelected =
        typeof parsed["answer"] === "object" && parsed["answer"] !== null
          ? (parsed["answer"] as Record<string, unknown>)["selected"]
          : undefined;
      const text2 = parsed["text"];
      const free = parsed["free"];
      if (typeof answerFree === "string" && answerFree) {
        body = answerFree;
      } else if (Array.isArray(answerSelected) && (answerSelected as unknown[]).length > 0) {
        body = (answerSelected as unknown[]).join(", ");
      } else if (typeof text2 === "string") {
        body = text2;
      } else if (typeof free === "string") {
        body = free;
      }
    } catch {
      // Non-JSON body: keep raw string as body; malformed legacy body is not a
      // structured-token parse failure — legacy markers have looser format.
    }
    const marker: ConflictMarker = { type: verb, author: "agent", body };
    if (id !== undefined) marker.id = id;
    return marker;
  }

  // 3. md-redline @comment{…}
  if (/<!--\s*@comment\s*\{/.test(text)) {
    const mdr = text.match(/<!--\s*@comment(\{[\s\S]*?\})\s*-->/);
    if (!mdr || mdr[1] === undefined) {
      // Structured token present but JSON extraction failed — malformed marker rule.
      return null;
    }
    try {
      const o = JSON.parse(mdr[1]) as Record<string, unknown>;
      const author = typeof o["author"] === "string" ? o["author"] : null;
      const body = typeof o["text"] === "string" ? o["text"] : "";
      const marker: ConflictMarker = { type: "comment", author, body };
      const id = o["id"];
      if (typeof id === "string") marker.id = id;
      const timestamp = o["timestamp"];
      if (typeof timestamp === "string") marker.timestamp = timestamp;
      return marker;
    } catch {
      // Malformed JSON inside a structured @comment token → plain content rule.
      return null;
    }
  }

  // 4. Plain HTML comment (no structured token) → legacy human comment.
  // This branch is only reached when STRUCTURED_TOKEN_RE would NOT match, so
  // a `<!-- @draftmesh{bad} -->` never lands here.
  if (HTML_COMMENT_RE.test(text)) {
    const plain = text.match(/<!--\s*([\s\S]*?)\s*-->/);
    const body = plain && plain[1] !== undefined ? plain[1] : text.trim();
    return { type: "comment", author: null, body };
  }

  return null;
}

// Determine whether a given text carries a recognisable annotation.
// Returns the parsed marker (non-null) when it does, null otherwise.
// Implements the malformed-marker rule: a structured token with bad JSON → null.
//
// Issue #281: the combine view's conflict chips are built by THIS function,
// never a second classifier.
export function classifyText(text: string): ConflictMarker | null {
  if (!text.trim()) return null;

  // Check for any structured token first. If present and JSON is bad, rule says
  // treat as plain content regardless of whether there is also a plain comment.
  if (STRUCTURED_TOKEN_RE.test(text)) {
    return tryParseMarker(text);
  }

  // No structured token — check for plain HTML comment (legacy human comment).
  if (HTML_COMMENT_RE.test(text)) {
    return tryParseMarker(text);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * One region of the document, in document order.
 *
 * Every `*Lines` field is the number of LINES that side spans here. A count of
 * 0 means the side has no lines in this region at all (the text field is then
 * `""` and must contribute nothing when that side is reassembled).
 */
export type ThreeWayRegion =
  | { kind: "same"; text: string; lines: number }
  | { kind: "ours"; base: string; text: string; baseLines: number; textLines: number }
  | { kind: "theirs"; base: string; text: string; baseLines: number; textLines: number }
  | { kind: "both"; base: string; text: string; baseLines: number; textLines: number }
  | {
      kind: "conflict";
      id: string;
      base: string;
      ours: string;
      theirs: string;
      annotation: ConflictAnnotation | null;
      baseLines: number;
      oursLines: number;
      theirsLines: number;
    };

export interface ThreeWayResult {
  regions: ThreeWayRegion[];
  conflictCount: number;
}

/** The per-conflict decision the combine view holds. */
export interface ThreeWayChoice {
  verb: ResolutionVerb;
  customText: string;
}

// ---------------------------------------------------------------------------
// buildThreeWayRegions
// ---------------------------------------------------------------------------

interface Hunk {
  ab: "a" | "b";
  oStart: number;
  oLength: number;
  abStart: number;
  abLength: number;
}

interface SideBounds {
  abStart: number;
  abEnd: number;
  oStart: number;
  oEnd: number;
}

const VERB_SET: ReadonlySet<string> = new Set<string>(RESOLUTION_VERBS);

function sameNumbers(x: readonly number[], y: readonly number[]): boolean {
  if (x.length !== y.length) return false;
  for (let i = 0; i < x.length; i++) {
    if (x[i] !== y[i]) return false;
  }
  return true;
}

/**
 * Decompose `base` / `ours` / `theirs` into ordered regions.
 *
 * The hunk walk is node-diff3's `diff3MergeRegions` walk, with three
 * deliberate differences:
 *
 * - unchanged base runs are emitted as `same` regions (node-diff3 folds them
 *   into the merged buffer);
 * - a lone hunk becomes an `ours` / `theirs` region carrying BOTH its base
 *   span and the side's replacement — including the `abLength === 0` deletion
 *   hunk, which `diff3MergeRegions` drops entirely because the merged buffer
 *   needs no bytes for it. The combine reader must see a deletion, so it is
 *   kept, with `textLines: 0`;
 * - an overlapping region whose two sides are identical becomes `both` rather
 *   than a conflict — this is `diff3Merge`'s `excludeFalseConflicts` default,
 *   which is the behaviour `buildConflictPayload` inherits.
 */
export function buildThreeWayRegions(base: string, ours: string, theirs: string): ThreeWayResult {
  // Same split as buildConflictPayload, so conflict spans line up exactly.
  const o = base.split("\n");
  const a = ours.split("\n");
  const b = theirs.split("\n");

  // One shared intern table across all three sides (see the file header).
  const ids = new Map<string, number>();
  const intern = (side: readonly string[]): number[] =>
    side.map((line) => {
      let id = ids.get(line);
      if (id === undefined) {
        id = ids.size;
        ids.set(line, id);
      }
      return id;
    });
  const oIds = intern(o);
  const aIds = intern(a);
  const bIds = intern(b);

  const hunks: Hunk[] = [];
  const addHunks = (side: number[], ab: "a" | "b"): void => {
    for (const item of diffIndices(oIds, side)) {
      hunks.push({
        ab,
        oStart: item.buffer1[0],
        oLength: item.buffer1[1],
        abStart: item.buffer2[0],
        abLength: item.buffer2[1],
      });
    }
  };
  addHunks(aIds, "a");
  addHunks(bIds, "b");
  // Stable sort (all `a` hunks were pushed before all `b` hunks), exactly as
  // node-diff3 sorts them — the order decides which side wins ties.
  hunks.sort((x, y) => x.oStart - y.oStart);

  const regions: ThreeWayRegion[] = [];
  let conflictCount = 0;
  let currOffset = 0;

  const advanceTo = (endOffset: number): void => {
    if (endOffset > currOffset) {
      regions.push({
        kind: "same",
        text: o.slice(currOffset, endOffset).join("\n"),
        lines: endOffset - currOffset,
      });
      currOffset = endOffset;
    }
  };

  let cursor = 0;
  while (cursor < hunks.length) {
    const first = hunks[cursor]!;
    cursor += 1;
    const regionStart = first.oStart;
    let regionEnd = first.oStart + first.oLength;
    const regionHunks: Hunk[] = [first];
    advanceTo(regionStart);

    // Pull in every hunk that touches this region (`>` — a hunk starting
    // exactly at regionEnd is part of it).
    while (cursor < hunks.length) {
      const next = hunks[cursor]!;
      if (next.oStart > regionEnd) break;
      regionEnd = Math.max(regionEnd, next.oStart + next.oLength);
      regionHunks.push(next);
      cursor += 1;
    }

    if (regionHunks.length === 1) {
      const side = first.ab === "a" ? a : b;
      regions.push({
        kind: first.ab === "a" ? "ours" : "theirs",
        base: o.slice(first.oStart, first.oStart + first.oLength).join("\n"),
        text: side.slice(first.abStart, first.abStart + first.abLength).join("\n"),
        baseLines: first.oLength,
        textLines: first.abLength,
      });
    } else {
      // A true a/b overlap. Merge all `a` hunks into one span and all `b`
      // hunks into one span, then correct for the skew between the region of
      // `o` each side changed and the region as a whole.
      const bounds: { a: SideBounds; b: SideBounds } = {
        a: { abStart: a.length, abEnd: -1, oStart: o.length, oEnd: -1 },
        b: { abStart: b.length, abEnd: -1, oStart: o.length, oEnd: -1 },
      };
      for (const h of regionHunks) {
        const bnd = bounds[h.ab];
        bnd.abStart = Math.min(h.abStart, bnd.abStart);
        bnd.abEnd = Math.max(h.abStart + h.abLength, bnd.abEnd);
        bnd.oStart = Math.min(h.oStart, bnd.oStart);
        bnd.oEnd = Math.max(h.oStart + h.oLength, bnd.oEnd);
      }
      const aStart = bounds.a.abStart + (regionStart - bounds.a.oStart);
      const aEnd = bounds.a.abEnd + (regionEnd - bounds.a.oEnd);
      const bStart = bounds.b.abStart + (regionStart - bounds.b.oStart);
      const bEnd = bounds.b.abEnd + (regionEnd - bounds.b.oEnd);

      const baseText = o.slice(regionStart, regionEnd).join("\n");
      const baseLines = regionEnd - regionStart;

      if (sameNumbers(aIds.slice(aStart, aEnd), bIds.slice(bStart, bEnd))) {
        // False conflict: both sides made the identical change.
        regions.push({
          kind: "both",
          base: baseText,
          text: a.slice(aStart, aEnd).join("\n"),
          baseLines,
          textLines: aEnd - aStart,
        });
      } else {
        const oursText = a.slice(aStart, aEnd).join("\n");
        const theirsText = b.slice(bStart, bEnd).join("\n");

        conflictCount += 1;
        // Ids are assigned only to real conflicts, in document order — a
        // `both` region must never consume a number, or the ids drift from
        // buildConflictPayload's.
        const id = `c${conflictCount}`;

        const oursMarker = classifyText(oursText);
        const theirsMarker = classifyText(theirsText);
        const annotation: ConflictAnnotation | null =
          oursMarker !== null || theirsMarker !== null
            ? { ours: oursMarker, theirs: theirsMarker }
            : null;

        regions.push({
          kind: "conflict",
          id,
          base: baseText,
          ours: oursText,
          theirs: theirsText,
          annotation,
          baseLines,
          oursLines: aEnd - aStart,
          theirsLines: bEnd - bStart,
        });
      }
    }

    currOffset = regionEnd;
  }

  advanceTo(o.length);

  return { regions, conflictCount };
}

// ---------------------------------------------------------------------------
// assembleThreeWay
// ---------------------------------------------------------------------------

/**
 * Build the combined document from the regions and one choice per conflict.
 *
 * Reassembly is `join("\n")` over line spans — the same contract as the
 * conflict payload's (`Region`'s doc-comment) and `assembleMergedContent`'s.
 * A region side that spans zero lines contributes NOTHING, which is what makes
 * a one-sided deletion come out as a deletion rather than a blank line.
 *
 * Conflict regions are the one exception: their chosen text is pushed
 * unconditionally, exactly as `assembleMergedContent` pushes it, so that the
 * combine path and the sync resolve path produce byte-identical output for the
 * same choices. (That means choosing a side which deleted the passage leaves
 * one blank line, on both paths — the engine's existing behaviour, not a new
 * one, and the test that pins the two together would catch any drift.)
 *
 * Throws a plain `Error` — never returns partial output — when a conflict has
 * no choice, an unknown verb, or a `custom` choice with blank text.
 */
export function assembleThreeWay(
  regions: readonly ThreeWayRegion[],
  choices: ReadonlyMap<string, ThreeWayChoice>
): string {
  const parts: string[] = [];

  for (const region of regions) {
    switch (region.kind) {
      case "same":
        if (region.lines > 0) parts.push(region.text);
        break;
      case "ours":
      case "theirs":
      case "both":
        if (region.textLines > 0) parts.push(region.text);
        break;
      case "conflict": {
        const choice = choices.get(region.id);
        if (choice === undefined) {
          throw new Error(`no choice for conflict region "${region.id}"`);
        }
        if (!VERB_SET.has(choice.verb)) {
          throw new Error(`unknown resolution verb "${String(choice.verb)}" for region "${region.id}"`);
        }
        switch (choice.verb) {
          case "take_ours":
            parts.push(region.ours);
            break;
          case "take_theirs":
            parts.push(region.theirs);
            break;
          case "take_both_ours_first":
            parts.push(region.ours + "\n" + region.theirs);
            break;
          case "take_both_theirs_first":
            parts.push(region.theirs + "\n" + region.ours);
            break;
          case "custom": {
            if (choice.customText.trim() === "") {
              throw new Error(`custom text for conflict region "${region.id}" is empty`);
            }
            parts.push(choice.customText);
            break;
          }
        }
        break;
      }
    }
  }

  return parts.join("\n");
}
