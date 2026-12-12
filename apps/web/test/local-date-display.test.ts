// Issue #1158: the Files tree (and every other `formatModifiedAt` / skill
// `isoDay` caller) printed the UTC calendar day of a timestamp, so a viewer in
// America/Chicago saw tomorrow's date on an evening edit while History in the
// same view read "Today 8:55 PM". Dates must be the VIEWER's local day.
//
// Pinning the zone: test/vitest.setup.ts pins the suite to UTC (so literal
// date fixtures elsewhere don't depend on the host zone). Node re-reads `process.env.TZ` on
// assignment (it resets ICU's default zone and the Date cache), so setting it
// per test and restoring it afterwards pins the zone for exactly these cases.
// The first test asserts the pin actually took, so a runtime that ignored the
// assignment fails loudly instead of passing in whatever zone the host has.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { formatModifiedAt } from "../src/ui/workspace-screens";
import { isoDay } from "../src/ui/skill-landing";

const ORIGINAL_TZ = process.env.TZ;

function pinTz(zone: string): void {
  process.env.TZ = zone;
}

beforeEach(() => {
  pinTz("UTC");
});

afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

// 8:50 PM CDT on Oct 19 = 01:50 UTC on Oct 20; 10:50 AM in Tokyo on Oct 20.
const CHICAGO_EVENING = "2026-10-20T01:50:00Z";
// 10:30 PM UTC on Oct 19 = 9:30 AM on Oct 20 in Sydney (AEDT, UTC+11).
const SYDNEY_MORNING = "2026-10-19T22:30:00Z";

describe("local calendar dates (issue #1158)", () => {
  it("the global setup pins the suite to UTC before any test runs", () => {
    expect(ORIGINAL_TZ).toBe("UTC");
  });

  it("the TZ pin takes effect in this runtime", () => {
    pinTz("America/Chicago");
    expect(new Date(CHICAGO_EVENING).getDate()).toBe(19);
    pinTz("Australia/Sydney");
    expect(new Date(SYDNEY_MORNING).getDate()).toBe(20);
  });

  it("formatModifiedAt: a Chicago evening edit is the local day, not tomorrow's UTC day", () => {
    pinTz("America/Chicago");
    expect(formatModifiedAt(CHICAGO_EVENING)).toBe("2026-10-19");
  });

  it("formatModifiedAt: east of UTC a UTC-evening edit is already the next local day", () => {
    pinTz("Australia/Sydney");
    expect(formatModifiedAt(SYDNEY_MORNING)).toBe("2026-10-20");
  });

  it("formatModifiedAt: in UTC it is the ISO date part, zero-padded", () => {
    expect(formatModifiedAt("1999-01-02T23:59:59.000Z")).toBe("1999-01-02");
  });

  it("formatModifiedAt: an offset-bearing instant is converted, not sliced", () => {
    pinTz("America/Chicago");
    // 1 AM on Mar 2 at +09:00 is 10 AM on Mar 1 in Chicago (CST); the slice said Mar 2.
    expect(formatModifiedAt("2026-03-02T01:00:00+09:00")).toBe("2026-03-01");
  });

  it("formatModifiedAt: a date-only value is already a calendar day — not shifted west of UTC", () => {
    pinTz("America/Chicago");
    expect(formatModifiedAt("2026-08-20")).toBe("2026-08-20");
    pinTz("Pacific/Kiritimati");
    expect(formatModifiedAt("2026-08-20")).toBe("2026-08-20");
  });

  it("formatModifiedAt: unparseable text keeps the old ten-character fallback", () => {
    expect(formatModifiedAt("not-a-date-at-all")).toBe("not-a-date");
  });

  it("skill isoDay: approval day is local on both sides of UTC", () => {
    pinTz("America/Chicago");
    expect(isoDay(CHICAGO_EVENING)).toBe("2026-10-19");
    pinTz("Australia/Sydney");
    expect(isoDay(SYDNEY_MORNING)).toBe("2026-10-20");
    expect(isoDay("garbage")).toBe("garbage");
    pinTz("America/Chicago");
    expect(isoDay("2026-08-20")).toBe("2026-08-20");
  });
});
