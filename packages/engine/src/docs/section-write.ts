import {
  formatDescriptorForPath,
  findCommentRegions,
  isMarkerOpenerAt,
  listSectionHeadings,
  nextCommentRegion,
  parseMarkers,
  commentEndAt,
  resolveAnchor,
  resolveSectionAnchor,
  type Annotation,
  type PartialWriteDetail,
} from "@draftmesh/contracts";
import { padMarkerForSplice, planSpliceOffset } from "./marker-ops.js";
import {
  exactQuoteOccurrencesIn,
  rawCommentBytes,
  sameMultiset,
  type PartialWritePlan,
} from "./text-edits.js";

export type { PartialWritePlan } from "./text-edits.js";

export interface SectionWriteInput {
  path: string;
  currentContent: string;
  baseContent: string;
  section?: string;
  content: string;
  append: boolean;
}

/**
 * Whole-save opt-in: require every existing parsed marker envelope to remain
 * byte-identical. A refusal names the existing marker ids whose envelope the
 * submission drops or changes (`missing`, #1244) whenever the two inventories
 * are readable; an ambiguous inventory (degraded or duplicate ids) refuses
 * without it.
 */
export function planWholeSaveMarkerPreservation(
  currentContent: string,
  submittedContent: string
): { ok: true } | { ok: false; missing?: string[] } {
  const current = parseMarkers(currentContent);
  if (current.degradedCount > 0 || current.duplicateIdCount > 0) return { ok: false };

  const required = new Map<string, string[]>();
  for (const marker of current.annotations) {
    const end = commentEndAt(currentContent, marker.spliceByteOffset);
    if (end < 0) return { ok: false };
    const bytes = currentContent.slice(marker.spliceByteOffset, end);
    required.set(bytes, [...(required.get(bytes) ?? []), marker.id]);
  }

  const submitted = parseMarkers(submittedContent);
  if (submitted.degradedCount > 0 || submitted.duplicateIdCount > 0) return { ok: false };
  for (const marker of submitted.annotations) {
    const end = commentEndAt(submittedContent, marker.spliceByteOffset);
    if (end < 0) return { ok: false };
    const bytes = submittedContent.slice(marker.spliceByteOffset, end);
    required.get(bytes)?.shift();
  }
  const missing = [...required.values()].flat();
  return missing.length > 0 ? { ok: false, missing } : { ok: true };
}

interface SelectedSection {
  start: number;
  end: number;
  nested: boolean;
}

interface RawMarkerRegion {
  start: number;
  end: number;
  bytes: string;
}

const MARKER_BYTES_MESSAGE =
  "Marker bytes belong to DraftMesh; keep existing envelopes unchanged and add markers with the marker tools.";

/** Pure D4/D5 planner. The caller still commits the result through ordinary store.save CAS. */
export function planSectionWrite(input: SectionWriteInput): PartialWritePlan {
  if (formatDescriptorForPath(input.path)?.format !== "markdown") {
    return {
      ok: false,
      code: "bad_request",
      detail: "section writes apply to markdown documents only",
    };
  }

  if (input.section === undefined) {
    if (!input.append) return { ok: false, code: "bad_request" };
    return planAppend(input.currentContent, input.content);
  }

  const base = selectSection(input.baseContent, input.section);
  if (!base.ok) return base.plan;
  const current = selectSection(input.currentContent, input.section);
  if (!current.ok) return current.plan;
  const baseBytes = input.baseContent.slice(base.value.start, base.value.end);
  const currentBytes = input.currentContent.slice(current.value.start, current.value.end);
  if (baseBytes !== currentBytes) return { ok: false, code: "precondition_failed", moved: true };

  if (input.append) {
    if (base.value.nested || current.value.nested) {
      return {
        ok: false,
        code: "bad_request",
        detail: "append is not supported for a heading inside a blockquote or list item",
      };
    }
    const localAt = trailingDocumentDecisionInsertion(currentBytes);
    const at = current.value.start + localAt;
    const content = appendAt(input.currentContent, at, input.content);
    if (!sameCommentInventory(input.currentContent, content)) {
      return { ok: false, code: "bad_request", detail: MARKER_BYTES_MESSAGE };
    }
    return { ok: true, content, carriedMarkers: 0 };
  }

  if (input.content === currentBytes) {
    return { ok: true, content: input.currentContent, carriedMarkers: 0 };
  }

  let replacement = input.content;
  if (
    replacement !== "" &&
    currentBytes.endsWith("\n") &&
    current.value.end < input.currentContent.length &&
    !replacement.endsWith("\n")
  ) {
    replacement += "\n";
  }
  return replaceSection(input, current.value, replacement);
}

function selectSection(
  content: string,
  slug: string
): { ok: true; value: SelectedSection } | { ok: false; plan: PartialWritePlan & { ok: false } } {
  const resolved = resolveSectionAnchor(content, { kind: "heading", slug, quote: null });
  if (resolved.status !== "resolved") {
    return {
      ok: false,
      plan: {
        ok: false,
        code: "not_found",
        detail: `no section with slug "${slug}" — read the document's outline (read_workspace_map with its path) for the slugs it has`,
      },
    };
  }
  const headings = listSectionHeadings(content);
  const selected = headings.find((heading) => heading.slug === slug);
  if (selected === undefined) return { ok: false, plan: { ok: false, code: "not_found" } };
  if (headings.filter((heading) => heading.text === selected.text).length !== 1) {
    return { ok: false, plan: { ok: false, code: "precondition_failed" } };
  }
  return {
    ok: true,
    value: { start: resolved.start, end: resolved.end, nested: selected.containerId !== 0 },
  };
}

function replaceSection(
  input: SectionWriteInput,
  section: SelectedSection,
  submitted: string
): PartialWritePlan {
  const oldRegions = rawMarkerRegions(input.currentContent).filter((region) =>
    rangesOverlap(region.start, region.end, section.start, section.end)
  );
  if (oldRegions.some((region) => region.start < section.start || region.end > section.end)) {
    return { ok: false, code: "bad_request", detail: MARKER_BYTES_MESSAGE };
  }

  const submittedRegions = rawMarkerRegions(submitted);
  if (!isSubMultiset(submittedRegions.map((region) => region.bytes), oldRegions.map((region) => region.bytes))) {
    return { ok: false, code: "bad_request", detail: MARKER_BYTES_MESSAGE };
  }

  const parsedByOffset = new Map<number, Annotation>(
    parseMarkers(input.currentContent).annotations.map((marker) => [marker.spliceByteOffset, marker])
  );
  const remainingExplicit = multisetCounts(submittedRegions.map((region) => region.bytes));
  const missing: Array<{ region: RawMarkerRegion; marker: Annotation }> = [];
  const unboundIds: string[] = [];

  for (const region of oldRegions) {
    const explicit = remainingExplicit.get(region.bytes) ?? 0;
    if (explicit > 0) {
      setCount(remainingExplicit, region.bytes, explicit - 1);
    }
    const marker = parsedByOffset.get(region.start);
    if (marker === undefined) {
      if (explicit === 0) return { ok: false, code: "bad_request", detail: MARKER_BYTES_MESSAGE };
      continue;
    }
    const quote = marker.anchor ?? "";
    if (quote !== "" && exactQuoteOccurrencesIn(submitted, quote).length !== 1) {
      if (!unboundIds.includes(marker.id)) unboundIds.push(marker.id);
    }
    if (explicit === 0) missing.push({ region, marker });
  }
  if (unboundIds.length > 0) return markerNotCarried(unboundIds);

  let working = submitted;
  let carriedMarkers = 0;
  for (const entry of missing.filter(({ marker }) => (marker.anchor ?? "") !== "")) {
    const quote = entry.marker.anchor!;
    const occurrence = exactQuoteOccurrencesIn(working, quote)[0];
    if (occurrence === undefined) return markerNotCarried([entry.marker.id]);
    const whole = input.currentContent.slice(0, section.start) + working + input.currentContent.slice(section.end);
    const window = { start: section.start, end: section.start + working.length };
    const absoluteOccurrence = section.start + occurrence;
    const placement = planSpliceOffset(whole, quote, absoluteOccurrence, input.path, {
      withinOffset: absoluteOccurrence,
      searchWindow: window,
      markerType: entry.marker.type,
    });
    if (placement.invalid || placement.ambiguousTable || placement.orphaned || placement.offset < window.start || placement.offset > window.end) {
      return markerNotCarried([entry.marker.id]);
    }
    const localOffset = placement.offset - section.start;
    const padded = padMarkerForSplice(whole, entry.region.bytes, placement.offset, placement.indent);
    working = working.slice(0, localOffset) + padded + working.slice(localOffset);
    carriedMarkers += 1;
  }

  for (const entry of missing.filter(({ marker }) => (marker.anchor ?? "") === "")) {
    if (entry.marker.type !== "approval" && entry.marker.type !== "approval_request") {
      return markerNotCarried([entry.marker.id]);
    }
    const whole = input.currentContent.slice(0, section.start) + working + input.currentContent.slice(section.end);
    const offset = section.start + working.length;
    working += padMarkerForSplice(whole, entry.region.bytes, offset);
    carriedMarkers += 1;
  }

  const content = input.currentContent.slice(0, section.start) + working + input.currentContent.slice(section.end);
  if (!sameCommentInventory(input.currentContent, content)) {
    return { ok: false, code: "bad_request", detail: MARKER_BYTES_MESSAGE };
  }
  const changedWindow = { start: section.start, end: section.start + working.length };
  const finalMarkersByOffset = new Map(
    parseMarkers(content).annotations.map((marker) => [marker.spliceByteOffset, marker])
  );
  const finalRegions = rawMarkerRegions(content);
  for (const region of oldRegions) {
    const oldMarker = parsedByOffset.get(region.start);
    const quote = oldMarker?.anchor ?? "";
    if (oldMarker === undefined || quote === "") continue;
    const intended = exactQuoteOccurrencesIn(content, quote, changedWindow);
    const matchingRegions = finalRegions.filter(
      (candidate) =>
        candidate.bytes === region.bytes &&
        candidate.start >= changedWindow.start &&
        candidate.end <= changedWindow.end
    );
    if (intended.length !== 1 || matchingRegions.length !== 1) {
      return markerNotCarried([oldMarker.id]);
    }
    const finalMarker = finalMarkersByOffset.get(matchingRegions[0]!.start);
    if (finalMarker === undefined) return markerNotCarried([oldMarker.id]);
    const resolved = resolveAnchor(content, quote, findCommentRegions(content), {
      minSurvivingFraction: 1,
      nearOffset: finalMarker.spliceByteOffset,
    });
    if (resolved.orphaned || resolved.fuzzy || resolved.offset !== intended[0]! + quote.length) {
      return markerNotCarried([oldMarker.id]);
    }
  }
  return { ok: true, content, carriedMarkers };
}

function markerNotCarried(markerIds: string[]): PartialWritePlan {
  const detail: PartialWriteDetail = { reason: "marker_not_carried", markerIds };
  return { ok: false, code: "bad_request", detail };
}

function planAppend(current: string, addition: string): PartialWritePlan {
  const at = trailingDocumentDecisionInsertion(current);
  const content = appendAt(current, at, addition);
  if (!sameCommentInventory(current, content)) {
    return { ok: false, code: "bad_request", detail: MARKER_BYTES_MESSAGE };
  }
  return { ok: true, content, carriedMarkers: 0 };
}

function appendAt(content: string, offset: number, addition: string): string {
  if (addition === "") return content;
  const before = content.slice(0, offset);
  const after = content.slice(offset);
  const leading = before === "" || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const trailing = after === "" || addition.endsWith("\n\n") ? "" : addition.endsWith("\n") ? "\n" : "\n\n";
  return before + leading + addition + trailing + after;
}

function trailingDocumentDecisionInsertion(content: string): number {
  const regions = rawMarkerRegions(content);
  const parsedByOffset = new Map<number, Annotation>(
    parseMarkers(content).annotations.map((marker) => [marker.spliceByteOffset, marker])
  );
  let cursor = content.length;
  let insertion = content.length;
  for (let index = regions.length - 1; index >= 0; index -= 1) {
    while (cursor > 0 && /\s/u.test(content[cursor - 1]!)) cursor -= 1;
    const region = regions[index]!;
    if (region.end !== cursor) break;
    const marker = parsedByOffset.get(region.start);
    if (
      marker === undefined ||
      (marker.type !== "approval" && marker.type !== "approval_request") ||
      (marker.anchor ?? "") !== ""
    ) {
      break;
    }
    insertion = region.start;
    cursor = region.start;
  }
  return insertion;
}

function rawMarkerRegions(content: string): RawMarkerRegion[] {
  const regions: RawMarkerRegion[] = [];
  let position = 0;
  while (position < content.length) {
    // The parser's pairing (#1490): a marker past a stray `<!--` is its own
    // region, never part of a plain one.
    const region = nextCommentRegion(content, position);
    const start = region === null ? content.indexOf("<!--", position) : region.start;
    if (start < 0) break;
    const end = region === null ? content.length : region.end;
    if (isMarkerOpenerAt(content, start)) {
      regions.push({ start, end, bytes: content.slice(start, end) });
    }
    if (region === null) break;
    position = end;
  }
  return regions;
}

function sameCommentInventory(before: string, after: string): boolean {
  return sameMultiset(rawCommentBytes(before), rawCommentBytes(after));
}

function isSubMultiset(candidate: readonly string[], allowed: readonly string[]): boolean {
  const counts = multisetCounts(allowed);
  for (const value of candidate) {
    const count = counts.get(value) ?? 0;
    if (count === 0) return false;
    setCount(counts, value, count - 1);
  }
  return true;
}

function multisetCounts(values: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

function setCount(counts: Map<string, number>, value: string, count: number): void {
  if (count === 0) counts.delete(value);
  else counts.set(value, count);
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}
