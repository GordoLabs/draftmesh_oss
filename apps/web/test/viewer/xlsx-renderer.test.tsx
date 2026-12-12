// @vitest-environment jsdom
//
// Issue #145, browser half: the .xlsx preview renders a REAL workbook (built
// part-by-part in test/helpers/xlsx-fixture.ts, not a stand-in) as a tabbed,
// capped, read-only grid — and never throws, whatever the bytes.

import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import XlsxRenderer from "../../src/viewer/renderers/xlsx-renderer";
import {
  buildLargeXlsx,
  buildXlsx,
  corruptXlsxBytes,
} from "../../../../test/helpers/xlsx-fixture";

afterEach(() => {
  cleanup();
});

function mount(bytes: Uint8Array): void {
  render(<XlsxRenderer bytes={bytes} path="model.xlsx" format="xlsx" />);
}

describe("XlsxRenderer", () => {
  it("renders the grid with Excel's own row numbers and column letters", async () => {
    mount(
      buildXlsx({
        sheets: [
          {
            name: "Summary",
            rows: [
              ["Region", "Revenue"],
              ["North", 120],
            ],
          },
        ],
      })
    );

    await screen.findByText("Region");
    expect(screen.getByText("120")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "A" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "B" })).toBeTruthy();
    expect(screen.getByRole("rowheader", { name: "2" })).toBeTruthy();
  });

  it("gives every sheet a tab, in the workbook's order, and switches between them", async () => {
    // Crossed rels: rIds and worksheet file names both run counter to sheet
    // order. Tab order can only be right if the rels indirection is honoured.
    mount(
      buildXlsx({
        crossedRels: true,
        sheets: [
          { name: "Summary", rows: [["alpha"]] },
          { name: "Detail", rows: [["beta"]] },
        ],
      })
    );

    const tabs = await screen.findAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Summary", "Detail"]);
    expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("alpha")).toBeTruthy();

    await userEvent.click(tabs[1] as HTMLElement);

    expect(screen.getByText("beta")).toBeTruthy();
    expect(screen.queryByText("alpha")).toBeNull();
  });

  it("marks a formula cell and shows its cached value", async () => {
    mount(
      buildXlsx({
        sheets: [{ name: "Calc", rows: [[10, 20, { formula: "SUM(A1:B1)", cached: "30" }]] }],
      })
    );

    await screen.findByText("10");
    const marked = document.querySelectorAll("[data-dm-xlsx-formula]");
    expect(marked).toHaveLength(1);
    expect(marked[0]?.textContent).toContain("30");
    // …and says, once, that nothing was recalculated.
    expect(document.querySelector("[data-dm-xlsx-notes]")?.textContent).toContain(
      "Formulas are not recalculated"
    );
  });

  it("caps the grid and states how much of the sheet it is showing", async () => {
    mount(buildLargeXlsx(1_200, 3));

    await screen.findByText("r1c1");
    const rows = document.querySelectorAll("[data-dm-xlsx-grid] tbody tr");
    expect(rows).toHaveLength(500);
    expect(document.querySelector("[data-dm-xlsx-notes]")?.textContent).toContain(
      "Showing the first 500 of 1,200 rows"
    );
    // The 501st row is not in the DOM at all.
    expect(screen.queryByText("r501c1")).toBeNull();
  });

  it("caps columns as well as rows, and says so", async () => {
    mount(buildLargeXlsx(2, 70));

    await screen.findByText("r1c1");
    expect(document.querySelectorAll("[data-dm-xlsx-grid] thead th")).toHaveLength(51);
    expect(document.querySelector("[data-dm-xlsx-notes]")?.textContent).toContain(
      "Showing the first 50 of 70 columns"
    );
  });

  it("states the width it actually drew, not the cap, on a sparse wide row", async () => {
    // A–C populated, then one stray cell out at column BH (60). The grid is
    // three columns wide, so a note naming the 50-column cap would state a
    // number the reader cannot see anywhere on screen.
    const row = ["a", "b", "c", ...Array.from({ length: 56 }, () => null), { inline: "far" }];
    mount(buildXlsx({ sheets: [{ name: "Sparse", rows: [row] }] }));

    await screen.findByText("a");
    expect(document.querySelectorAll("[data-dm-xlsx-grid] thead th")).toHaveLength(4);
    expect(document.querySelector("[data-dm-xlsx-notes]")?.textContent).toContain(
      "Showing the first 3 of 60 columns"
    );
    expect(screen.queryByText("far")).toBeNull();
  });

  it("always states that stored values are shown unformatted", async () => {
    mount(buildXlsx({ sheets: [{ name: "Dates", rows: [[45_292]] }] }));

    await screen.findByText("45292");
    expect(document.querySelector("[data-dm-xlsx-notes]")?.textContent).toContain(
      "number, date and currency formats are not applied"
    );
  });

  it("shows a stated dead end for bytes it cannot open — never a throw", async () => {
    mount(corruptXlsxBytes());

    expect(await screen.findByText("This workbook could not be previewed.")).toBeTruthy();
    expect(document.querySelector("[data-dm-xlsx-grid]")).toBeNull();
  });

  it("says so when a sheet holds nothing", async () => {
    mount(buildXlsx({ sheets: [{ name: "Blank", rows: [] }] }));

    await waitFor(() => {
      expect(document.querySelector("[data-dm-xlsx-empty-sheet]")).not.toBeNull();
    });
    expect(screen.getByRole("tab", { name: "Blank" })).toBeTruthy();
  });

  it("does not call a sheet empty when its content simply starts past the cap", async () => {
    // 520 blank rows, then the table. Nothing is drawable inside the 500-row
    // window, but "This sheet is empty." would be a flat lie about a workbook
    // that does hold something.
    const rows: (null | { inline: string })[][] = [];
    for (let at = 0; at < 520; at += 1) rows.push([null]);
    rows.push([{ inline: "Total" }]);
    mount(buildXlsx({ sheets: [{ name: "Late", rows }] }));

    await waitFor(() => {
      expect(document.querySelector("[data-dm-xlsx-beyond-cap]")).not.toBeNull();
    });
    expect(document.querySelector("[data-dm-xlsx-empty-sheet]")).toBeNull();
    expect(document.querySelector("[data-dm-xlsx-beyond-cap]")?.textContent).toContain(
      "content starts further down"
    );
  });

  it("says when the workbook itself outran the reader, so a blank is not read as data", async () => {
    // Past the reader's whole-workbook character budget: the cells it did not
    // reach come back BLANK, and a grid with holes in it has to say whose
    // holes they are.
    mount(
      buildXlsx({
        sheets: [{ name: "Huge", rows: [[{ inline: "a".repeat(600_000) }, { inline: "b".repeat(600_000) }]] }],
      })
    );

    await waitFor(() => {
      expect(document.querySelector("[data-dm-xlsx-notes]")?.textContent).toContain(
        "Some of this workbook was too large to read"
      );
    });
  });
});
