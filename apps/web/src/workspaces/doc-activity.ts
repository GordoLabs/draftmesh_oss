// Per-document activity, derived from the one inbox sweep (epic #406 Phase 2).
//
// Phase 2 puts "Waiting on you" on the desktop landing, an open count on a
// document row, and a state line under a document's name — three surfaces that
// all answer the same question and must never answer it differently. The
// settled decision is that ONE request feeds them all: the workspace's
// `GET /v1/workspaces/{ws}/markers?status=open` sweep, already fetched for the
// phone inbox. This module is the fold from that sweep to a per-document
// summary; nothing here fetches, and nothing here decides what a surface shows.
//
// ---------------------------------------------------------------------------
// TWO INPUTS, AND THEY MEAN DIFFERENT THINGS.
//
//   `items`   the PARTITIONED inbox (`partitionInbox`) — only markers that
//             address the viewer survive it. This is where `needsMe`,
//             `signoffRequested` and `latest` come from, and it is the only
//             honest source for them.
//   `sources` the RAW sweep rows, optional. When supplied, `open` counts the
//             document's open markers regardless of who they address.
//
// They cannot be collapsed. "3 open" beside a document is a fact about the
// DOCUMENT — the same number the comments panel's count button prints — and
// computing it from the partitioned list would show "1 open" on a document
// carrying eight open threads merely because seven of them are not addressed
// to me. Equally, `needsMe` computed from the raw sweep would claim every open
// comment in the workspace is waiting on me. So: `open` from `sources` when
// the caller has them, from `items` when it doesn't (a caller that only ever
// renders "waiting on you" counts needs no second array), and everything else
// from `items` always.
//
// `open` IS `ui/comments-filters`'s `openThreadCount`, IMPORTED, NOT RESTATED.
// That is the number the document header prints, and the whole point of the
// landing's count is that the two agree; a second opinion here — "everything
// that is not an approval record", which is what this used to be — counts an
// orphaned comment the panel refuses to show and any type the sweep grows
// later, and the landing then contradicts the header it sits one click above.
// Approval DECISION records (`type: "approval"`) fall out of that rule for
// free: they are the audit trail of a sign-off, not a thread anybody can open.
// An `approval_request` is counted — that one genuinely is open work.
// ---------------------------------------------------------------------------

import type { InboxItem, InboxSource } from "../inbox/inbox-partition";
import { openThreadCount } from "../ui/comments-filters";
import { formatRelativeTime } from "../ui/relative-time";
import { NEEDS_YOU_REASONS } from "./needs-you";

export interface DocActivity {
  /** Open markers on this document (see the header on which input feeds it). */
  open: number;
  /** Of those, the ones addressed to the viewer. */
  needsMe: number;
  /** An approval-lane item exists: somebody asked this viewer to sign off. */
  signoffRequested: boolean;
  /** Newest `at` among this document's inbox items, or null when there is none. */
  latest: number | null;
}

function emptyActivity(): DocActivity {
  return { open: 0, needsMe: 0, signoffRequested: false, latest: null };
}

/**
 * Fold the inbox (and, when the caller has it, the raw sweep) into one row per
 * document path.
 *
 * Documents with no activity at all are simply absent from the map — callers
 * render "nothing known" for a missing entry, which is also what they render
 * before the sweep lands, so there is one code path rather than two.
 */
export function docActivityFromInbox(
  items: readonly InboxItem[],
  sources?: readonly InboxSource[]
): Map<string, DocActivity> {
  const out = new Map<string, DocActivity>();

  function rowFor(docPath: string): DocActivity {
    let row = out.get(docPath);
    if (row === undefined) {
      row = emptyActivity();
      out.set(docPath, row);
    }
    return row;
  }

  for (const item of items) {
    if (typeof item.docPath !== "string" || item.docPath === "") continue;
    const row = rowFor(item.docPath);
    if (NEEDS_YOU_REASONS.has(item.reason)) row.needsMe += 1;
    if (item.lane === "approval") row.signoffRequested = true;
    const at = typeof item.at === "number" && Number.isFinite(item.at) ? item.at : 0;
    // 0 is `inbox-partition`'s "unparseable/absent" sentinel, never 1970.
    if (at > 0 && (row.latest === null || at > row.latest)) row.latest = at;
    // No raw sweep: the partitioned items are all this caller has, so they are
    // also the open count. Stated rather than implied — a later reader must
    // not "fix" this branch into counting nothing.
    if (sources === undefined) row.open += 1;
  }

  if (sources !== undefined) {
    for (const source of sources) {
      const docPath = source.docPath;
      const marker = source.marker;
      if (typeof docPath !== "string" || docPath === "") continue;
      // `marker` reaches here through a pass-through parse, so shape is
      // checked before anything is read off it (inbox-partition's discipline).
      if (marker === null || typeof marker !== "object") continue;
      // One marker through the panel's own counter, the same single-element
      // idiom `comments-filters.threadNeedsMe` uses to ask a list-shaped rule
      // about one row. It returns 0 or 1 here, and a document whose every
      // marker scores 0 still gets a row — a caller may want its `needsMe`.
      rowFor(docPath).open += openThreadCount([marker]);
    }
  }

  return out;
}

/**
 * The one-line state under a document's name: when it was last edited, and the
 * single most important thing outstanding on it.
 *
 * "edited yesterday · 3 open" · "edited 2d · sign-off requested" · "edited 3d"
 * · "" when nothing is known.
 *
 * Exactly ONE activity clause, never two. A row that reads "edited 2d ·
 * sign-off requested · 3 open" is a row nobody finishes reading, and the two
 * facts are not equal: a sign-off request names an action only this person can
 * take, an open count is ambient. So sign-off wins and the count is dropped.
 *
 * Each clause is independently omittable and the separator only ever appears
 * BETWEEN two present clauses — an absent `modifiedAt` (a cloud row, a host
 * that doesn't send one) must not leave a leading " · ".
 *
 * `DocActivity.latest` is DELIBERATELY not read here, and must not be wired in
 * as a fallback. "edited" is the document's own mtime; `latest` is the newest
 * marker activity on it, and a comment posted today on a document nobody has
 * touched in a month would print "edited now" — a sentence that is simply
 * false. `latest` exists for ORDERING a waiting-on-you list, not for this line.
 */
export function docStateLine(
  a: DocActivity | undefined,
  modifiedAt: string | null | undefined,
  now: number
): string {
  const parts: string[] = [];
  // formatRelativeTime returns "" for absent/unparseable/non-positive input,
  // so this one guard covers null, undefined, "" and a garbage timestamp.
  const age = formatRelativeTime(modifiedAt, now);
  if (age !== "") parts.push(`edited ${age}`);
  if (a !== undefined) {
    if (a.signoffRequested) parts.push("sign-off requested");
    else if (a.open > 0) parts.push(`${a.open} open`);
  }
  return parts.join(" · ");
}
