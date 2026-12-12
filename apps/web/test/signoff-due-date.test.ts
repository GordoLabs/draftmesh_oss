// Issue #469: sign-off due dates are calendar days compared with the viewer's
// LOCAL today, displayed only, and sort dated rows first.
import { describe, expect, it } from "vitest";
import {
  dueDateLabel,
  dueState,
  formatDueDate,
  localDateKey,
  requestDueDate,
  sortByDueDate,
} from "../src/workspaces/signoff-due-date";

const WED_NOON = new Date(2026, 8, 30, 12, 0, 0);
const WED_LATE = new Date(2026, 8, 30, 23, 59, 0);
const THU_EARLY = new Date(2026, 9, 1, 0, 1, 0);

describe("signoff-due-date", () => {
  it("names today from LOCAL fields, not UTC", () => {
    expect(localDateKey(WED_NOON)).toBe("2026-09-30");
    expect(localDateKey(WED_LATE.getTime())).toBe("2026-09-30");
  });

  it("is due-today through the whole due day and overdue only the next day", () => {
    expect(dueState("2026-09-30", WED_NOON)).toBe("due-today");
    expect(dueState("2026-09-30", WED_LATE)).toBe("due-today");
    expect(dueState("2026-09-30", THU_EARLY)).toBe("overdue");
    expect(dueState("2026-10-01", WED_NOON)).toBe("upcoming");
  });

  it("formats the spec's labels", () => {
    expect(formatDueDate("2026-10-01")).toBe("Thu, Oct 1");
    expect(dueDateLabel("2026-10-01", WED_NOON)).toBe("Due Thu, Oct 1");
    expect(dueDateLabel("2026-10-01", new Date(2026, 9, 2, 9))).toBe("Overdue · was due Thu, Oct 1");
    expect(dueDateLabel("2026-09-30", WED_NOON)).toBe("Due today · Wed, Sep 30");
  });

  it("reads only a real calendar date off a pass-through payload", () => {
    expect(requestDueDate({ payload: { dueDate: "2026-10-01" } })).toBe("2026-10-01");
    expect(requestDueDate({ payload: { dueDate: "2026-02-30" } })).toBeNull();
    expect(requestDueDate({ payload: { dueDate: 7 } } as never)).toBeNull();
    expect(requestDueDate({ payload: null } as never)).toBeNull();
    expect(requestDueDate(null)).toBeNull();
  });

  it("sorts dated rows first by due day, then undated rows in their existing order", () => {
    const rows = [
      { id: "a", due: null },
      { id: "b", due: "2026-10-05" },
      { id: "c", due: null },
      { id: "d", due: "2026-09-01" },
      { id: "e", due: "2026-10-05" },
    ];
    expect(sortByDueDate(rows, (r) => r.due).map((r) => r.id)).toEqual(["d", "b", "e", "a", "c"]);
  });
});
