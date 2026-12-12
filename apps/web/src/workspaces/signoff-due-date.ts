// Sign-off due dates, for display (issue #469, spec owner-review-loop-design
// §2–§3).
//
// A due date is a CALENDAR DATE (`YYYY-MM-DD`), never an instant, and it is
// compared with the viewer's own LOCAL today — so "due Thursday" turns overdue
// on Friday wherever the reader is, not at some UTC hour mid-afternoon.
//
// DISPLAY ONLY. Nothing here reminds, emails or escalates; "overdue" changes
// what a card and a Home row say and where a row sorts, and nothing else. A
// reminder is a follow-up once the date exists.
//
// Every reader here narrows its input field by field: markers reach the web
// app through a pass-through parse that blind-casts `payload`, so a hand-edited
// "dueDate": "next week" must fall back to "no due date", never throw or print
// "Due Invalid Date".

import { isCalendarDate, type Annotation } from "@draftmesh/contracts";

export type DueState = "upcoming" | "due-today" | "overdue";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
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

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** The viewer's local calendar day for `now`, as `YYYY-MM-DD`. */
export function localDateKey(now: number | Date): string {
  const d = typeof now === "number" ? new Date(now) : now;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * The approval_request's due date, or null when it has none — or carries one
 * that is not a real calendar day (a hand edit, a foreign writer).
 */
export function requestDueDate(marker: Pick<Annotation, "payload"> | null | undefined): string | null {
  if (marker === null || marker === undefined) return null;
  const payload = marker.payload as unknown;
  if (payload === null || typeof payload !== "object") return null;
  const raw = (payload as Record<string, unknown>)["dueDate"];
  return isCalendarDate(raw) ? raw : null;
}

/**
 * Where a still-open ask stands against its due date. `YYYY-MM-DD` compares
 * correctly as a string, which is the whole reason the stored form is fixed
 * width. Callers ask this only of OPEN asks — a closed one is not overdue.
 */
export function dueState(dueDate: string, now: number | Date): DueState {
  const today = localDateKey(now);
  if (today > dueDate) return "overdue";
  if (today === dueDate) return "due-today";
  return "upcoming";
}

/** "2026-10-01" → "Thu, Oct 1". Fixed English, like every other string here. */
export function formatDueDate(dueDate: string): string {
  const [y, m, d] = dueDate.split("-").map(Number);
  if (y === undefined || m === undefined || d === undefined) return dueDate;
  // Built from local fields and read back the same way, so the weekday is the
  // weekday of that calendar day — not of UTC midnight in some other zone.
  const date = new Date(y, m - 1, d);
  const weekday = WEEKDAYS[date.getDay()];
  const month = MONTHS[m - 1];
  if (weekday === undefined || month === undefined) return dueDate;
  return `${weekday}, ${month} ${d}`;
}

/**
 * The due line an ask card or a Home row prints (spec §3):
 * "Due Thu, Oct 1", "Due today · Thu, Oct 1", or
 * "Overdue · was due Thu, Oct 1".
 */
export function dueDateLabel(dueDate: string, now: number | Date): string {
  const day = formatDueDate(dueDate);
  switch (dueState(dueDate, now)) {
    case "overdue":
      return `Overdue · was due ${day}`;
    case "due-today":
      return `Due today · ${day}`;
    case "upcoming":
      return `Due ${day}`;
  }
}

/**
 * Spec §3 ordering: rows WITH a due date first, earliest due first (so overdue
 * rows lead), then every row without one in the order it arrived. Stable — two
 * rows due the same day, and all undated rows, keep the caller's existing
 * order, which is the only order they had before due dates existed.
 */
export function sortByDueDate<T>(rows: readonly T[], dueOf: (row: T) => string | null): T[] {
  return rows
    .map((row, index) => ({ row, index, due: dueOf(row) }))
    .sort((a, b) => {
      if (a.due !== null && b.due !== null) {
        if (a.due !== b.due) return a.due < b.due ? -1 : 1;
        return a.index - b.index;
      }
      if (a.due !== null) return -1;
      if (b.due !== null) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.row);
}
