// Relative timestamps for the desktop chrome (epic #406, Phase 0+1).
//
// The phone already has `mobile/format-age.ts` and it stays where it is: its
// vocabulary is the queue's (`now` / `Nm` / `Nh` / `Nd`, `null` when there is
// nothing to say), and a card that must never lie about an age is a different
// job from a chip that wants a human-readable "yesterday". This module is the
// desktop's, and it differs in exactly three ways: it accepts the wire shapes
// a marker actually carries (ISO string, epoch ms, Date), it returns "" rather
// than null so a JSX slot can render it unguarded, and it grows a `yesterday`
// and an absolute-date bucket because a chip list spans weeks.
//
// The absolute form is built from a fixed month table and the LOCAL calendar
// fields, never `toLocaleDateString`: an Intl-formatted string varies with the
// host's locale data and would make both the rendering and its test depend on
// the machine. Three-letter English months are what the boards print.

import { localTimeZoneLabel } from "@draftmesh/engine/history/labels";

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * Epoch ms for whatever the caller had, or null when there is nothing usable.
 *
 * `0` and negatives are treated as absent rather than as 1970: every timestamp
 * in this app arrives from a marker or a commit, so a zero is the "missing or
 * unparseable" sentinel `inbox-partition`'s `parseAt` already produces, and
 * rendering it as a date from the Nixon era would be a fabricated fact.
 */
function toEpochMs(at: string | number | Date | null | undefined): number | null {
  if (at === null || at === undefined) return null;
  let ms: number;
  if (typeof at === "number") ms = at;
  else if (at instanceof Date) ms = at.getTime();
  else if (typeof at === "string") ms = Date.parse(at);
  else return null;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return ms;
}

/** "Sep 12" in the same calendar year as `now`, "Sep 12, 2025" otherwise. */
function absoluteDate(ms: number, now: number, alwaysYear: boolean): string {
  const d = new Date(ms);
  const month = MONTHS[d.getMonth()] ?? "";
  const day = d.getDate();
  const year = d.getFullYear();
  const sameYear = !alwaysYear && year === new Date(now).getFullYear();
  return sameYear ? `${month} ${day}` : `${month} ${day}, ${year}`;
}

/**
 * A short ABSOLUTE date — "Sep 28", or "Sep 28, 2025" outside `now`'s year —
 * with no relative bucket. For a sentence that states a fact on a day ("You
 * approved this on Sep 28"), where "on 3d" would not be English. "" when the
 * timestamp is unusable, the same guard as `formatRelativeTime`.
 */
export function formatShortDate(at: string | number | Date | null | undefined, now: number): string {
  const ms = toEpochMs(at);
  if (ms === null || !Number.isFinite(now)) return "";
  return absoluteDate(ms, now, false);
}

/**
 * An absolute date that ALWAYS carries its year: "Nov 25, 2026". For a record
 * that will be read long after it was made (a purge), where a bare "Nov 25"
 * would be wrong next year. "" when the timestamp is unusable.
 */
export function formatFullDate(at: string | number | Date | null | undefined): string {
  const ms = toEpochMs(at);
  if (ms === null) return "";
  return absoluteDate(ms, ms, true);
}

/**
 * The short form the chips and the header print.
 *
 * Buckets, in order: `now` (< 60s) · `Nm` (< 60min) · `Nh` (< 24h) ·
 * `yesterday` (24–48h) · `Nd` (< 7d) · then the absolute date.
 *
 * A future timestamp clamps to "now". Clock skew between a daemon and a
 * browser is routine and "in 3 minutes" on a comment that already exists reads
 * as a bug in the product rather than as a fact about the clock.
 *
 * `now` is a required parameter, not a `Date.now()` default: every caller
 * renders inside React and must pass the clock it also renders from, or the
 * string and the sort order it sits in can disagree.
 */
export function formatRelativeTime(
  at: string | number | Date | null | undefined,
  now: number
): string {
  const ms = toEpochMs(at);
  if (ms === null || !Number.isFinite(now)) return "";
  const elapsed = Math.max(0, now - ms);
  if (elapsed < MINUTE_MS) return "now";
  const minutes = Math.floor(elapsed / MINUTE_MS);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(elapsed / HOUR_MS);
  if (hours < 24) return `${hours}h`;
  if (hours < 48) return "yesterday";
  const days = Math.floor(elapsed / DAY_MS);
  if (days < 7) return `${days}d`;
  return absoluteDate(ms, now, false);
}

/**
 * The long form for a `title` attribute or an aria label — what the short form
 * abbreviates, spelled out. "" whenever `formatRelativeTime` would return "",
 * so a caller can attach both from one guard.
 *
 * The absolute arm always carries the year here, unlike the short form: a
 * tooltip is read deliberately, and the one question it exists to answer is
 * "when exactly?".
 */
export function relativeTimeTitle(
  at: string | number | Date | null | undefined,
  now: number
): string {
  const ms = toEpochMs(at);
  if (ms === null || !Number.isFinite(now)) return "";
  const elapsed = Math.max(0, now - ms);
  if (elapsed < MINUTE_MS) return "just now";
  const minutes = Math.floor(elapsed / MINUTE_MS);
  if (minutes < 60) return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  const hours = Math.floor(elapsed / HOUR_MS);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  if (hours < 48) return "yesterday";
  const days = Math.floor(elapsed / DAY_MS);
  if (days < 7) return `${days} days ago`;
  return absoluteDate(ms, now, true);
}

/**
 * The full moment with its zone — "Thu 22 Oct 2026, 14:03 CDT" — for the
 * `title` of any time a DECISION is dated by (#740 D12): the record's rows,
 * the ask cards, the Updates rows. A signer copying a time into a record needs
 * the date, the minute and the zone, and "3 minutes ago" has none of them.
 * "" on the same unusable input as `formatRelativeTime`. Built from the local
 * calendar fields and the fixed tables above, never `toLocaleString`, for the
 * same reason as the rest of this module; the zone is the engine's own label,
 * the one History's `includeTimeZone` prints.
 */
export function absoluteTimeTitle(at: string | number | Date | null | undefined): string {
  const ms = toEpochMs(at);
  if (ms === null) return "";
  const d = new Date(ms);
  const hours = d.getHours().toString().padStart(2, "0");
  const minutes = d.getMinutes().toString().padStart(2, "0");
  return `${WEEKDAYS[d.getDay()] ?? ""} ${d.getDate()} ${MONTHS[d.getMonth()] ?? ""} ${d.getFullYear()}, ${hours}:${minutes} ${localTimeZoneLabel(ms)}`;
}
