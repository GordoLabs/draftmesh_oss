import { describe, it, expect } from "vitest";
import { describeChange, formatWhen } from "@draftmesh/engine/history/labels";

const now = new Date(2026, 4, 31, 14, 30, 0); // 2026-05-31 14:30 local
const nowMs = now.getTime();

// ---- describeChange --------------------------------------------------------

describe("describeChange", () => {
  it("no changes falls back to a neutral 'Saved version' label", () => {
    expect(describeChange([])).toBe("Saved version");
  });

  it("a single added file reads 'Added <path>'", () => {
    expect(describeChange([{ path: "plan.md", status: "added" }])).toBe(
      "Added plan.md"
    );
  });

  it("a single modified file reads 'Edited <path>'", () => {
    expect(describeChange([{ path: "plan.md", status: "modified" }])).toBe(
      "Edited plan.md"
    );
  });

  it("a single deleted file reads 'Deleted <path>'", () => {
    expect(describeChange([{ path: "notes.md", status: "deleted" }])).toBe(
      "Deleted notes.md"
    );
  });

  it("multiple changed files read 'Updated N files'", () => {
    expect(
      describeChange([
        { path: "a.md", status: "added" },
        { path: "b.md", status: "modified" },
        { path: "c.md", status: "deleted" },
      ])
    ).toBe("Updated 3 files");
  });

  it("no label ever contains git terminology or a hash-shaped token", () => {
    const gitTermRe = /\b(git|commit|branch|head)\b/i;
    const hashRe = /\b[0-9a-f]{7,40}\b/i;

    const outputs = [
      describeChange([]),
      describeChange([{ path: "plan.md", status: "added" }]),
      describeChange([{ path: "plan.md", status: "modified" }]),
      describeChange([{ path: "notes.md", status: "deleted" }]),
      describeChange([
        { path: "a.md", status: "added" },
        { path: "b.md", status: "modified" },
        { path: "c.md", status: "deleted" },
      ]),
    ];

    for (const label of outputs) {
      expect(label).not.toMatch(gitTermRe);
      expect(label).not.toMatch(hashRe);
    }
  });
});

// ---- formatWhen ------------------------------------------------------------

describe("formatWhen", () => {
  it("a timestamp earlier the same day reads 'Today H:MM AM/PM'", () => {
    const earlier = new Date(2026, 4, 31, 14, 4, 0); // 14:04 same day
    const result = formatWhen(earlier.getTime(), nowMs);
    expect(result).toMatch(/^Today /);
    expect(result).toContain("2:04 PM");
  });

  it("a timestamp the previous calendar day reads 'Yesterday H:MM AM/PM'", () => {
    const yesterday = new Date(2026, 4, 30, 9, 5, 0); // 2026-05-30 09:05
    const result = formatWhen(yesterday.getTime(), nowMs);
    expect(result).toMatch(/^Yesterday /);
    expect(result).toContain("9:05 AM");
  });

  it("midnight formats as 12:MM AM and noon as 12:MM PM", () => {
    const midnight = new Date(2026, 4, 31, 0, 9, 0); // 00:09 same day
    const noon = new Date(2026, 4, 31, 12, 0, 0);    // 12:00 same day

    const midnightResult = formatWhen(midnight.getTime(), nowMs);
    const noonResult = formatWhen(noon.getTime(), nowMs);

    expect(midnightResult).toContain("12:09 AM");
    expect(noonResult).toContain("12:00 PM");
  });

  it("an earlier day in the same year reads 'Mon D' with no year", () => {
    const mayTwelfth = new Date(2026, 4, 12, 10, 0, 0); // 2026-05-12
    const result = formatWhen(mayTwelfth.getTime(), nowMs);
    expect(result).toBe("May 12");
    expect(result).not.toContain("2026");
  });

  it("a day in a previous year reads 'Mon D, YYYY'", () => {
    const dec3 = new Date(2025, 11, 3, 15, 0, 0); // 2025-12-03
    const result = formatWhen(dec3.getTime(), nowMs);
    expect(result).toBe("Dec 3, 2025");
  });

  it("no formatted 'when' ever contains git terminology or a hash-shaped token", () => {
    const gitTermRe = /\b(git|commit|branch|head)\b/i;
    const hashRe = /\b[0-9a-f]{7,40}\b/i;

    const instants = [
      new Date(2026, 4, 31, 14, 4, 0),  // today
      new Date(2026, 4, 30, 9, 5, 0),   // yesterday
      new Date(2026, 4, 31, 0, 9, 0),   // midnight same day
      new Date(2026, 4, 31, 12, 0, 0),  // noon same day
      new Date(2026, 4, 12, 10, 0, 0),  // earlier this year
      new Date(2025, 11, 3, 15, 0, 0),  // previous year
    ];

    for (const instant of instants) {
      const result = formatWhen(instant.getTime(), nowMs);
      expect(result).not.toMatch(gitTermRe);
      expect(result).not.toMatch(hashRe);
    }
  });
});
