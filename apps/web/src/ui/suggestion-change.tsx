// SuggestionChange — the ONE suggestion diff renderer (issue #762).
//
// The desktop card, the desktop full change, the phone card and the phone
// review screen all draw a suggestion through this file, so the four surfaces
// cannot disagree about what accepting does. The model is `suggestionLanes`
// (ui/suggestion-diff.ts): op-aware lanes carrying the RAW anchor and the RAW
// replacement — the exact bytes `computeDecideSuggestion` applies.
//
//   insert  → caption "Adds after (same line|new line)", a muted context row
//             (the anchor, unmarked), and a + lane.
//   delete  → "Removes", a − lane.
//   replace → "Replaces", a − lane and a + lane.
//   invalid → the anchor as a context row only, no lanes.
//   table   → #1172 Unit 3: a suggestion on a table's rows, given its
//             `TableSuggestionView` (ui/suggestion-table.ts), renders as a
//             small table instead: the header, then a − row and a + row,
//             captioned "Changes row" / "Adds row" / "Removes row". Only the
//             changed cells carry <del>/<ins>; the others are muted. Rendered
//             only — Source keeps the exact bytes in today's lanes.
//
// Lanes are real <del>/<ins> elements (tests and e2e count them), each with a
// visible −/+ and a visually hidden "Removed text:"/"Added text:" prefix, and
// each carrying its raw string byte for byte in `data-dm-sc-raw`.
//
// Presentation: "rendered" goes through FragmentMarkdown (no render root, no
// heading ids, no sourcepos, inert images); "source" shows the exact bytes in
// <pre class="dm-sc-src">. The card budget is always rendered and clamped by
// `lanePreview` (6 lines; 3 per lane for a replace). Nothing here writes:
// expanding, toggling and clamping are view state only.
//
// MOBILE CHUNK: this module is shared with the phone surface. It imports only
// React, ./markdown-view, ./comment-markdown, ./suggestion-diff,
// ./suggestion-table (a TYPE and `tableViewMarkdown`; its own imports are
// contracts and ./suggestion-diff), a react-markdown TYPE,
// ../workspaces/anchor-display and
// contracts types — see the cleared list in root.tsx before adding anything.

import type { CSSProperties, JSX, ReactNode } from "react";
import { Children, cloneElement, isValidElement, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import type { Components } from "react-markdown";
import type { PrincipalRef } from "@draftmesh/contracts";
import { FragmentMarkdown } from "./markdown-view";
import { CommentMarkdown } from "./comment-markdown";
import {
  CARD_DIFF_LINES,
  lanePreview,
  reasonNeedsClamp,
  reasonText,
  suggestionFullColumns,
  suggestionLanes,
} from "./suggestion-diff";
import type { Segment } from "./suggestion-diff";
import { tableViewMarkdown, type TableSuggestionView } from "./suggestion-table";
import { anchorDisplayText } from "../workspaces/anchor-display";

export type ChangeBudget = "card" | "full";
export type ChangePresentation = "rendered" | "source";
export type ChangeSurface = "desktop" | "phone";

type SuggestionMarkerLike = { type?: string; anchor?: string; payload: unknown };

/** The card-budget context row keeps the last this-many characters. */
const CONTEXT_TAIL_CHARS = 80;
const REPLACE_LANE_LINES = 3;

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Issue #1156: the fixed size of the window an insert anchor is cut from
 * (`INSERT_ANCHOR_MAX_CHARS` in editor/pm/pm-suggest-payload.ts — restated
 * here because this module is in the mobile chunk and may not import the
 * editor). Only the editor's fixed window produces an anchor of EXACTLY this
 * length that starts mid-word: before the snap every full window was this
 * long, and since the snap only its no-boundary fallback is. A snapped or
 * grown window starts on a word boundary, and an agent's quote is whatever
 * length the agent chose.
 */
const INSERT_WINDOW_CHARS = 32;

/**
 * A first code unit that cannot begin a word in running text: a lowercase
 * letter, a digit, a combining mark, or the low half of a split surrogate
 * pair. Prose, headings, list items and agent-quoted sentences start with an
 * uppercase letter, punctuation or whitespace far more often.
 */
const MID_WORD_START = /^(?:[\p{Ll}\p{Nd}\p{M}]|[\uDC00-\uDFFF])/u;

/**
 * The muted one-line context preview: display text, last 80 chars, word-cut.
 *
 * `cutBefore` (insert context only): issue #1156 — anchors stored before the
 * word-boundary snap may begin partway through a word ("uggestion shows who
 * proposed it."). The card has no document text to check that against, so it
 * is a heuristic: a leading "…" is added only when the raw anchor is exactly
 * `INSERT_WINDOW_CHARS` long (the editor's fixed window) AND starts like the
 * middle of a word (`MID_WORD_START`). A whole sentence, an anchor that starts
 * at the block start, a whitespace-led window and a snapped window are shown
 * as is. A 32-character anchor that genuinely starts with a lowercase word
 * still gets the "…" — there is text before it in the document either way.
 */
function contextPreview(anchor: string, cutBefore: boolean): string {
  const display = anchorDisplayText(anchor);
  if (display.length <= CONTEXT_TAIL_CHARS) {
    // The RAW anchor decides: display text is trimmed, so a whitespace-led
    // anchor (cut on a boundary) would otherwise look like a cut word.
    const elide = cutBefore && anchor.length === INSERT_WINDOW_CHARS && display !== "" && MID_WORD_START.test(anchor);
    return elide ? `…${display}` : display;
  }
  let tail = display.slice(display.length - CONTEXT_TAIL_CHARS);
  const space = tail.search(/\s/);
  if (space >= 0 && space < tail.length - 1) tail = tail.slice(space + 1);
  else if (tail.length > 0 && isLowSurrogate(tail.charCodeAt(0))) tail = tail.slice(1);
  return `…${tail}`;
}

function insertCaption(added: string): string {
  return /^\r?\n/.test(added) ? "Adds after (new line)" : "Adds after (same line)";
}

type Edge = { glyph: string; label: string };

function leadingEdge(text: string): Edge | null {
  const c = text[0];
  if (c === undefined || !/\s/.test(c)) return null;
  return c === "\n" || c === "\r"
    ? { glyph: "↵", label: "leading newline" }
    : { glyph: "␣", label: "leading space" };
}

function trailingEdge(text: string): Edge | null {
  const c = text[text.length - 1];
  if (c === undefined || !/\s/.test(c)) return null;
  return c === "\n" || c === "\r"
    ? { glyph: "↵", label: "trailing newline" }
    : { glyph: "␣", label: "trailing space" };
}

function EdgeMarker(props: { edge: Edge }): JSX.Element {
  return (
    <>
      <span className="dm-sc-edge" aria-hidden="true">
        {props.edge.glyph}
      </span>
      <span className="dm-sc-sr">{props.edge.label}</span>
    </>
  );
}

/** Word-marked source text; the marks are spans, never nested del/ins. */
function MarkedSource(props: { segments: Segment[] }): JSX.Element {
  return (
    <>
      {props.segments.map((seg, i) =>
        seg.kind === "same" ? (
          <span key={i}>{seg.text}</span>
        ) : (
          <span key={i} className={seg.kind === "del" ? "dm-sc-word-del" : "dm-sc-word-ins"}>
            {seg.text}
          </span>
        )
      )}
    </>
  );
}

function joined(segments: Segment[]): string {
  return segments.map((s) => s.text).join("");
}

interface LaneProps {
  kind: "del" | "ins";
  raw: string;
  budget: ChangeBudget;
  presentation: ChangePresentation;
  maxLines: number;
  testId: string | undefined;
  /** Source-mode word marks (replace only), already verified to join to `raw`. */
  marks: Segment[] | null;
}

/**
 * True while a card-budget lane's rendered content is taller than its CSS
 * max-height. `lanePreview` counts source lines and characters, never rendered
 * height, so a long wrapped line (or a paragraph margin) can still be cut by
 * the cap; measuring keeps the fade honest in that case too.
 */
function useRenderedOverflow(
  ref: { current: HTMLElement | null },
  active: boolean,
  content: string
): boolean {
  const [overflowing, setOverflowing] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!active || el === null) {
      setOverflowing(false);
      return;
    }
    // 1px slack: sub-pixel rounding must not flag a lane that fits.
    const measure = () => setOverflowing(el.scrollHeight - el.clientHeight > 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // The lane's own box stops growing at the cap; its body keeps growing.
    const body = el.querySelector(".dm-sc-body");
    if (body !== null) ro.observe(body);
    return () => ro.disconnect();
  }, [ref, active, content]);
  return overflowing;
}

function Lane(props: LaneProps): JSX.Element {
  const { kind, raw, budget, presentation } = props;
  const isIns = kind === "ins";
  const laneRef = useRef<HTMLElement | null>(null);
  const overflowing = useRenderedOverflow(laneRef, budget === "card", raw);
  let body: ReactNode;
  let clipped = false;
  if (raw === "") {
    body = <em className="dm-sc-nothing">(nothing)</em>;
  } else if (presentation === "source") {
    body = (
      <pre className="dm-sc-src">
        {props.marks !== null ? <MarkedSource segments={props.marks} /> : raw}
      </pre>
    );
  } else {
    let content = raw;
    if (budget === "card") {
      const cut = lanePreview(raw, props.maxLines);
      content = cut.preview;
      clipped = cut.clipped;
    }
    body = <FragmentMarkdown content={content} />;
  }
  const lead = isIns && raw !== "" ? leadingEdge(raw) : null;
  const trail = isIns && raw !== "" ? trailingEdge(raw) : null;
  const inner = (
    <>
      <span className="dm-sc-mk" aria-hidden="true">
        {isIns ? "+" : "−"}
      </span>
      <span className="dm-sc-sr">{isIns ? "Added text:" : "Removed text:"}</span>
      <div className="dm-sc-body">
        {lead !== null ? <EdgeMarker edge={lead} /> : null}
        {body}
        {trail !== null ? <EdgeMarker edge={trail} /> : null}
      </div>
    </>
  );
  const attrs = {
    "data-dm-sc-raw": raw,
    ...(props.testId !== undefined ? { "data-testid": props.testId } : {}),
    ...(clipped || overflowing ? { "data-dm-sc-clipped": "" } : {}),
  };
  const setRef = (el: HTMLElement | null) => {
    laneRef.current = el;
  };
  return isIns ? (
    <ins ref={setRef} className="dm-sc-lane dm-sc-ins" {...attrs}>
      {inner}
    </ins>
  ) : (
    <del ref={setRef} className="dm-sc-lane dm-sc-del" {...attrs}>
      {inner}
    </del>
  );
}

function ContextRow(props: {
  raw: string;
  budget: ChangeBudget;
  presentation: ChangePresentation;
  /** True for an insert's anchor: text precedes it in the document (see `contextPreview`). */
  cutBefore?: boolean;
}): JSX.Element | null {
  if (props.raw === "") return null;
  let body: ReactNode;
  if (props.budget === "card") body = contextPreview(props.raw, props.cutBefore === true);
  else if (props.presentation === "source") body = <pre className="dm-sc-src">{props.raw}</pre>;
  else body = <FragmentMarkdown content={props.raw} />;
  return (
    <div className="dm-sc-context" data-dm-sc-raw={props.raw}>
      {body}
    </div>
  );
}

type RowKind = "del" | "ins";

/** Which markdown line (1-based, as `tableViewMarkdown` writes it) is which row. */
function rowKindsByLine(view: TableSuggestionView): Map<number, RowKind> {
  const kinds = new Map<number, RowKind>();
  let line = 3;
  if (view.removed !== null) kinds.set(line++, "del");
  if (view.added !== null) kinds.set(line, "ins");
  return kinds;
}

function lineOf(node: unknown): number | null {
  const line = (node as { position?: { start?: { line?: unknown } } } | undefined)?.position?.start?.line;
  return typeof line === "number" ? line : null;
}

/** #1172 Unit 3: the change as a table — header, − row, + row. See the file header. */
function TableLane(props: {
  view: TableSuggestionView;
  budget: ChangeBudget;
  removedRaw: string;
  addedRaw: string;
  laneTestIds: { del?: string; ins?: string } | undefined;
}): JSX.Element {
  const { view, budget, removedRaw, addedRaw, laneTestIds } = props;
  const markdown = useMemo(() => tableViewMarkdown(view), [view]);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const overflowing = useRenderedOverflow(wrapRef, budget === "card", markdown);
  // The table goes through the same GFM parse as the document's, so every
  // cell reads as it does there; these renderers only add the lane's marks.
  // A row is told apart by its source line, never by counting rendered rows.
  const components = useMemo<Components>(() => {
    const kinds = rowKindsByLine(view);
    const changed = new Set(view.changed);
    return {
      table: (p: { children?: ReactNode }) => (
        <table className="dm-sc-table" data-dm-sc-table={view.kind}>
          {p.children}
        </table>
      ),
      tr: (p: { node?: unknown; children?: ReactNode }) => {
        const line = lineOf(p.node);
        const cells = Children.toArray(p.children).filter(isValidElement);
        const kind = line === null ? undefined : kinds.get(line);
        if (kind === undefined) {
          return (
            <tr>
              <td className="dm-sc-mk" aria-hidden="true" />
              {cells}
            </tr>
          );
        }
        const isIns = kind === "ins";
        const testId = isIns ? laneTestIds?.ins : laneTestIds?.del;
        return (
          <tr
            className={isIns ? "dm-sc-trow dm-sc-trow-ins" : "dm-sc-trow dm-sc-trow-del"}
            data-dm-sc-raw={isIns ? addedRaw : removedRaw}
            {...(testId !== undefined ? { "data-testid": testId } : {})}
          >
            <td className="dm-sc-mk" aria-hidden="true">
              {isIns ? "+" : "−"}
            </td>
            {cells.map((cell, i) => {
              const el = cell as ReactElement<{ children?: ReactNode; className?: string }>;
              if (!changed.has(i)) return cloneElement(el, { className: "dm-sc-tcell-same" });
              const inner = el.props.children;
              const empty = inner === undefined || inner === null || inner === "";
              const mark = (
                <>
                  <span className="dm-sc-sr">{isIns ? "Added text:" : "Removed text:"}</span>
                  {empty ? <em className="dm-sc-nothing">(empty)</em> : inner}
                </>
              );
              return cloneElement(
                el,
                { className: "dm-sc-tcell-changed", "data-dm-sc-changed": "" } as Record<string, unknown>,
                isIns ? <ins className="dm-sc-tins">{mark}</ins> : <del className="dm-sc-tdel">{mark}</del>
              );
            })}
          </tr>
        );
      },
    };
  }, [view, removedRaw, addedRaw, laneTestIds?.del, laneTestIds?.ins]);
  return (
    <div ref={wrapRef} className="dm-sc-twrap" {...(overflowing ? { "data-dm-sc-clipped": "" } : {})}>
      <FragmentMarkdown content={markdown} components={components} />
    </div>
  );
}

/** The shared suggestion diff. See the file header. */
export function SuggestionChange(props: {
  marker: SuggestionMarkerLike;
  budget: ChangeBudget;
  /** Default "rendered"; the card budget is ALWAYS rendered. */
  presentation?: ChangePresentation;
  /** Default "desktop". */
  surface?: ChangeSurface;
  laneTestIds?: { del?: string; ins?: string };
  footer?: ReactNode;
  /**
   * #1172 Unit 3: the suggestion's table view, from `tableSuggestionView` over
   * the source its offsets index. Null or absent draws today's lanes.
   */
  table?: TableSuggestionView | null;
}): JSX.Element {
  const { marker, budget } = props;
  const surface = props.surface ?? "desktop";
  const presentation: ChangePresentation =
    budget === "card" ? "rendered" : (props.presentation ?? "rendered");
  const lanes = suggestionLanes(marker);
  const rawAnchor = typeof marker.anchor === "string" ? marker.anchor : "";

  let op: string | undefined;
  if (lanes !== null) op = lanes.op;
  else if (marker.payload !== null && typeof marker.payload === "object") {
    const rawOp = (marker.payload as Record<string, unknown>)["op"];
    if (typeof rawOp === "string") op = rawOp;
  }

  const laneLines = lanes?.op === "replace" ? REPLACE_LANE_LINES : CARD_DIFF_LINES;
  const style = { "--dm-sc-lines": laneLines } as CSSProperties;

  let caption: string | null = null;
  let content: ReactNode;
  const table = props.table ?? null;
  if (lanes !== null && table !== null && presentation === "rendered") {
    caption = table.caption;
    content = (
      <TableLane
        view={table}
        budget={budget}
        removedRaw={lanes.removed ?? lanes.context ?? ""}
        addedRaw={lanes.added ?? ""}
        laneTestIds={props.laneTestIds}
      />
    );
  } else if (lanes === null) {
    content = <ContextRow raw={rawAnchor} budget={budget} presentation={presentation} />;
  } else if (lanes.op === "insert") {
    caption = insertCaption(lanes.added ?? "");
    content = (
      <>
        <ContextRow raw={lanes.context ?? ""} budget={budget} presentation={presentation} cutBefore />
        <Lane
          kind="ins"
          raw={lanes.added ?? ""}
          budget={budget}
          presentation={presentation}
          maxLines={laneLines}
          testId={props.laneTestIds?.ins}
          marks={null}
        />
      </>
    );
  } else if (lanes.op === "delete") {
    caption = "Removes";
    content = (
      <Lane
        kind="del"
        raw={lanes.removed ?? ""}
        budget={budget}
        presentation={presentation}
        maxLines={laneLines}
        testId={props.laneTestIds?.del}
        marks={null}
      />
    );
  } else {
    caption = "Replaces";
    const removed = lanes.removed ?? "";
    const added = lanes.added ?? "";
    let delMarks: Segment[] | null = null;
    let insMarks: Segment[] | null = null;
    if (presentation === "source") {
      const cols = suggestionFullColumns(removed, added);
      // Marks only when they reassemble the exact bytes; otherwise raw text.
      if (joined(cols.before) === removed) delMarks = cols.before;
      if (joined(cols.after) === added) insMarks = cols.after;
    }
    content = (
      <div className="dm-sc-cols">
        <Lane
          kind="del"
          raw={removed}
          budget={budget}
          presentation={presentation}
          maxLines={laneLines}
          testId={props.laneTestIds?.del}
          marks={delMarks}
        />
        <Lane
          kind="ins"
          raw={added}
          budget={budget}
          presentation={presentation}
          maxLines={laneLines}
          testId={props.laneTestIds?.ins}
          marks={insMarks}
        />
      </div>
    );
  }

  return (
    <div
      className="dm-sc"
      data-dm-suggestion-summary=""
      {...(op !== undefined ? { "data-dm-suggestion-op": op } : {})}
      data-dm-sc-budget={budget}
      data-dm-sc-surface={surface}
      data-dm-sc-presentation={presentation}
      {...(table !== null && lanes !== null && presentation === "rendered" ? { "data-dm-sc-table-view": table.kind } : {})}
      style={style}
    >
      {caption !== null ? <p className="dm-sc-caption">{caption}</p> : null}
      {content}
      {props.footer !== undefined && props.footer !== null ? (
        <div className="dm-sc-foot">{props.footer}</div>
      ) : null}
    </div>
  );
}

/**
 * The suggester's reason (`payload.text`), rendered as sanitized markdown with
 * inert images. Null when there is no reason. At the card budget a long reason
 * collapses to 3 lines behind a More/Less toggle, independent of the diff.
 */
export function SuggestionReason(props: {
  marker: { payload: unknown };
  budget: ChangeBudget;
  surface?: ChangeSurface;
  testId?: string;
  mentions?: PrincipalRef[];
}): JSX.Element | null {
  // Hooks before the early return: a marker update can flip the reason
  // between absent and present.
  const bodyId = useId();
  const [collapsed, setCollapsed] = useState(true);
  const reason = reasonText(props.marker);
  if (reason === null) return null;
  const surface = props.surface ?? "desktop";
  const clampable = props.budget === "card" && reasonNeedsClamp(reason);
  const isCollapsed = clampable && collapsed;
  return (
    <div
      className="dm-sc-reason"
      {...(surface === "desktop" ? { "data-dm-suggestion-note": "" } : {})}
      {...(props.testId !== undefined ? { "data-testid": props.testId } : {})}
    >
      <div
        id={bodyId}
        className="dm-sc-reason-body"
        {...(isCollapsed ? { "data-dm-sc-collapsed": "" } : {})}
      >
        <CommentMarkdown content={reason} mentions={props.mentions} inertImages />
      </div>
      {clampable ? (
        <button
          type="button"
          className={`dm-sc-more${surface === "desktop" ? " dm-hit-target" : ""}`}
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          onClick={() => setCollapsed((c) => !c)}
        >
          {collapsed ? "More" : "Less"}
        </button>
      ) : null}
    </div>
  );
}

/** The Rendered | Source segmented control. Holds no state of its own. */
export function PresentationToggle(props: {
  value: ChangePresentation;
  onChange: (v: ChangePresentation) => void;
  surface?: ChangeSurface;
}): JSX.Element {
  const phone = props.surface === "phone";
  const option = (v: ChangePresentation, label: string): JSX.Element => (
    <button type="button" aria-pressed={props.value === v} onClick={() => props.onChange(v)}>
      {label}
    </button>
  );
  return (
    <div
      role="group"
      aria-label="Change view"
      className={`dm-sc-toggle${phone ? " dm-sc-toggle-phone" : ""}`}
    >
      {option("rendered", "Rendered")}
      {option("source", "Source")}
    </div>
  );
}
