// Epic #406 Phase 0+1: the desktop chrome's relative timestamps.
//
// Every boundary is pinned from BOTH sides — the bug this class of helper
// actually ships is an off-by-one at a bucket edge ("60m" instead of "1h"),
// which no amount of mid-bucket testing catches.
//
// Dates are built with the LOCAL `new Date(y, m, d, …)` constructor, never an
// ISO literal, because the absolute arm formats local calendar fields: an ISO
// literal would make the expected month depend on the machine's timezone.
import { describe, expect, it } from "vitest";
import { absoluteTimeTitle, formatRelativeTime, relativeTimeTitle } from "../src/ui/relative-time";
import { localTimeZoneLabel } from "@draftmesh/engine/history/labels";

const NOW = new Date(2026, 8, 21, 12, 0, 0).getTime(); // Mon 21 Sep 2026, local
const MIN = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;

describe("formatRelativeTime", () => {
  it("returns '' for anything it cannot read", () => {
    expect(formatRelativeTime(null, NOW)).toBe("");
    expect(formatRelativeTime(undefined, NOW)).toBe("");
    expect(formatRelativeTime("", NOW)).toBe("");
    expect(formatRelativeTime("not a date", NOW)).toBe("");
    expect(formatRelativeTime(Number.NaN, NOW)).toBe("");
    expect(formatRelativeTime(new Date(Number.NaN), NOW)).toBe("");
    // 0 is inbox-partition's "missing or unparseable" sentinel, not 1970.
    expect(formatRelativeTime(0, NOW)).toBe("");
    expect(formatRelativeTime(-1000, NOW)).toBe("");
  });

  it("clamps a future timestamp to 'now' rather than counting forward", () => {
    expect(formatRelativeTime(NOW + HOUR, NOW)).toBe("now");
    expect(formatRelativeTime(NOW, NOW)).toBe("now");
  });

  it("holds 'now' up to 60s and flips to minutes at exactly 60s", () => {
    expect(formatRelativeTime(NOW - 59_000, NOW)).toBe("now");
    expect(formatRelativeTime(NOW - MIN, NOW)).toBe("1m");
  });

  it("counts minutes to 59 and flips to hours at exactly 60m", () => {
    expect(formatRelativeTime(NOW - 59 * MIN, NOW)).toBe("59m");
    expect(formatRelativeTime(NOW - 60 * MIN, NOW)).toBe("1h");
  });

  it("counts hours to 23 and flips to 'yesterday' at exactly 24h", () => {
    expect(formatRelativeTime(NOW - 23 * HOUR - 59 * MIN, NOW)).toBe("23h");
    expect(formatRelativeTime(NOW - 24 * HOUR, NOW)).toBe("yesterday");
  });

  it("holds 'yesterday' to 48h and flips to days there", () => {
    expect(formatRelativeTime(NOW - 47 * HOUR - 59 * MIN, NOW)).toBe("yesterday");
    expect(formatRelativeTime(NOW - 48 * HOUR, NOW)).toBe("2d");
  });

  it("counts days to 6 and flips to an absolute date at exactly 7d", () => {
    expect(formatRelativeTime(NOW - 6 * DAY, NOW)).toBe("6d");
    expect(formatRelativeTime(NOW - 7 * DAY + 1, NOW)).toBe("6d");
    expect(formatRelativeTime(NOW - 7 * DAY, NOW)).toBe("Sep 14");
  });

  it("omits the year in the current year and prints it otherwise", () => {
    const sameYear = new Date(2026, 8, 12, 9, 0, 0).getTime();
    const lastYear = new Date(2025, 8, 12, 9, 0, 0).getTime();
    expect(formatRelativeTime(sameYear, NOW)).toBe("Sep 12");
    expect(formatRelativeTime(lastYear, NOW)).toBe("Sep 12, 2025");
  });

  it("accepts an ISO string, epoch ms and a Date alike", () => {
    const at = new Date(2026, 8, 21, 9, 0, 0);
    expect(formatRelativeTime(at, NOW)).toBe("3h");
    expect(formatRelativeTime(at.getTime(), NOW)).toBe("3h");
    expect(formatRelativeTime(at.toISOString(), NOW)).toBe("3h");
  });
});

describe("relativeTimeTitle", () => {
  it("is '' exactly where the short form is ''", () => {
    expect(relativeTimeTitle(null, NOW)).toBe("");
    expect(relativeTimeTitle("nope", NOW)).toBe("");
    expect(relativeTimeTitle(0, NOW)).toBe("");
  });

  it("spells out each bucket, singular where it should", () => {
    expect(relativeTimeTitle(NOW - 10_000, NOW)).toBe("just now");
    expect(relativeTimeTitle(NOW - MIN, NOW)).toBe("1 minute ago");
    expect(relativeTimeTitle(NOW - 5 * MIN, NOW)).toBe("5 minutes ago");
    expect(relativeTimeTitle(NOW - HOUR, NOW)).toBe("1 hour ago");
    expect(relativeTimeTitle(NOW - 2 * HOUR, NOW)).toBe("2 hours ago");
    expect(relativeTimeTitle(NOW - 24 * HOUR, NOW)).toBe("yesterday");
    expect(relativeTimeTitle(NOW - 3 * DAY, NOW)).toBe("3 days ago");
  });

  it("always carries the year on the absolute arm — a tooltip is read for the exact date", () => {
    const sameYear = new Date(2026, 8, 12, 9, 0, 0).getTime();
    expect(relativeTimeTitle(sameYear, NOW)).toBe("Sep 12, 2026");
  });
});

describe("absoluteTimeTitle (#740 D12)", () => {
  it("prints the weekday, date, 24-hour time and zone", () => {
    // Built from LOCAL fields, so the expectation holds in any zone.
    const at = new Date(2026, 9, 22, 14, 3);
    expect(absoluteTimeTitle(at.toISOString())).toBe(`Thu 22 Oct 2026, 14:03 ${localTimeZoneLabel(at.getTime())}`);
    expect(absoluteTimeTitle(new Date(2026, 0, 5, 9, 7).getTime())).toMatch(/^Mon 5 Jan 2026, 09:07 \S+$/);
  });

  it("is empty on the same unusable input as the short form", () => {
    expect(absoluteTimeTitle(null)).toBe("");
    expect(absoluteTimeTitle("not a time")).toBe("");
    expect(absoluteTimeTitle(0)).toBe("");
  });
});
