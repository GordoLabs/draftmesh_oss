export type ChangeStatus = "added" | "modified" | "deleted";

export function describeChange(
  changes: { path: string; status: ChangeStatus }[]
): string {
  if (changes.length === 0) return "Saved version";
  if (changes.length > 1) return `Updated ${changes.length} files`;

  const { path, status } = changes[0]!;
  if (status === "added") return `Added ${path}`;
  if (status === "deleted") return `Deleted ${path}`;
  return `Edited ${path}`;
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

function formatTime(d: Date): string {
  const h24 = d.getHours();
  const min = d.getMinutes().toString().padStart(2, "0");
  const ampm = h24 < 12 ? "AM" : "PM";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${min} ${ampm}`;
}

export interface FormatWhenOptions {
  /** Append the process-local zone to a server-rendered display label. */
  includeTimeZone?: boolean;
}

/** The process-local zone's short name at `timestampMs` ("CDT", "GMT+1"), for any label that dates a moment (#740 D12). */
export function localTimeZoneLabel(timestampMs: number): string {
  const part = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" })
    .formatToParts(new Date(timestampMs))
    .find((candidate) => candidate.type === "timeZoneName");
  return part?.value ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function formatWhen(
  timestampMs: number,
  nowMs: number,
  options: FormatWhenOptions = {}
): string {
  const ts = new Date(timestampMs);
  const now = new Date(nowMs);

  const tsYear = ts.getFullYear();
  const tsMonth = ts.getMonth();
  const tsDate = ts.getDate();

  const nowYear = now.getFullYear();
  const nowMonth = now.getMonth();
  const nowDate = now.getDate();

  const sameDay =
    tsYear === nowYear && tsMonth === nowMonth && tsDate === nowDate;

  let label: string;
  if (sameDay) {
    label = `Today ${formatTime(ts)}`;
    return options.includeTimeZone ? `${label} ${localTimeZoneLabel(timestampMs)}` : label;
  }

  // Check if ts is the previous calendar day relative to now
  const prevDay = new Date(nowYear, nowMonth, nowDate - 1);
  const isYesterday =
    tsYear === prevDay.getFullYear() &&
    tsMonth === prevDay.getMonth() &&
    tsDate === prevDay.getDate();

  if (isYesterday) {
    label = `Yesterday ${formatTime(ts)}`;
    return options.includeTimeZone ? `${label} ${localTimeZoneLabel(timestampMs)}` : label;
  }

  const mon = MONTHS[tsMonth]!;
  label = tsYear === nowYear ? `${mon} ${tsDate}` : `${mon} ${tsDate}, ${tsYear}`;
  return options.includeTimeZone ? `${label} ${localTimeZoneLabel(timestampMs)}` : label;
}

/**
 * `formatWhen` for a moment a signer may cite (#740 D12): a time of day names
 * its zone ("Today 2:03 PM CDT"), because a bare "2:03 PM" depends on who is
 * reading. A date ("Oct 20") carries no time, so it gains no zone.
 */
export function formatWhenZoned(timestampMs: number, nowMs: number): string {
  const label = formatWhen(timestampMs, nowMs);
  return label.startsWith("Today ") || label.startsWith("Yesterday ")
    ? formatWhen(timestampMs, nowMs, { includeTimeZone: true })
    : label;
}
