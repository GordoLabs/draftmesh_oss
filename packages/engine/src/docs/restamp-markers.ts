// ---------------------------------------------------------------------------
// Re-stamp introduced markers to the writer (issue #1102, spec
// specs/marker-restamp-on-ingest-design.md). A marker is bytes in the file, so
// content arriving through a save or a sync push can carry an envelope stamped
// as anyone. Every cloud ingest door runs the incoming bytes through this one
// function before they are committed (or, for sync, in the commit right after):
//
//   - an envelope the stored state already holds keeps its STORED stamp (and an
//     approval keeps its whole stored record: a decision changes only through
//     recordApproval); payload, status and anchor changes on any other type
//     pass, because a writer already holds `edit` (#1067);
//   - an envelope the stored state does not hold is INTRODUCED and takes the
//     writer's stamp — never refused, never marked unverified (owner decision,
//     2026-10-19);
//   - replies follow the same rule one level down.
//
// Byte-precise: only the envelopes whose stamp actually changes are
// re-serialized; every other byte is returned untouched. Pure — no I/O.
// ---------------------------------------------------------------------------

import { findMarkerRegions, parseMarkers, serializeMarker } from "@draftmesh/contracts";
import type { Annotation, MarkerReply, PrincipalKind, PrincipalRef } from "@draftmesh/contracts";

/** The verified principal behind the write: never a wire field. */
export interface RestampWriter {
  author: string;
  principalId?: string;
  principalKind: PrincipalKind;
  /**
   * Phase 4: the person an agent writer works for, from the host's verified
   * actor (`MarkerAuthorStamp.onBehalfOf`). An introduced envelope or reply
   * takes it when the writer is an agent; it is never read from the wire.
   */
  onBehalfOf?: PrincipalRef;
}

export interface RestampResult {
  /** Every incoming path, with its re-stamped bytes (unchanged paths are returned as given). */
  files: Record<string, string>;
  /** Envelopes and replies whose stamp this call changed. */
  restamped: number;
  /** Ids of the envelopes this call rewrote, for the commit trailer. */
  markerIds: string[];
}

interface Region {
  start: number;
  end: number;
  raw: string;
  annotation: Annotation;
  key: string;
}

/**
 * Who an envelope or reply is attributed to. Phase 4: `onBehalfOf` is part of
 * the stamp, so a stored marker restores its stored value (absent stays
 * absent) and an introduced one takes the writer's — a save can neither forge
 * nor rewrite the member an agent acted for.
 */
type Stamp = { author: string | null; principalId?: string; principalKind?: PrincipalKind; onBehalfOf?: PrincipalRef };

/** A claimed agent name longer than this is cut before "(via …)" is added. */
const MAX_CLAIMED_NAME = 120;

/**
 * Re-stamp every introduced envelope and reply in `incoming` to `writer`, and
 * restore the stored stamp on every envelope `stored` already holds.
 *
 * `incoming` is every marker-capable path the write carries (path → text).
 * `stored` is the stored text of every path the write touches, deleted paths
 * included, so a marker moved between documents inside ONE write keeps its
 * stamp. A move split across two writes is re-stamped to whoever pasted it
 * (spec D2).
 */
export function restampIntroducedMarkers(
  incoming: Readonly<Record<string, string>>,
  stored: readonly string[],
  writer: RestampWriter
): RestampResult {
  const pool = new Map<string, Region[]>();
  for (const content of stored) {
    for (const region of regionsOf(content)) {
      const list = pool.get(region.key);
      if (list === undefined) pool.set(region.key, [region]);
      else list.push(region);
    }
  }

  const perPath = Object.entries(incoming).map(([path, content]) => ({
    path,
    content,
    regions: regionsOf(content),
  }));

  // An incoming occurrence is matched to a stored one first by identical bytes,
  // then in document order; occurrences beyond the stored count are
  // introduced (spec D4: a pasted duplicate of someone's comment).
  const matched = new Map<Region, Region>();
  const claim = (region: Region, pick: (candidates: Region[]) => number): void => {
    const candidates = pool.get(region.key);
    if (candidates === undefined || candidates.length === 0) return;
    const index = pick(candidates);
    if (index < 0) return;
    matched.set(region, candidates[index]!);
    candidates.splice(index, 1);
  };
  for (const { regions } of perPath) {
    for (const region of regions) claim(region, (c) => c.findIndex((s) => s.raw === region.raw));
  }
  for (const { regions } of perPath) {
    for (const region of regions) if (!matched.has(region)) claim(region, () => 0);
  }

  const files: Record<string, string> = {};
  let restamped = 0;
  const markerIds: string[] = [];
  for (const { path, content, regions } of perPath) {
    let out = "";
    let cursor = 0;
    for (const region of regions) {
      const storedRegion = matched.get(region);
      // A changed TYPE on a stored id is a new marker wearing an old byline
      // (a comment turned into an approval): introduced, not matched.
      const prior =
        storedRegion !== undefined && storedRegion.annotation.type === region.annotation.type
          ? storedRegion.annotation
          : undefined;
      const { annotation, changes } = restampOne(region.annotation, prior, writer);
      if (changes === 0) continue;
      out += content.slice(cursor, region.start) + serializeTotal(annotation);
      cursor = region.end;
      restamped += changes;
      markerIds.push(annotation.id);
    }
    files[path] = cursor === 0 ? content : out + content.slice(cursor);
  }
  return { files, restamped, markerIds };
}

/** Everything an approval records: all of it but where it sits and the replies under it. */
function approvalRecord(m: Annotation): string {
  return JSON.stringify([
    m.id, stampOf(m), m.timestamp ?? null, m.status, m.payload,
    m.assignedTo ?? null, m.mentions ?? null, m.requires ?? null,
  ]);
}

/**
 * The sign-offs in `after` that `before` does not hold exactly as they stand: new ones, altered
 * ones, and copies beyond the held count. Judged on the bytes about to be committed, with the
 * parser every reader uses.
 */
export function introducedApprovals(
  before: readonly Annotation[],
  after: readonly Annotation[]
): Annotation[] {
  const held = new Map<string, number>();
  for (const m of before) {
    if (m.type === "approval") held.set(approvalRecord(m), (held.get(approvalRecord(m)) ?? 0) + 1);
  }
  return after.filter((m) => {
    if (m.type !== "approval") return false;
    const left = held.get(approvalRecord(m)) ?? 0;
    held.set(approvalRecord(m), left - 1);
    return left <= 0;
  });
}

/** Stands in for `-->` while serializing; JSON-encodes to an escaped, unforgeable run. */
const ARROW_MASK = "\u0000dm-arrow\u0000";
const ARROW_MASK_JSON = JSON.stringify(ARROW_MASK).slice(1, -1);

/**
 * `serializeMarker`, made total. It refuses a body containing `-->`, but a
 * hand-written envelope can carry one as `--\u003e` (it parses to `-->`), and
 * skipping the rewrite would leave that envelope's forged stamp in place. The
 * arrow is masked, serialized, and written back as the JSON escape, so the
 * marker round-trips with its text intact and the comment cannot end early.
 */
function serializeTotal(annotation: Annotation): string {
  const direct = serializeMarker(annotation);
  if (direct.ok) return direct.marker;
  const masked = serializeMarker(mapStrings(annotation, (v) => v.replaceAll("-->", ARROW_MASK)));
  if (!masked.ok) throw new Error(`restamp: marker ${annotation.id} cannot be serialized`);
  return masked.marker.replaceAll(ARROW_MASK_JSON, "--\\u003e");
}

function mapStrings<T>(value: T, f: (v: string) => string): T {
  if (typeof value === "string") return f(value) as T;
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, f)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, f)])) as T;
  }
  return value;
}

/**
 * Every envelope in `content` with the key the re-stamp matches it by (its
 * id, or its exact bytes for a legacy form), in document order. For a caller
 * assembling a stored pool from envelopes rather than whole documents (#1104
 * spec P6, the chain pool).
 */
export function markerEnvelopes(content: string): { key: string; raw: string }[] {
  return regionsOf(content).map(({ key, raw }) => ({ key, raw }));
}

function regionsOf(content: string): Region[] {
  const regions: Region[] = [];
  for (const { start, end } of findMarkerRegions(content)) {
    const raw = content.slice(start, end);
    // Parsed alone, so a legacy form's synthesized id is `legacy-0` /
    // `mdredline-0` whatever its offset; such a marker is keyed by its bytes.
    const annotation = parseMarkers(raw).annotations[0];
    if (annotation === undefined) continue;
    const implicitId = /^(legacy|mdredline)-0$/.test(annotation.id);
    regions.push({
      start,
      end,
      raw,
      annotation,
      // The type is part of the key, so a comment wearing an approval's id cannot claim its stored copy.
      key: implicitId ? `raw:${raw}` : `${annotation.type}:${annotation.id}`,
    });
  }
  return regions;
}

function restampOne(
  incoming: Annotation,
  prior: Annotation | undefined,
  writer: RestampWriter
): { annotation: Annotation; changes: number } {
  let changes = 0;
  const target: Stamp = prior !== undefined ? stampOf(prior) : writerStampFor(incoming, writer);
  let annotation: Annotation = incoming;
  if (!sameStamp(stampOf(incoming), target)) {
    annotation = withStamp(annotation, target);
    changes++;
  }

  // An approval keeps its reviewer's byline, so everything it records (the
  // decision, the content it covers, when, the note, #887's `seat`) stays as
  // they recorded it: rewriting it here would sign off in their name.
  if (prior !== undefined && prior.type === "approval" && approvalRecord(annotation) !== approvalRecord(prior)) {
    annotation = { ...prior, replies: incoming.replies, spliceByteOffset: incoming.spliceByteOffset };
    changes++;
  }

  const storedReplies = prior !== undefined ? [...prior.replies] : [];
  let repliesChanged = false;
  const replies = annotation.replies.map((reply) => {
    const index =
      reply.id !== undefined
        ? storedReplies.findIndex((s) => s.id === reply.id)
        : storedReplies.findIndex(
            (s) =>
              s.id === undefined &&
              // Its re-stamped name counts too, or a second pass would match a
              // stored reply the first pass stamped past (lemma L2, #1104).
              (s.author === reply.author || s.author === writerStampFor(reply, writer).author) &&
              s.text === reply.text &&
              s.timestamp === reply.timestamp
          );
    const replyTarget = index >= 0 ? stampOf(storedReplies.splice(index, 1)[0]!) : writerStampFor(reply, writer);
    if (sameStamp(stampOf(reply), replyTarget)) return reply;
    repliesChanged = true;
    changes++;
    return withStamp(reply, replyTarget);
  });
  if (repliesChanged) annotation = { ...annotation, replies };
  return { annotation, changes };
}

/**
 * The stamp an introduced envelope or reply takes. A claimed agent keeps its
 * kind and name with the writer named beside it — "Claude (via Dana)" —
 * mirroring the `(API token)` stamp: the writer is always named, so a claimed
 * name impersonates nobody (spec D3).
 */
function writerStampFor(claim: Stamp, writer: RestampWriter): Stamp {
  const base: Stamp = {
    author: safeName(writer.author),
    ...(writer.principalId !== undefined ? { principalId: writer.principalId } : {}),
    principalKind: writer.principalKind,
    ...(writer.principalKind === "agent" && writer.onBehalfOf !== undefined ? { onBehalfOf: writer.onBehalfOf } : {}),
  };
  if (claim.principalKind !== "agent" || writer.principalKind === "agent") return base;
  // A claimed agent under a person's write works for nobody the host verified.
  // Escape, cut, then trim: each step is then a no-op on its own output.
  const claimed = safeName(claimedAgentName(claim.author ?? "", writer.author)).slice(0, MAX_CLAIMED_NAME).trim();
  if (claimed === "") return base;
  return { ...base, author: safeName(`${claimed} (via ${writer.author})`), principalKind: "agent" };
}

/**
 * The agent name inside a claimed author, with any `(via …)` dropped. This
 * writer's own suffix is cut exactly first, so a display holding parentheses
 * ("Dana (Ops)") is not stacked a second time: the function is idempotent
 * for every writer display (#1104 spec F2, lemma L2), which device pre-stamping
 * relies on to agree with the server byte-for-byte.
 */
function claimedAgentName(author: string, writerAuthor: string): string {
  const own = safeName(` (via ${writerAuthor})`);
  const trimmed = author.trimEnd();
  if (trimmed.endsWith(own)) return trimmed.slice(0, -own.length);
  return author.replace(/\s*\(via [^()]*\)\s*$/, "");
}

/** A name never carries the sequence that would end the HTML comment early. */
function safeName(name: string): string {
  return name.replaceAll("-->", "-- >");
}

function stampOf(value: Stamp): Stamp {
  return {
    author: value.author,
    ...(value.principalId !== undefined ? { principalId: value.principalId } : {}),
    ...(value.principalKind !== undefined ? { principalKind: value.principalKind } : {}),
    ...(value.onBehalfOf !== undefined ? { onBehalfOf: value.onBehalfOf } : {}),
  };
}

function sameStamp(a: Stamp, b: Stamp): boolean {
  return (
    a.author === b.author &&
    a.principalId === b.principalId &&
    a.principalKind === b.principalKind &&
    sameRef(a.onBehalfOf, b.onBehalfOf)
  );
}

function sameRef(a: PrincipalRef | undefined, b: PrincipalRef | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.name === b.name && a.principalId === b.principalId && a.principalKind === b.principalKind && a.groupId === b.groupId;
}

function withStamp<T extends Annotation | MarkerReply>(value: T, stamp: Stamp): T {
  const { author: _a, principalId: _i, principalKind: _k, onBehalfOf: _o, ...rest } = value;
  return { ...rest, ...stampOf(stamp) } as T;
}
