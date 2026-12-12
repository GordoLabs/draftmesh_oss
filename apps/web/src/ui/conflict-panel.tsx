// Conflict region views (hosted-only since ADR-040).
//
// The device-sync conflict panel this module once held is gone with the sync
// engine. What remains are the region building blocks the stale-save combine
// view (combine-view.tsx) renders through: the three-band ConflictPanelShell
// clamp, the clean-region context block, the side-by-side region diff, the
// per-region choice row, and the helpers they share.
//
// Vocabulary — only conflict / version / your version / their version / both
// appear in user-facing strings. Git vocabulary NEVER appears in the DOM.
//
// Trust boundary — region text (base / ours / theirs) is DISPLAY-ONLY and
// rendered as plain text. HTML and script inside a region payload are never
// executed.

import type { JSX, ReactNode } from "react";
import { Fragment, useMemo, useState } from "react";
import type {
  ConflictSummary,
  ConflictWirePayload,
  ResolutionChoiceWire,
  ConflictResolutionVerb,
  ConflictRegionWire,
  CleanRegionWire,
} from "@draftmesh/contracts";
import {
  buildSideBySide,
  rowKind,
  type Cell,
  type DiffRow,
  type Segment,
} from "./conflict-diff";

// ---------------------------------------------------------------------------
// Shared layout constants — the clamp every panel state renders through
// ---------------------------------------------------------------------------

/** The bands every root shares; the width arm differs per state (#233). */
const PANEL_ROOT_BASE_CLASSES = "flex min-h-0 flex-col overflow-hidden";
/** Root clamp. Widened from w-80 (storage#75); the document pane is flex-1 min-w-0 and absorbs it. */
const PANEL_ROOT_CLASSES = `${PANEL_ROOT_BASE_CLASSES} w-[28rem] shrink-0`;
/**
 * #233 detail root: the panel TAKES the document area while a decision is being
 * made. flex-1 min-w-0 rather than a fixed width, and deliberately NOT shrink-0
 * — the host has hidden the document section, so there is nothing to shrink for.
 */
const PANEL_ROOT_WIDE_CLASSES = `${PANEL_ROOT_BASE_CLASSES} flex-1 min-w-0`;
/** The one scroll container. Anything outside it stays pinned. */
const PANEL_BODY_CLASSES = "dm-scroll min-h-0 flex-1 overflow-y-auto";
/**
 * Region text clamp — full text stays reachable by scrolling inside it. Grown
 * from max-h-48 (#233): the detail view now has the document area's height.
 */
const REGION_PRE_CLASSES =
  "dm-scroll max-h-96 overflow-y-auto whitespace-pre-wrap text-sm font-mono rounded px-3 py-2 border";
/** The diff grid's own clamp — same rule, applied to the whole two-column grid. */
const DIFF_SCROLL_CLASSES = "dm-scroll max-h-96 overflow-y-auto";

// ---------------------------------------------------------------------------
// Pure helpers — exported for unit testing
// ---------------------------------------------------------------------------

/**
 * Build the ResolutionChoiceWire[] from a map of conflict_id → {verb, customText}.
 * When the verb is "custom" the custom_text field is included only when it is a
 * non-empty string (as required by the wire contract).
 * This is a pure function with no side-effects — safe to unit-test in isolation.
 */
export function buildChoices(
  choices: ReadonlyMap<string, { verb: ConflictResolutionVerb; customText: string }>
): ResolutionChoiceWire[] {
  const result: ResolutionChoiceWire[] = [];
  for (const [conflict_id, { verb, customText }] of choices) {
    const choice: ResolutionChoiceWire = { conflict_id, verb };
    if (verb === "custom" && customText.trim().length > 0) {
      choice.custom_text = customText.trim();
    }
    result.push(choice);
  }
  return result;
}

/**
 * Count the display lines of a region body. A single trailing newline is a
 * separator, not a line — "a\n" is one line, "" is none.
 */
export function countLines(text: string): number {
  const trimmed = text.replace(/\n+$/, "");
  if (trimmed.length === 0) return 0;
  return trimmed.split("\n").length;
}

function lineCountLabel(text: string): string {
  const n = countLines(text);
  return `${n} line${n === 1 ? "" : "s"}`;
}

/**
 * Absolute, short local time for a version column — "Sep 6, 2:41 PM", with the
 * year appended when it is not the current one (#233). Absolute rather than an
 * age, because the question the reader is asking is "which of these is newer,
 * and by how much" — "3h" answers the first but not the second.
 *
 * Returns null for anything that does not parse, and the caller then renders
 * NOTHING: a missing or malformed wire value must never be shown as a date.
 * `now` is injectable so tests can fix the clock without freezing global time.
 */
export function formatConflictTime(iso: string, now: Date = new Date()): string | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const when = new Date(ms);
  const short = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(when);
  return when.getFullYear() === now.getFullYear()
    ? short
    : `${short}, ${when.getFullYear()}`;
}

/**
 * Which side was changed later, when BOTH values parse and they differ.
 * Anything else is "we don't know" — and an unknown never earns a Newer chip.
 */
function newerSideOf(
  oursIso: string | undefined,
  theirsIso: string | undefined
): "ours" | "theirs" | null {
  if (oursIso === undefined || theirsIso === undefined) return null;
  const o = Date.parse(oursIso);
  const t = Date.parse(theirsIso);
  if (Number.isNaN(o) || Number.isNaN(t) || o === t) return null;
  return o > t ? "ours" : "theirs";
}

/** The conflict regions of a payload, in wire order. */
function conflictRegionsOf(payload: ConflictWirePayload): ConflictRegionWire[] {
  return payload.regions.filter((r): r is ConflictRegionWire => r.kind === "conflict");
}

/** #555: which side of a conflict does not have the document at all, if either. */
export type AbsentSide = "ours" | "theirs";

/**
 * #555: the side the payload marks absent (the other device deleted the
 * document, or never had it). Null when both exist — and, defensively, when
 * both flags are set, which the engine never produces.
 */
export function absentSideOf(
  payload: Pick<ConflictWirePayload, "ours_absent" | "theirs_absent">
): AbsentSide | null {
  const ours = payload.ours_absent === true;
  const theirs = payload.theirs_absent === true;
  if (ours === theirs) return null;
  return ours ? "ours" : "theirs";
}

/**
 * #555: will resolving with these verbs DELETE the document? The same rule as
 * the engine's `resolutionDeletesDoc`: one side absent, and every choice takes
 * that side. The resolve response is only a versionId, so the client works
 * this out itself — from the SAME choices it posts.
 */
export function choicesDeleteDoc(
  payload: Pick<ConflictWirePayload, "ours_absent" | "theirs_absent">,
  verbs: readonly ConflictResolutionVerb[]
): boolean {
  const absent = absentSideOf(payload);
  if (absent === null || verbs.length === 0) return false;
  const deleting: ConflictResolutionVerb = absent === "ours" ? "take_ours" : "take_theirs";
  return verbs.every((v) => v === deleting);
}

/**
 * #555: an absent side whose region has no common ancestor never had the
 * document (a path-type-collision divert), rather than having deleted it.
 */
function neverHadDoc(payload: ConflictWirePayload): boolean {
  const first = conflictRegionsOf(payload)[0];
  return first !== undefined && first.base.trim().length === 0;
}

/** #555: the pinned notice for a document one side does not have. */
function absentDocNotice(label: string, neverHad: boolean): string {
  return neverHad
    ? `This document is not in ${label}. Using ${label} deletes it here and on every device; the other version stays in history.`
    : `This document was deleted in ${label}. Using ${label} deletes it here and on every device; both versions stay in history.`;
}

/** A choice is valid when it has a verb, and non-empty text when the verb is custom. */
function isChoiceComplete(choice: ChoiceState | undefined): boolean {
  if (choice == null) return false;
  if (choice.verb === "custom") return choice.customText.trim().length > 0;
  return true;
}

/** How many of this document's conflict regions carry a valid choice. */
function countChosen(
  payload: ConflictWirePayload,
  choices: ReadonlyMap<string, ChoiceState>
): number {
  let n = 0;
  for (const region of conflictRegionsOf(payload)) {
    if (isChoiceComplete(choices.get(region.id))) n += 1;
  }
  return n;
}

/** Plain-language subject for a verb, used to say what a choice will do. */
function verbConsequenceSubject(verb: ConflictResolutionVerb): string {
  switch (verb) {
    case "take_ours":
      return "your version";
    case "take_theirs":
      return "their version";
    case "take_both_ours_first":
    case "take_both_theirs_first":
      return "both versions";
    case "custom":
      return "your custom text";
  }
}

/** Canonical clause order so the sentence reads the same way every time. */
const CONSEQUENCE_VERB_ORDER: ConflictResolutionVerb[] = [
  "take_ours",
  "take_theirs",
  "take_both_ours_first",
  "take_both_theirs_first",
  "custom",
];

/**
 * Say, in plain language, what the current picks will do — computed from the
 * ACTUAL choices, not from a fixed string. Pure; exported for unit testing.
 *
 * e.g. "Your version will be used for 3 conflicts and their version for 2. The
 * file on disk will be updated; both versions stay in history."
 */
export function describeResolutionConsequence(
  choices: ReadonlyMap<string, ChoiceState>,
  /**
   * #555: the payload these choices resolve. Optional so existing callers keep
   * their sentence; when given and the choices pick an absent side, the
   * sentence says the document will be DELETED rather than "updated".
   */
  payload?: ConflictWirePayload
): string {
  if (payload !== undefined) {
    const verbs = [...choices.values()].map((c) => c.verb);
    if (choicesDeleteDoc(payload, verbs)) {
      const subject = verbConsequenceSubject(verbs[0]!);
      const history = neverHadDoc(payload)
        ? "The other version stays in history."
        : "Both versions stay in history.";
      return (
        `${subject.charAt(0).toUpperCase()}${subject.slice(1)} will be used, so this document ` +
        `will be deleted here and on every device. ${history}`
      );
    }
  }
  const counts = new Map<ConflictResolutionVerb, number>();
  for (const { verb } of choices.values()) {
    counts.set(verb, (counts.get(verb) ?? 0) + 1);
  }

  const clauses: string[] = [];
  for (const verb of CONSEQUENCE_VERB_ORDER) {
    const n = counts.get(verb);
    if (n == null || n === 0) continue;
    const subject = verbConsequenceSubject(verb);
    clauses.push(
      clauses.length === 0
        ? `${subject} will be used for ${n} conflict${n === 1 ? "" : "s"}`
        : `${subject} for ${n}`
    );
  }

  const tail = "The file on disk will be updated; both versions stay in history.";
  if (clauses.length === 0) return tail;

  const joined =
    clauses.length === 1
      ? clauses[0]!
      : `${clauses.slice(0, -1).join(", ")} and ${clauses[clauses.length - 1]!}`;
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}. ${tail}`;
}

/**
 * Say what a cross-document bulk resolve will do. Pure; exported for testing.
 * Document counts only — never a conflict id.
 */
export function describeBulkConsequence(
  verb: ConflictResolutionVerb,
  docCount: number,
  /**
   * #555: how many of those documents do not exist in the chosen version, so
   * this run DELETES them. Optional; 0 keeps the pre-#555 sentence.
   */
  deletingCount = 0
): string {
  const subject = verbConsequenceSubject(verb);
  const head = `${subject.charAt(0).toUpperCase()}${subject.slice(1)}`;
  const deleting =
    deletingCount > 0
      ? `${deletingCount} of them ${deletingCount === 1 ? "is" : "are"} not in ${subject} and will be ` +
        "deleted here and on every device. "
      : "";
  return (
    `${head} will be used for every conflict in ${docCount} document${docCount === 1 ? "" : "s"}. ` +
    deleting +
    "The files on disk will be updated; both versions stay in history."
  );
}

// ---------------------------------------------------------------------------
// Verb label map — human-readable, no git vocabulary
// ---------------------------------------------------------------------------

function verbLabel(
  verb: ConflictResolutionVerb,
  oursLabel: string,
  theirsLabel: string,
  /** #555: the side that does not have the document — picking it deletes it. */
  absent: AbsentSide | null = null
): string {
  switch (verb) {
    case "take_ours":
      return absent === "ours" ? `Use ${oursLabel} (delete the document)` : `Use ${oursLabel}`;
    case "take_theirs":
      return absent === "theirs" ? `Use ${theirsLabel} (delete the document)` : `Use ${theirsLabel}`;
    case "take_both_ours_first":
      return `Keep both — ${oursLabel} first`;
    case "take_both_theirs_first":
      return `Keep both — ${theirsLabel} first`;
    case "custom":
      return "Write custom text";
  }
}

// ---------------------------------------------------------------------------
// ConflictPanelShell — the pinned-header / scrollable-body / pinned-footer clamp
// ---------------------------------------------------------------------------

export interface ConflictPanelShellProps {
  label: string;
  header?: ReactNode;
  footer?: ReactNode;
  /** #233: required — every state must be closable, including the empty one. */
  onClose: () => void;
  /**
   * Accessible name of the Close button. Defaults to the sync panel's
   * "Close conflicts"; the combine view (storage#281) passes "Close compare",
   * because what it closes is a comparison, not an open conflict.
   */
  closeLabel?: string;
  /** #233: true only for the detail view, which takes the document area. */
  wide?: boolean;
  children: ReactNode;
}

/**
 * Every panel state renders through this so the clamp is written once. The
 * footer is a SIBLING of the scroll container, never a descendant — that is
 * what keeps the verbs on screen (storage#75).
 *
 * The header band is now ALWAYS rendered (#233): states that carry no heading
 * of their own — loading, failed, empty — still need somewhere to put Close.
 */
export function ConflictPanelShell({
  label,
  header,
  footer,
  onClose,
  closeLabel = "Close conflicts",
  wide,
  children,
}: ConflictPanelShellProps): JSX.Element {
  return (
    <aside
      aria-label={label}
      data-dm-conflict-panel
      className={wide === true ? PANEL_ROOT_WIDE_CLASSES : PANEL_ROOT_CLASSES}
    >
      <div
        data-dm-conflict-header
        className="flex shrink-0 items-start gap-2 border-b border-zinc-200 bg-white px-4 py-3"
      >
        <div className="min-w-0 flex-1">{header ?? null}</div>
        <button
          type="button"
          onClick={onClose}
          aria-label={closeLabel}
          className="shrink-0 rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
        >
          <span aria-hidden="true">✕</span>
        </button>
      </div>
      <div data-dm-conflict-scroll className={PANEL_BODY_CLASSES}>
        <div className="px-4 py-3">{children}</div>
      </div>
      {footer != null ? (
        <div
          data-dm-conflict-actions
          className="shrink-0 border-t border-zinc-200 bg-white px-4 py-3"
        >
          {footer}
        </div>
      ) : null}
    </aside>
  );
}

// ---------------------------------------------------------------------------
// ConflictListRow — one row per ConflictSummary in the summary list
// ---------------------------------------------------------------------------

interface ConflictListRowProps {
  summary: ConflictSummary;
  isSelected: boolean;
  /** How many of this document's conflict regions already carry a valid choice. */
  chosen: number;
  onSelect: () => void;
}

function ConflictListRow({
  summary,
  isSelected,
  chosen,
  onSelect,
}: ConflictListRowProps): JSX.Element {
  const { payload } = summary;
  const count = payload.conflict_count;
  const total = conflictRegionsOf(payload).length;
  const label = `${payload.doc_path} — ${count} conflict${count === 1 ? "" : "s"}`;

  return (
    <li
      className={[
        "[content-visibility:auto]",
        "rounded-lg border px-4 py-3",
        isSelected
          ? "border-zinc-400 bg-zinc-50"
          : "border-zinc-200 bg-white hover:border-zinc-300",
      ].join(" ")}
    >
      <button
        type="button"
        className="w-full text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 focus-visible:ring-offset-2 rounded"
        aria-label={label}
        aria-current={isSelected ? "true" : undefined}
        onClick={onSelect}
      >
        <div className="flex items-start gap-2">
          {isSelected ? (
            <span className="mt-0.5 shrink-0 rounded-full bg-zinc-200 px-2 py-0.5 text-xs font-medium text-zinc-700">
              Reviewing
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-zinc-800 break-all">{payload.doc_path}</p>
            <p className="mt-0.5 text-xs text-zinc-500">
              {count} conflict{count === 1 ? "" : "s"} to resolve
              {chosen > 0 ? (
                <span className="text-zinc-600">
                  {" · "}
                  {chosen} of {total} chosen
                </span>
              ) : null}
            </p>
          </div>
        </div>
      </button>
    </li>
  );
}

// ---------------------------------------------------------------------------
// CleanRegionView — shared context block, collapsed by default when long
// ---------------------------------------------------------------------------

/** Clean regions this short read as context, not as noise — render them inline. */
const CLEAN_REGION_INLINE_MAX_LINES = 4;

export interface CleanRegionViewProps {
  region: CleanRegionWire;
  /**
   * Heading for the block, used both inline and in the collapsed disclosure
   * ("<label> — N lines"). Defaults to the sync panel's "Shared context";
   * the combine view (storage#281) passes "Unchanged".
   */
  label?: string;
}

export function CleanRegionView({
  region,
  label = "Shared context",
}: CleanRegionViewProps): JSX.Element {
  const lines = countLines(region.text);
  const alwaysInline = lines <= CLEAN_REGION_INLINE_MAX_LINES;
  const [expanded, setExpanded] = useState(false);
  const showText = alwaysInline || expanded;

  return (
    <div className="rounded-lg border border-zinc-200 bg-zinc-50 px-4 py-3">
      {alwaysInline ? (
        <p className="dm-section-label mb-1">
          {label}
        </p>
      ) : (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="dm-section-label flex w-full items-center gap-2 text-left hover:text-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500 rounded"
        >
          <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          <span>
            {label} — {lineCountLabel(region.text)}
          </span>
        </button>
      )}
      {/* Plain text only — no innerHTML, no trust boundary crossing */}
      {showText ? (
        <pre
          className={
            REGION_PRE_CLASSES + " mt-1 border-zinc-200 bg-white text-zinc-700"
          }
        >
          {region.text}
        </pre>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ConflictDiffView — the two aligned columns (#233)
// ---------------------------------------------------------------------------

type DiffSide = "ours" | "theirs";

/** Row tints: none for `same`, the #75 border colours per side, red for a deletion. */
function cellClasses(side: DiffSide, kind: NonNullable<Cell>["kind"]): string {
  const base = "m-0 whitespace-pre-wrap break-words rounded px-2 py-1 text-sm font-mono";
  if (kind === "removed") return `${base} bg-red-50 text-red-800 line-through`;
  if (kind === "same") return `${base} text-zinc-600`;
  return side === "ours"
    ? `${base} bg-blue-50 text-zinc-800`
    : `${base} bg-green-50 text-zinc-800`;
}

/**
 * One diff cell. The contents are React TEXT NODES inside <ins>/<del> elements
 * and nothing else — the same trust boundary the old <pre> blocks held. Region
 * text is display-only; no innerHTML anywhere on this path.
 */
function DiffCell({
  cell,
  side,
  showDeletedPlaceholder,
  placeholderText = "Deleted in this version",
}: {
  cell: Cell;
  side: DiffSide;
  /** True only on the FIRST row of a side that is entirely gone. */
  showDeletedPlaceholder: boolean;
  /** #555: "Not in this version" for a side that never had the document. */
  placeholderText?: string;
}): JSX.Element {
  if (cell === null) {
    return (
      <pre
        data-dm-diff-side={side}
        className="m-0 whitespace-pre-wrap break-words rounded px-2 py-1 text-sm italic text-zinc-400"
      >
        {showDeletedPlaceholder ? placeholderText : ""}
      </pre>
    );
  }
  const insClass =
    side === "ours"
      ? "bg-blue-200/70 no-underline"
      : "bg-green-200/70 no-underline";
  return (
    <pre data-dm-diff-side={side} className={cellClasses(side, cell.kind)}>
      {cell.segments.map((seg: Segment, i: number) => {
        if (seg.kind === "ins") {
          return (
            <ins key={i} className={insClass}>
              {seg.text}
            </ins>
          );
        }
        if (seg.kind === "del") {
          return (
            <del key={i} className="bg-red-200/70 line-through">
              {seg.text}
            </del>
          );
        }
        return <Fragment key={i}>{seg.text}</Fragment>;
      })}
    </pre>
  );
}

/** One column header: label, line count, and — only when it parses — a time. */
function DiffColumnHeader({
  label,
  text,
  iso,
  verb,
  newer,
  absentLabel = null,
}: {
  label: string;
  text: string;
  iso: string | undefined;
  /** "saved" for this device's capture time, "synced" for what arrived. */
  verb: "saved" | "synced";
  newer: boolean;
  /**
   * #555: this side does not have the document. Says so ("Deleted" / "Not in
   * this version") in place of a line count — "0 lines" would read as an
   * empty file, which is exactly the confusion the flag exists to end.
   */
  absentLabel?: string | null;
}): JSX.Element {
  const short = iso === undefined ? null : formatConflictTime(iso);
  return (
    <div className="flex flex-wrap items-baseline gap-x-2">
      <p className="text-xs font-medium text-zinc-700">
        {label} — {absentLabel ?? lineCountLabel(text)}
      </p>
      {short !== null && iso !== undefined ? (
        <time
          dateTime={iso}
          title={new Date(iso).toLocaleString()}
          className="text-xs text-zinc-500"
        >
          {verb} {short}
        </time>
      ) : null}
      {newer ? (
        <span className="rounded-full bg-zinc-200 px-1.5 py-0.5 text-[10px] font-medium text-zinc-700">
          Newer
        </span>
      ) : null}
    </div>
  );
}

export interface ConflictDiffViewProps {
  region: ConflictRegionWire;
  /** Payload-level (#233) — every region of one payload shares these two. */
  oursModifiedAt: string | undefined;
  theirsModifiedAt: string | undefined;
  /**
   * #555: payload-level — the side that does not have the document. Optional
   * (the combine view never has one); absent means both sides exist.
   */
  absentSide?: AbsentSide | null;
}

export function ConflictDiffView({
  region,
  oursModifiedAt,
  theirsModifiedAt,
  absentSide = null,
}: ConflictDiffViewProps): JSX.Element {
  const diff = useMemo(
    () => buildSideBySide(region.base, region.ours, region.theirs),
    [region.base, region.ours, region.theirs]
  );
  const [baseOpen, setBaseOpen] = useState(false);

  // Derived from the SAME source as the column line counts, so the placeholder
  // and the header can never disagree about whether a side still exists.
  const oursGone = countLines(region.ours) === 0 || absentSide === "ours";
  const theirsGone = countLines(region.theirs) === 0 || absentSide === "theirs";
  const newer = newerSideOf(oursModifiedAt, theirsModifiedAt);
  const hasBase = region.base.trim().length > 0;
  // #555: the header wording comes from the FLAG, never from a zero line
  // count — a present empty file also has zero lines. With no common
  // ancestor the side never had the document (a path-type-collision divert).
  const absentLabel = hasBase ? "Deleted" : "Not in this version";
  const absentPlaceholder = hasBase ? "Deleted in this version" : "Not in this version";

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-2 gap-2">
        <DiffColumnHeader
          label={region.ours_label}
          text={region.ours}
          iso={oursModifiedAt}
          verb="saved"
          newer={newer === "ours"}
          absentLabel={absentSide === "ours" ? absentLabel : null}
        />
        <DiffColumnHeader
          label={region.theirs_label}
          text={region.theirs}
          iso={theirsModifiedAt}
          verb="synced"
          newer={newer === "theirs"}
          absentLabel={absentSide === "theirs" ? absentLabel : null}
        />
      </div>

      {diff.mode === "too-large" ? (
        <p className="text-xs text-zinc-500">Too large to compare line by line</p>
      ) : null}

      <div className={DIFF_SCROLL_CLASSES}>
        {diff.rows.map((row: DiffRow, index: number) => (
          <div
            key={index}
            data-dm-diff-row={rowKind(row)}
            className="grid grid-cols-2 gap-2"
          >
            <DiffCell
              cell={row.left}
              side="ours"
              showDeletedPlaceholder={oursGone && index === 0}
              {...(absentSide === "ours" ? { placeholderText: absentPlaceholder } : {})}
            />
            <DiffCell
              cell={row.right}
              side="theirs"
              showDeletedPlaceholder={theirsGone && index === 0}
              {...(absentSide === "theirs" ? { placeholderText: absentPlaceholder } : {})}
            />
          </div>
        ))}
      </div>

      {/* The ancestor is embedded in the marks; this keeps the raw text
          reachable for a reader who wants it, without a third column. */}
      {hasBase ? (
        <div>
          <button
            type="button"
            onClick={() => setBaseOpen((v) => !v)}
            aria-expanded={baseOpen}
            className="flex items-center gap-1 rounded text-xs font-medium text-zinc-500 hover:text-zinc-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
          >
            <span aria-hidden="true">{baseOpen ? "▾" : "▸"}</span>
            <span>Show common ancestor</span>
          </button>
          {baseOpen ? (
            <pre className={REGION_PRE_CLASSES + " mt-1 border-zinc-200 bg-white text-zinc-500"}>
              {region.base}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ConflictRegionView — side-by-side two-version view with verb picker
// ---------------------------------------------------------------------------

export interface ConflictRegionViewProps {
  region: ConflictRegionWire;
  availableVerbs: ConflictResolutionVerb[];
  chosen: ChoiceState | undefined;
  onChoose: (verb: ConflictResolutionVerb) => void;
  onCustomText: (text: string) => void;
  /** Payload-level timestamps (#233), passed straight through to the headers. */
  oursModifiedAt: string | undefined;
  theirsModifiedAt: string | undefined;
  /** Registered so "Next unresolved" can bring this region into view. */
  registerRef: (el: HTMLDivElement | null) => void;
  /** #555: payload-level — the side that does not have the document. Optional. */
  absentSide?: AbsentSide | null;
}

export function ConflictRegionView({
  region,
  availableVerbs,
  chosen,
  onChoose,
  onCustomText,
  oursModifiedAt,
  theirsModifiedAt,
  registerRef,
  absentSide = null,
}: ConflictRegionViewProps): JSX.Element {
  const hasAnnotation = region.annotation !== null;

  return (
    <div
      ref={registerRef}
      tabIndex={-1}
      data-dm-conflict-region
      className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 space-y-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
    >
      {/* Header */}
      <p className="dm-section-label text-amber-700">
        Conflict — choose how to resolve
      </p>

      {/* Side by side, with word-level marks (#233) — this replaced the three
          stacked <pre> blocks, which made two 200-word paragraphs differing by
          one clause look identical. */}
      <ConflictDiffView
        region={region}
        oursModifiedAt={oursModifiedAt}
        theirsModifiedAt={theirsModifiedAt}
        absentSide={absentSide}
      />

      {/* Annotation notes stay under their own column, as before. */}
      {hasAnnotation && (region.annotation?.ours != null || region.annotation?.theirs != null) ? (
        <div className="grid grid-cols-2 gap-2">
          <div>
            {region.annotation?.ours != null ? (
              <div className="text-xs text-zinc-500 pl-1">
                <span className="font-medium">Note from {region.ours_label}:</span>{" "}
                {/* annotation body is display-only plain text */}
                {region.annotation.ours.body}
                {region.annotation.ours.author != null ? (
                  <span> — {region.annotation.ours.author}</span>
                ) : null}
              </div>
            ) : null}
          </div>
          <div>
            {region.annotation?.theirs != null ? (
              <div className="text-xs text-zinc-500 pl-1">
                <span className="font-medium">Note from {region.theirs_label}:</span>{" "}
                {region.annotation.theirs.body}
                {region.annotation.theirs.author != null ? (
                  <span> — {region.annotation.theirs.author}</span>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* Verb picker — only the verbs in payload.resolution_verbs, labelled */}
      <fieldset>
        <legend className="text-xs font-semibold text-zinc-700 mb-2">
          Choose how to resolve this conflict:
        </legend>
        {/* #233: a wrapped ROW, not a stack — the diff above wants the height. */}
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {availableVerbs.map((verb) => {
            const id = `verb-${region.id}-${verb}`;
            return (
              <label
                key={verb}
                htmlFor={id}
                className="flex items-center gap-2 cursor-pointer text-sm text-zinc-700"
              >
                <input
                  id={id}
                  type="radio"
                  name={`conflict-region-${region.id}`}
                  value={verb}
                  checked={chosen?.verb === verb}
                  onChange={() => onChoose(verb)}
                  className="accent-zinc-800 focus:ring-2 focus:ring-zinc-500 focus:ring-offset-1"
                />
                {verbLabel(verb, region.ours_label, region.theirs_label, absentSide)}
              </label>
            );
          })}
        </div>
      </fieldset>

      {/* Custom text area — shown only when custom is selected */}
      {chosen?.verb === "custom" ? (
        <div>
          <label
            htmlFor={`custom-text-${region.id}`}
            className="block text-xs font-medium text-zinc-700 mb-1"
          >
            Custom text (required)
          </label>
          <textarea
            id={`custom-text-${region.id}`}
            rows={4}
            value={chosen.customText}
            onChange={(e) => onCustomText(e.target.value)}
            className="w-full rounded-lg border border-zinc-300 px-3 py-2 text-sm font-mono text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-500"
            placeholder="Enter the text to use for this conflict…"
            aria-required="true"
          />
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// ConflictDetailView — full guided resolution view for one ConflictSummary
// ---------------------------------------------------------------------------

export interface ChoiceState {
  verb: ConflictResolutionVerb;
  customText: string;
}
