// ---------------------------------------------------------------------------
// The exported SIGN-OFF RECORD (issue #1186; signer-version-vocabulary D11).
//
// A Word or PDF export used to carry the prose and nothing else: no version
// number, no export time, no trace of who signed. Grace's hand-made "§5
// sign-off table" printed empty because nobody types into it — an approval is
// a marker, never prose (ADR-008 Amendment §A), and the strip rule removes
// every marker before the renderer sees the tree.
//
// This module turns the document's STANDING decisions into mdast nodes that
// `exportDocument` appends after the prose when the caller opts in: a
// heading, a short facts list and one table row per decision. The renderers
// then draw it with their existing heading/list/table code, so there is no
// third layout path. Pure: no IO, no clock, no zone of its own — the host
// passes the version list, the editors, the moment and the reader's zone.
//
// What it reproduces is the decisions AS THE DOCUMENT HOLDS THEM. The strip
// still runs first and no serialized payload is ever printed, but with the
// box ticked the file does now carry decision facts read from the parsed
// approval markers, notes included — an amendment to document-export-design
// D2 ("markers never leave the building"), recorded there.
//
// Three rules it shares rather than re-implements:
//   - the standing set is `standingApprovals` (reviewer-key.ts);
//   - current vs out of date is the daemon's own `contentHash` comparison
//     (I3: the daemon is the hash authority; this never approximates it);
//   - "same text as vK" is `history/same-text.ts`, the one rule every surface
//     prints the clause from.
// ---------------------------------------------------------------------------

import type { ListItem, PhrasingContent, RootContent, Table, TableRow } from "mdast";
import {
  docFormatForPath,
  isGuestPrincipalId,
  listSectionHeadings,
  parseMarkers,
  standingApprovals,
  supportsMarkers,
} from "@draftmesh/contracts";
import type { ApprovalPayload } from "@draftmesh/contracts";
import { textContentHash } from "../docs/content-hash.js";
import { docCurrentVersionOrdinal, docVersionOrdinal } from "../history/version-history.js";
import type { DocVersionIds } from "../history/version-history.js";
import { sameTextClause, sameTextOrdinalsByHash } from "../history/same-text.js";

/** The time zone label used when the caller's zone is absent or unknown. */
export const RECORD_FALLBACK_ZONE = "UTC";

/**
 * One version of the document as the host's history lists it, for the
 * *also edited this text* notice (D13). Newest first, parallel to the whole
 * version list. `delegated` is true for a version carrying `actor` or
 * `onBehalfOf` — an assistant's edit, or a disk edit pushed through someone's
 * account, is never counted as theirs (U2 as built, point 6).
 */
export interface SignoffRecordEditor {
  versionId: string;
  principalId?: string | undefined;
  textChange?: boolean | undefined;
  delegated?: boolean | undefined;
}

export interface SignoffRecordInput {
  /** Workspace-relative document path; printed, and the title's fallback. */
  docPath: string;
  /** The document as stored — markers intact. The record reads them. */
  content: string;
  /**
   * The document's own version list from the served tip (`DocStore.versionIds`),
   * or null when the host cannot number it. It must carry text flags
   * (`classifyText`): a version number counts text versions (#740 D1). An
   * incomplete or unclassified list prints *version number unavailable* (I4:
   * omit, never guess).
   */
  versions?: DocVersionIds | null | undefined;
  /** The `versionId` the export read served, to number the current version. */
  tipVersionId?: string | null | undefined;
  /**
   * The complete per-document history, newest first, for D13. Absent or
   * shorter than the version list ⇒ no *also edited* notice on any row.
   */
  editors?: readonly SignoffRecordEditor[] | null | undefined;
  /** The export moment. */
  now: Date | number;
  /** The reader's IANA zone (`tz=`); invalid or absent falls back to UTC. */
  timeZone?: string | null | undefined;
  /** Which host rendered it: the local tier adds the ADR-007 names caution. */
  host: "local" | "cloud";
}

/** One row of the record, before it becomes a table row. Exported for tests. */
export interface SignoffRecordRow {
  name: string;
  kind: "Person" | "AI agent" | "Guest · unverified";
  external: boolean;
  reviewerSeat: boolean;
  decision: "Approved" | "Changes requested";
  /** `v18`, or null when the host could not number the pin. */
  versionOrdinal: number | null;
  /** K of "same text as vK", or null. */
  sameTextAs: number | null;
  /** ISO timestamp as the marker carries it, or null. */
  at: string | null;
  note: string | null;
  /** The daemon's own hash comparison: the pin against the text as exported. */
  current: boolean;
  alsoEdited: boolean;
}

export interface SignoffRecordFacts {
  title: string;
  docPath: string;
  /** The current version's ordinal, or null (*version number unavailable*). */
  versionOrdinal: number | null;
  /**
   * `sha256:<64 hex>` of the marker-stripped text — the approval pin's rule
   * (`textContentHash`): for a format without markers it is the hash of the
   * file's bytes, exactly as a save reports it.
   */
  fingerprint: string;
  /** False for a format that carries no markers: such a file holds no decisions. */
  markerCapable: boolean;
  exportedAt: string;
  zone: ResolvedZone;
  rows: SignoffRecordRow[];
}

export interface ResolvedZone {
  /** The IANA zone the times are rendered in. */
  id: string;
  /** True when the caller's zone was absent or not one `Intl` knows. */
  fallback: boolean;
}

/**
 * The zone to render in: the caller's when `Intl` accepts it, else UTC,
 * labelled as such. Validation is the platform's own, so a zone this Node
 * build does not know falls back rather than throwing mid-export.
 */
export function resolveRecordZone(timeZone: string | null | undefined): ResolvedZone {
  if (typeof timeZone !== "string" || timeZone.trim() === "") return { id: RECORD_FALLBACK_ZONE, fallback: true };
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
    return { id: resolved, fallback: false };
  } catch {
    return { id: RECORD_FALLBACK_ZONE, fallback: true };
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * A moment in the record's zone: `22 Oct 2026, 14:03 BST (UTC+01:00)`. The
 * short zone name is printed only when the platform has a real one; where it
 * only offers `GMT+1` the parenthetical offset already says it, so the label
 * reads `22 Oct 2026, 14:03 (UTC+01:00)`. Always carries the offset, because a
 * bare abbreviation is ambiguous (CST is three zones).
 */
export function formatZonedMoment(at: Date | number, zone: string): string {
  const date = new Date(at);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? "";
  const month = MONTHS[Number(get("month")) - 1] ?? get("month");
  const shortName = get("timeZoneName");
  const offset = utcOffsetLabel(date, zone);
  const name = /^(GMT|UTC)([+-]|$)/.test(shortName) && shortName !== "UTC" ? "" : shortName;
  const time = `${get("hour")}:${get("minute")}`;
  return `${Number(get("day"))} ${month} ${get("year")}, ${time}${name === "" ? "" : ` ${name}`} (${offset})`;
}

/** `UTC+01:00` / `UTC-05:00` / `UTC+00:00` for `zone` at `date`. */
function utcOffsetLabel(date: Date, zone: string): string {
  const part = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(date)
    .find((p) => p.type === "timeZoneName")?.value;
  // `GMT` alone is the zero offset; `GMT+1` appears on platforms without the
  // padded form. Normalize both to the padded UTC spelling.
  if (part === undefined || part === "GMT" || part === "UTC") return "UTC+00:00";
  const m = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(part);
  if (m === null) return part.replace(/^GMT/, "UTC");
  return `UTC${m[1]}${m[2]!.padStart(2, "0")}:${m[3] ?? "00"}`;
}

/**
 * The document's display title, the guest page's rule (`guestDocTitle`):
 * its level-1 heading when it has exactly one and it comes first, else the
 * file name without its extension. Display text, never slug text, so a
 * marker glued to the heading line never reaches the record.
 */
export function recordDocTitle(content: string, docPath: string): string {
  const headings = listSectionHeadings(content).filter((h) => h.containerId === 0);
  const first = headings[0];
  const h1s = headings.filter((h) => h.level === 1);
  if (first !== undefined && first.level === 1 && h1s.length === 1 && first.displayText.trim() !== "") {
    return first.displayText.trim();
  }
  const segs = docPath.split("/").filter((s) => s.trim() !== "");
  const last = segs[segs.length - 1];
  if (last === undefined) return docPath;
  const stem = last.replace(/\.[^.]*$/, "");
  return stem === "" ? last : stem;
}

/** The facts the record prints — exposed so tests can assert on values, not layout. */
export function signoffRecordFacts(input: SignoffRecordInput): SignoffRecordFacts {
  const zone = resolveRecordZone(input.timeZone);
  const versions = input.versions ?? null;
  // One hash rule with the save response and the approval pin. A format
  // without markers (.json, .js, …) is hashed as bytes, and marker-shaped text
  // inside it is literal source, never a decision — so it gets no rows.
  const markerCapable = supportsMarkers(docFormatForPath(input.docPath));
  const fingerprint = textContentHash(input.docPath, input.content);
  const editors = input.editors ?? null;
  // D13 needs the WHOLE history, flagged: anything less and no row says it.
  const editorsUsable =
    editors !== null &&
    versions !== null &&
    versions.complete &&
    editors.length === versions.ids.length &&
    editors.every((e) => typeof e.textChange === "boolean");

  const rows: SignoffRecordRow[] = [];
  const pinned: { ordinal: number | null; contentHash: string | null }[] = [];
  const standing = markerCapable ? standingApprovals(parseMarkers(input.content).annotations) : [];
  for (const marker of standing) {
    const payload = marker.payload as Partial<ApprovalPayload>;
    if (payload.decision !== "approved" && payload.decision !== "changes_requested") continue;
    const stamp = marker.principalId;
    const guest = isGuestPrincipalId(stamp);
    // The parser refuses an approval without a non-empty contentHash, so a
    // standing decision always has a pin to compare.
    const pinHash = typeof payload.contentHash === "string" ? payload.contentHash : "";
    const pinVersion = typeof payload.versionId === "string" && payload.versionId !== "" ? payload.versionId : null;
    const ordinal = versions === null ? null : docVersionOrdinal(versions, pinVersion);
    rows.push({
      name: typeof marker.author === "string" && marker.author.trim() !== "" ? marker.author.trim() : "Unnamed",
      kind: guest ? "Guest · unverified" : marker.principalKind === "agent" ? "AI agent" : "Person",
      // A guest stamp is external by construction. A member of another
      // organization is not told apart here: the export route holds a store,
      // not the tenant roster the guest page consults (recorded as a U3
      // deviation on the spec).
      external: guest,
      reviewerSeat: payload.seat === "reviewer",
      decision: payload.decision === "approved" ? "Approved" : "Changes requested",
      versionOrdinal: ordinal,
      sameTextAs: null,
      at: typeof marker.timestamp === "string" && marker.timestamp !== "" ? marker.timestamp : null,
      note: typeof payload.note === "string" && payload.note.trim() !== "" ? payload.note.trim() : null,
      current: pinHash === fingerprint,
      alsoEdited: editorsUsable && alsoEditedText(editors, pinVersion, stamp),
    });
    pinned.push({ ordinal, contentHash: pinHash });
  }
  const byHash = sameTextOrdinalsByHash(pinned);
  for (const [i, row] of rows.entries()) row.sameTextAs = byHash[i] ?? null;

  return {
    title: recordDocTitle(input.content, input.docPath),
    docPath: input.docPath,
    versionOrdinal: versions === null ? null : docCurrentVersionOrdinal(versions, input.tipVersionId ?? null),
    fingerprint,
    markerCapable,
    exportedAt: formatZonedMoment(input.now, zone.id),
    zone,
    rows,
  };
}

/**
 * D13: did the decider themselves change the text at or before the version
 * they signed? `editors` is newest first and complete; a version at or before
 * the pin sits at the pin's index or after it. Ids are compared as strings:
 * on a cloud host a marker stamp (WorkOS id) and a commit author (principal
 * row ULID) differ in form, so the notice appears there only when the two
 * coincide — the same limit U2 recorded for the record popover.
 */
function alsoEditedText(
  editors: readonly SignoffRecordEditor[],
  pinVersion: string | null,
  stamp: string | undefined
): boolean {
  if (pinVersion === null || typeof stamp !== "string" || stamp === "") return false;
  const pinIndex = editors.findIndex((e) => e.versionId === pinVersion);
  if (pinIndex === -1) return false;
  for (let i = pinIndex; i < editors.length; i += 1) {
    const e = editors[i]!;
    if (e.textChange === true && e.delegated !== true && e.principalId === stamp) return true;
  }
  return false;
}

// --- mdast ---------------------------------------------------------------

const text = (value: string): PhrasingContent => ({ type: "text", value });
const strong = (value: string): PhrasingContent => ({ type: "strong", children: [text(value)] });
const emphasis = (value: string): PhrasingContent => ({ type: "emphasis", children: [text(value)] });
const paragraph = (children: PhrasingContent[]): RootContent => ({ type: "paragraph", children });
const item = (children: PhrasingContent[]): ListItem => ({
  type: "listItem",
  spread: false,
  children: [{ type: "paragraph", children }],
});
const cell = (children: PhrasingContent[]) => ({ type: "tableCell" as const, children });
const row = (cells: PhrasingContent[][]): TableRow => ({ type: "tableRow", children: cells.map(cell) });

export const RECORD_HEADING = "Sign-off record";
export const RECORD_CAUTION =
  "This record reproduces the decisions as the document holds them. Your organization's audit log is the record of who signed in to make them.";
export const RECORD_LOCAL_CAUTION = "Names here are as this device recorded them, not verified sign-ins.";
export const VERSION_UNAVAILABLE = "version number unavailable";
export const CURRENT_TEXT = "Current: the text hasn't changed since";
export const OUTDATED_TEXT = "Out of date: the text changed after this decision";

/** `vN` with its clause, or the unavailable line. */
export function versionLabel(ordinal: number | null, sameTextAs: number | null): string {
  if (ordinal === null) return VERSION_UNAVAILABLE;
  return sameTextAs === null ? `v${ordinal}` : `v${ordinal} · ${sameTextClause(sameTextAs)}`;
}

/**
 * The record as mdast nodes, to append after the prose: a thematic break, the
 * heading, the facts list, the decisions table (or a line saying there are
 * none) and the caution. The caller owns the tree; this returns the nodes.
 */
export function buildSignoffRecord(input: SignoffRecordInput): RootContent[] {
  const facts = signoffRecordFacts(input);
  const zone = facts.zone;
  const nodes: RootContent[] = [
    { type: "thematicBreak" },
    { type: "heading", depth: 2, children: [text(RECORD_HEADING)] },
    {
      type: "list",
      ordered: false,
      spread: false,
      children: [
        item([strong("Document:"), text(` ${facts.title} (${facts.docPath})`)]),
        item([
          strong("Version:"),
          text(facts.versionOrdinal === null ? ` ${VERSION_UNAVAILABLE}` : ` v${facts.versionOrdinal}`),
        ]),
        item([strong("Text fingerprint:"), text(` ${facts.fingerprint.replace(/^sha256:/, "").slice(0, 12)}`)]),
        item([
          text(
            `${facts.markerCapable ? "SHA-256 of the text without comments" : "SHA-256 of the file's text"}: ${facts.fingerprint}`
          ),
        ]),
        item([
          strong("Exported:"),
          text(` ${facts.exportedAt}`),
          ...(zone.fallback ? [text(" — "), emphasis("times are in UTC")] : [text(` — ${zone.id}`)]),
        ]),
      ],
    },
  ];

  if (facts.rows.length === 0) {
    nodes.push(
      paragraph([
        emphasis(
          facts.markerCapable
            ? "No sign-off decision is recorded on this document."
            : "This file format carries no sign-off decisions."
        ),
      ])
    );
  } else {
    // Five narrow columns. A note is free text of any length, and the PDF
    // table draws one row as one box (a row taller than a page is clipped and
    // spills), so notes follow the table as their own list, named by row.
    const table: Table = {
      type: "table",
      align: [null, null, null, null, null],
      children: [
        row([[text("Who")], [text("Decision")], [text("Version")], [text("When")], [text("Status")]]),
        ...facts.rows.map((r) =>
          row([
            [text(whoCell(r))],
            [text(r.decision)],
            [text(versionLabel(r.versionOrdinal, r.sameTextAs))],
            [text(r.at === null ? "time not recorded" : zonedOrUnparseable(r.at, zone.id))],
            [text(r.current ? CURRENT_TEXT : OUTDATED_TEXT)],
          ])
        ),
      ],
    };
    nodes.push(table);
    const noted = facts.rows.filter((r) => r.note !== null);
    if (noted.length > 0) {
      nodes.push(paragraph([strong("Notes")]));
      nodes.push({
        type: "list",
        ordered: false,
        spread: false,
        children: noted.map((r) => item([strong(noteLead(r)), text(` ${r.note ?? ""}`)])),
      });
    }
  }

  nodes.push(paragraph([emphasis(input.host === "local" ? `${RECORD_CAUTION} ${RECORD_LOCAL_CAUTION}` : RECORD_CAUTION)]));
  return nodes;
}

/** `Grace Lee · Person · (external) · Reviewer seat · also edited this text`. */
export function whoCell(r: SignoffRecordRow): string {
  const parts = [r.name, r.kind];
  if (r.external) parts.push("(external)");
  if (r.reviewerSeat) parts.push("Reviewer seat");
  if (r.alsoEdited) parts.push("also edited this text");
  return parts.join(" · ");
}

/** `Grace Lee (Approved, v1):` — the row a note belongs to. */
export function noteLead(r: SignoffRecordRow): string {
  return `${r.name} (${r.decision}, ${versionLabel(r.versionOrdinal, r.sameTextAs)}):`;
}

function zonedOrUnparseable(iso: string, zone: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? iso : formatZonedMoment(ms, zone);
}
