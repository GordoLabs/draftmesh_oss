/**
 * Document links and decision-table rows for the workspace map (issue #1174,
 * spec `specs/decision-log-document-links-design.md` D2–D4).
 *
 * WHAT IT EXTRACTS, for one Markdown document:
 *  - `links`: every internal link in the BODY (mdast `link` and resolved
 *    `linkReference` nodes) and in every THREAD (the comment text, question
 *    prompt, answer free text, suggestion note, approval/request note, and
 *    every reply), with its resolved target path, fragment, pin (D3 title
 *    grammar), source offset and the source's own anchor (row key or heading
 *    slug). Images, code, external URLs and fragment-only links are not links
 *    here.
 *  - `rows`: each GFM table body row whose FIRST cell is a row key
 *    (`D-004`, `ECO-0142`), unique case-insensitively within the document —
 *    a duplicated key is dropped, never guessed between.
 *  - `headingPins`: one pin per `outlineHeadings` entry, in that order.
 *
 * THE ROW RULE LIVES HERE ONLY (D2). The web never parses tables: it reveals
 * a row through the offsets the map serves. Row keys are never added to
 * `resolveSectionAnchor`, which also draws guest section scope.
 *
 * A thread link's `start` is its marker's offset; its `from` is judged where
 * the thread was written — for a marker after a table, its quote's row
 * (`createThreadAnchors`).
 *
 * OFFSETS are raw `ReadResult.content` indices, markers included — the same
 * coordinates as `WorkspaceMapHeading.start`. The parse runs over the
 * markers-stripped text (so a marker's JSON can never split a table cell or
 * look like a link) and maps every offset back through `stripMarkersWithMap`.
 *
 * PINS (D3) are the first 12 hex digits of a sha256 over markers-stripped
 * text: the row's cells (each trimmed, whitespace collapsed), or the section
 * slice. A comment added to a row or section leaves its pin alone; an edit to
 * its prose moves it. The whole-document pin is the entry's own `contentHash`.
 * Only the host computes pins; clients copy them.
 *
 * COST: one mdast + gfm parse of the document, run only when the sweep
 * re-extracts a document (its bytes moved), never on a warm read. The row-key
 * pattern runs only over a trimmed first cell of at most 64 characters. The
 * parse is linear on tables from micromark-extension-gfm-table 2.1.2 (#1675:
 * 2.1.1's EditMap made one 2,000-row table cost seconds); micromark itself is
 * still superlinear on ONE huge paragraph dense with inline constructs
 * (thousands of `[`, `*` or autolinks without a blank line), which #1675
 * measured and left open.
 */
import { createHash } from "node:crypto";
import type { Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  findCommentRegions,
  isListableDocPath,
  parseMarkers,
  resolveDocRelativePath,
  tableBeforeMarker,
  type Annotation,
  type CommentRegion,
  type TableSpan,
  type WorkspaceMapHeading,
  type WorkspaceMapLinkFact,
  type WorkspaceMapRow,
} from "@draftmesh/contracts";
import { stripMarkers, stripMarkersWithMap } from "./strip-markers.js";
import { clampSummary } from "./summary-text.js";

/** Most links recorded per document, body and threads together (D4). */
export const DOC_LINKS_MAX = 200;
/** Most keyed rows recorded per document (D4). */
export const DOC_ROWS_MAX = 500;
/** A row label's length cap, in characters. */
export const DOC_ROW_LABEL_CHARS = 80;
/** A first cell longer than this (trimmed) is never a row key. */
const ROW_KEY_CELL_MAX = 64;
/** D2's row key: a letter, up to 15 more letters/digits, a dash, 1–6 digits. */
const ROW_KEY_RE = /^[A-Za-z][A-Za-z0-9]{0,15}-[0-9]{1,6}$/;
/** D3's pin grammar, exact: `as of YYYY-MM-DD <12 lowercase hex>`. */
const PIN_TITLE_RE = /^as of (\d{4}-\d{2}-\d{2}) ([0-9a-f]{12})$/;
/** A URL scheme (`https:`, `mailto:`): never an internal link. */
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

const PARSE_OPTIONS = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };

export interface DocLinkFacts {
  links: WorkspaceMapLinkFact[];
  rows: WorkspaceMapRow[];
  /** One pin per heading of `outlineHeadings(content)`, in that order. */
  headingPins: string[];
}

/** First 12 hex digits of sha256 over `text` — the D3 pin. */
export function pinOf(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

/** The whole-document pin: the first 12 hex digits of its `contentHash`. */
export function documentPin(contentHash: string | undefined): string | undefined {
  if (contentHash === undefined || !contentHash.startsWith("sha256:")) return undefined;
  const hex = contentHash.slice("sha256:".length, "sha256:".length + 12);
  return /^[0-9a-f]{12}$/.test(hex) ? hex : undefined;
}

/** Parse a link title as a D3 pin; any other title is an ordinary title. */
export function parsePinTitle(title: string | null | undefined): { pin: string; pinnedOn: string } | undefined {
  if (typeof title !== "string") return undefined;
  const m = PIN_TITLE_RE.exec(title);
  if (m === null) return undefined;
  return { pinnedOn: m[1] as string, pin: m[2] as string };
}

/** Is this trimmed first-cell text a row key? */
export function isRowKey(text: string): boolean {
  return text.length <= ROW_KEY_CELL_MAX && ROW_KEY_RE.test(text);
}

/** Percent-decode once; a malformed escape (`100%.md`) stays literal — `classifyHref`'s rule. */
function decodeOnce(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Resolve an href against the citing document, as a click would: external
 * schemes, protocol-relative URLs and fragment-only links are not internal
 * links; the path is percent-decoded once and must name a listable document.
 */
export function resolveInternalHref(
  citingPath: string,
  href: string
): { target: string; fragment?: string } | undefined {
  const trimmed = href.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) return undefined;
  if (URL_SCHEME_RE.test(trimmed)) return undefined;
  const hashIdx = trimmed.indexOf("#");
  const beforeHash = hashIdx === -1 ? trimmed : trimmed.slice(0, hashIdx);
  const rawFragment = hashIdx === -1 ? "" : trimmed.slice(hashIdx + 1);
  const queryIdx = beforeHash.indexOf("?");
  const pathPart = decodeOnce(queryIdx === -1 ? beforeHash : beforeHash.slice(0, queryIdx));
  if (pathPart === "" || !isListableDocPath(pathPart)) return undefined;
  const target = resolveDocRelativePath(citingPath, pathPart);
  if (target === "") return undefined;
  return rawFragment !== "" ? { target, fragment: rawFragment } : { target };
}

interface RawLink {
  href: string;
  title: string | null | undefined;
  /** Offset in the parsed text. */
  offset: number;
}

function normalizeLabel(label: string): string {
  return label.replace(/\s+/g, " ").trim().toLowerCase();
}

/** Every `link` and resolved `linkReference` in a tree, in document order. */
function collectLinks(root: Root): RawLink[] {
  const definitions = new Map<string, { url: string; title: string | null | undefined }>();
  const visitDefs = (node: Nodes): void => {
    if (node.type === "definition") {
      const key = normalizeLabel(node.label ?? node.identifier);
      // CommonMark: the FIRST definition of a label wins.
      if (!definitions.has(key)) definitions.set(key, { url: node.url, title: node.title });
      return;
    }
    if ("children" in node) for (const child of node.children as Nodes[]) visitDefs(child);
  };
  visitDefs(root);

  const out: RawLink[] = [];
  const visit = (node: Nodes): void => {
    if (node.type === "link") {
      out.push({ href: node.url, title: node.title, offset: node.position?.start.offset ?? 0 });
      return;
    }
    if (node.type === "linkReference") {
      const def = definitions.get(normalizeLabel(node.label ?? node.identifier));
      if (def !== undefined) {
        out.push({ href: def.url, title: def.title, offset: node.position?.start.offset ?? 0 });
      }
      return;
    }
    if ("children" in node) for (const child of node.children as Nodes[]) visit(child);
  };
  visit(root);
  return out;
}

/** The text a reader sees in a cell: text and inline code, never html. */
function plainText(node: Nodes, out: string[]): void {
  switch (node.type) {
    case "text":
    case "inlineCode":
      out.push(node.value);
      return;
    case "html":
    case "image":
    case "imageReference":
    case "footnoteReference":
      return;
    case "break":
      out.push(" ");
      return;
    default:
      if ("children" in node) for (const child of node.children as Nodes[]) plainText(child, out);
  }
}

function cellText(node: Nodes): string {
  const out: string[] = [];
  plainText(node, out);
  return out.join("").replace(/\s+/g, " ").trim();
}

interface RowSpan extends WorkspaceMapRow {
  /** Raw-content end of the row. */
  end: number;
}

/** Could this text hold a link or a table at all? Spares the parse when not. */
function mayHoldLinksOrTables(text: string): boolean {
  return text.includes("[") || text.includes("|");
}

/**
 * The links one thread text makes, resolved against the citing document.
 * A thread body is its own small markdown document.
 */
function threadTexts(a: Annotation): string[] {
  const texts: string[] = [];
  const p = a.payload as unknown as Record<string, unknown>;
  for (const key of ["text", "prompt", "free", "note"] as const) {
    const v = p[key];
    if (typeof v === "string" && v !== "") texts.push(v);
  }
  for (const r of a.replies) if (typeof r.text === "string" && r.text !== "") texts.push(r.text);
  return texts;
}

/** Is this a DraftMesh marker, as opposed to an ordinary human `<!-- … -->`? */
function isThread(a: Annotation): boolean {
  return !(a.author === null && a.id.startsWith("plain-"));
}

/** Does `idx` fall inside one of `regions` (document order, as `findCommentRegions` returns them)? */
function inCommentRegion(regions: readonly CommentRegion[], idx: number): boolean {
  let lo = 0;
  let hi = regions.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = regions[mid] as CommentRegion;
    if (idx < r.start) hi = mid - 1;
    else if (idx >= r.end) lo = mid + 1;
    else return true;
  }
  return false;
}

/**
 * Where a thread was WRITTEN, as a raw offset: the start of its quote when the
 * marker sits after a table, else the marker's own offset.
 *
 * A marker on a table cell is placed on its own line after the whole table
 * (`resolveTableSafeOffset`, #1172), so its splice offset is never inside the
 * row it was written on. Its quote is what binds it there: every resolution
 * takes the copy whose end is nearest at or before the marker, which for a
 * table marker is the LAST copy inside the table. The same rule here, so the
 * row named is the row the reader's anchor binds to. A quote with no copy in
 * the table (orphaned) falls back to the marker's own offset.
 *
 * Exact matches only, searched in the table's own text (never the prefix
 * before it, never the erosion search), once per marker. The caller asks only
 * for links that survived the `DOC_LINKS_MAX` cap, so the work is bounded by
 * the cap × the table, whatever the document holds.
 */
interface ThreadAnchors {
  offsetOf(a: Annotation): number;
}

function createThreadAnchors(content: string): ThreadAnchors {
  const regions = findCommentRegions(content);
  const tableCache = new Map<number, TableSpan | null>();
  const tableText = new Map<number, string>();
  const memo = new Map<Annotation, number>();
  const resolve = (a: Annotation): number => {
    const quote = a.anchor;
    if (quote === undefined || quote === "") return a.spliceByteOffset;
    const table = tableBeforeMarker(content, a.spliceByteOffset, regions, tableCache);
    if (table === null) return a.spliceByteOffset;
    let text = tableText.get(table.start);
    if (text === undefined) {
      text = content.slice(table.start, table.end);
      tableText.set(table.start, text);
    }
    for (let i = text.lastIndexOf(quote); i !== -1; i = i === 0 ? -1 : text.lastIndexOf(quote, i - 1)) {
      if (!inCommentRegion(regions, table.start + i)) return table.start + i;
    }
    return a.spliceByteOffset;
  };
  return {
    offsetOf(a) {
      let at = memo.get(a);
      if (at === undefined) {
        at = resolve(a);
        memo.set(a, at);
      }
      return at;
    },
  };
}

/**
 * Extract a Markdown document's links, keyed rows and section pins. Pure and
 * total: any input yields facts (worst case all empty).
 */
export function extractDocLinks(
  path: string,
  content: string,
  headings: readonly WorkspaceMapHeading[]
): DocLinkFacts {
  const headingPins = headings.map((h) => pinOf(stripMarkers(content.slice(h.start, h.start + h.byteSize)).trim()));

  const stripped = stripMarkersWithMap(content);
  const text = stripped.text;
  const rowSpans: RowSpan[] = [];
  const bodyLinks: RawLink[] = [];

  if (mayHoldLinksOrTables(text)) {
    const root = fromMarkdown(text, PARSE_OPTIONS);
    for (const l of collectLinks(root)) bodyLinks.push(l);

    // Keyed rows, with duplicate keys (case-insensitive) dropped entirely.
    const candidates: RowSpan[] = [];
    const seen = new Map<string, number>();
    const visitTables = (node: Nodes): void => {
      if (node.type === "table") {
        node.children.forEach((row, i) => {
          if (i === 0) return; // the header row is never a decision
          const first = row.children[0];
          if (first === undefined || row.position === undefined) return;
          const key = cellText(first);
          if (!isRowKey(key)) return;
          const folded = key.toLowerCase();
          seen.set(folded, (seen.get(folded) ?? 0) + 1);
          const label = clampSummary(
            row.children
              .slice(1)
              .map((c) => cellText(c))
              .filter((t) => t !== "")
              .join(" · "),
            DOC_ROW_LABEL_CHARS
          );
          const cells = row.children.map((c) =>
            c.position === undefined
              ? ""
              : text.slice(c.position.start.offset ?? 0, c.position.end.offset ?? 0).replace(/\s+/g, " ").trim()
          );
          candidates.push({
            key,
            label,
            start: stripped.toSourceStart(row.position.start.offset ?? 0),
            // `toSourceStart`, not `toSourceEnd`: a marker glued to the row's
            // last `|` was removed exactly at this point, and belongs to the row.
            end: stripped.toSourceStart(row.position.end.offset ?? 0),
            pin: pinOf(cells.join("|")),
          });
        });
        return;
      }
      if ("children" in node) for (const child of node.children as Nodes[]) visitTables(child);
    };
    visitTables(root);
    for (const c of candidates) {
      if (rowSpans.length >= DOC_ROWS_MAX) break;
      if (seen.get(c.key.toLowerCase()) === 1) rowSpans.push(c);
    }
  }

  /** The source's own anchor at a raw offset: the row it sits in, else its innermost heading's slug. */
  const anchorAt = (offset: number): string | undefined => {
    for (const r of rowSpans) if (offset >= r.start && offset < r.end) return r.key;
    let slug: string | undefined;
    for (const h of headings) {
      if (offset >= h.start && offset < h.start + h.byteSize) slug = h.slug;
    }
    return slug;
  };

  /** A link fact plus, for a thread link, the marker its `from` is judged by. */
  const links: { fact: WorkspaceMapLinkFact; marker?: Annotation }[] = [];
  const record = (
    raw: RawLink,
    start: number,
    thread?: WorkspaceMapLinkFact["thread"],
    marker?: Annotation
  ): void => {
    const resolved = resolveInternalHref(path, raw.href);
    if (resolved === undefined) return;
    const pin = parsePinTitle(raw.title);
    links.push({
      fact: {
        target: resolved.target,
        ...(resolved.fragment !== undefined ? { fragment: resolved.fragment } : {}),
        ...(pin !== undefined ? { pin: pin.pin, pinnedOn: pin.pinnedOn } : {}),
        start,
        ...(thread !== undefined ? { thread } : {}),
      },
      ...(marker !== undefined ? { marker } : {}),
    });
  };

  for (const raw of bodyLinks) record(raw, stripped.toSourceStart(raw.offset));

  for (const a of parseMarkers(content).annotations) {
    if (!isThread(a)) continue;
    const thread = { markerId: a.id, type: a.type, author: a.author, open: a.status === "open" };
    for (const t of threadTexts(a)) {
      if (!t.includes("[")) continue;
      for (const raw of collectLinks(fromMarkdown(t, PARSE_OPTIONS))) record(raw, a.spliceByteOffset, thread, a);
    }
  }

  // A thread's own anchor, judged once per marker and only for the links
  // that survive the cap; the comment regions and table walks are built
  // only once a kept thread link asks for them.
  let threadAnchors: ThreadAnchors | undefined;
  const at = (l: WorkspaceMapLinkFact, marker: Annotation | undefined): number => {
    if (marker === undefined) return l.start;
    threadAnchors ??= createThreadAnchors(content);
    return threadAnchors.offsetOf(marker);
  };

  // Sorted and capped BEFORE the anchor lookup, so its cost is bounded by
  // the cap whatever the document holds.
  links.sort((x, y) => x.fact.start - y.fact.start);
  const kept = links.slice(0, DOC_LINKS_MAX).map(({ fact: l, marker }) => {
    const from = anchorAt(at(l, marker));
    if (from === undefined) return l;
    const { thread, ...rest } = l;
    return { ...rest, from, ...(thread !== undefined ? { thread } : {}) };
  });
  return {
    links: kept,
    rows: rowSpans.map(({ end: _end, ...row }) => row),
    headingPins,
  };
}
