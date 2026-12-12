// @vitest-environment jsdom
//
// Two halves, split by epic #406 Phase 2.
//
// FIRST: issue #257 (D4)'s pure row-building rules — orphans, a child of two
// parents, nesting only under All — asserted directly against buildPickerRows,
// which is still the ordering the "Manage workspaces" table walks.
//
// SECOND: what a switcher row is now allowed to carry. The kind word, the kind
// filter chips, the per-row sync toggle, the per-row unregister control and the
// D2 adoption hint left this list (the Manage page that took them was removed
// with the local app, ADR-040); they are asserted here as ABSENCES, because
// the failure mode this list has is growing a control back.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import { WorkspaceList } from "../src/ui/workspace-list";
import { buildPickerRows } from "../src/workspaces/workspace-picker-rows";
import { KIND_CARDS, kindFilterChips } from "../src/workspaces/workspace-kind-view";
import { wsSummary } from "./helpers";

afterEach(cleanup);

const PARENT = "01WSPARENTAAAAAAAAAAAAAAAA";
const CHILD = "01WSCHILDAAAAAAAAAAAAAAAAA";
const OTHER = "01WSOTHERAAAAAAAAAAAAAAAAA";

function parentRow(over?: Partial<WorkspaceSummary>): WorkspaceSummary {
  return wsSummary({
    ws: PARENT,
    path: "/Users/maya/draftmesh-docs",
    kind: "project",
    links: [{ ws: CHILD, relation: "part_of", direction: "child", name: "Pricing model" }],
    ...over,
  });
}

function childRow(over?: Partial<WorkspaceSummary>): WorkspaceSummary {
  return wsSummary({
    ws: CHILD,
    path: "/Users/maya/pricing-model",
    kind: "dashboard",
    links: [{ ws: PARENT, relation: "part_of", direction: "parent", name: "DraftMesh Docs" }],
    ...over,
  });
}

describe("picker row building (issue #257 D4)", () => {
  it("nests a child under its parent and never also at top level", () => {
    const rows = buildPickerRows([parentRow(), childRow()], "all");
    expect(rows.map((r) => [r.summary.ws, r.parentWs])).toEqual([
      [PARENT, null],
      [CHILD, PARENT],
    ]);
  });

  it("renders a child of two parents once under each, with distinct keys", () => {
    const second = wsSummary({ ws: OTHER, path: "/Users/maya/second-project", kind: "project" });
    const child = childRow({
      links: [
        { ws: PARENT, relation: "part_of", direction: "parent" },
        { ws: OTHER, relation: "part_of", direction: "parent" },
      ],
    });
    const rows = buildPickerRows([parentRow(), second, child], "all");
    expect(rows.filter((r) => r.summary.ws === CHILD).map((r) => r.parentWs)).toEqual([
      PARENT,
      OTHER,
    ]);
    expect(new Set(rows.map((r) => r.key)).size).toBe(rows.length);
  });

  it("keeps an orphan (parent not visible) at top level rather than hiding it", () => {
    const rows = buildPickerRows([childRow()], "all");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.parentWs).toBeNull();
  });

  it("does not nest under a kind filter — a filter is a flat answer", () => {
    const rows = buildPickerRows([parentRow(), childRow()], "dashboard");
    expect(rows.map((r) => [r.summary.ws, r.parentWs])).toEqual([[CHILD, null]]);
  });

  it("never treats a related peer as picker containment", () => {
    const left = parentRow({
      links: [{ ws: CHILD, relation: "related", direction: "peer", name: "Pricing model" }],
    });
    const right = childRow({
      links: [{ ws: PARENT, relation: "related", direction: "peer", name: "DraftMesh Docs" }],
    });
    expect(buildPickerRows([left, right], "all").map((row) => [row.summary.ws, row.parentWs])).toEqual([
      [PARENT, null],
      [CHILD, null],
    ]);
  });

  it("does not treat a display-only cloud link as local picker containment", () => {
    const child = childRow({
      links: [{
        ws: PARENT,
        relation: "part_of",
        direction: "parent",
        name: "Foreign cloud parent",
        consented: true,
        reachable: false,
        readOnly: true,
      }],
    });
    expect(buildPickerRows([parentRow({ links: [] }), child], "all").map((row) => [
      row.summary.ws,
      row.parentWs,
    ])).toEqual([
      [PARENT, null],
      [CHILD, null],
    ]);
  });
});

// ---------------------------------------------------------------------------
// #406 Phase 2: the switcher's rows.
//
// The kind word, the kind filter chips, the per-row sync toggle, the per-row
// unregister control and the D2 adoption hint all left this list. What is left is exactly what switching needs, and these cases hold
// the line on that: a switcher that grows a control again fails here.
// ---------------------------------------------------------------------------

const NOW = Date.UTC(2026, 8, 22, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

describe("workspace switcher rows (#406 Phase 2)", () => {
  it("carries no kind word, no sync toggle, no unregister and no filter chips", () => {
    render(
      <WorkspaceList
        workspaces={[
          wsSummary({ ws: PARENT, path: "/Users/maya/docs", kind: "project" }),
          wsSummary({ ws: OTHER, path: "/Users/maya/untyped", kind: null, looksLike: "page" }),
        ]}
        selectedWs={null}
        onSelectWs={() => undefined}
        now={NOW}
      />
    );
    expect(screen.queryByText("Project")).toBeNull();
    expect(screen.queryByText("Not chosen")).toBeNull();
    expect(screen.queryByRole("group", { name: "Filter by kind" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Sync for / })).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Unregister / })).toBeNull();
    // The D2 hint went with them — a switcher never asks you to type a folder.
    expect(screen.queryByText("Looks like a page")).toBeNull();
    // One button per row: the row itself.
    for (const option of screen.getAllByRole("option")) {
      expect(within(option).getAllByRole("button")).toHaveLength(1);
    }
  });

  it("leads with a Recent group and never repeats a recent row under All", () => {
    render(
      <WorkspaceList
        workspaces={[
          wsSummary({ ws: PARENT, path: "/Users/maya/docs" }),
          wsSummary({ ws: CHILD, path: "/Users/maya/pricing-model" }),
          wsSummary({ ws: OTHER, path: "/Users/maya/scratch" }),
        ]}
        selectedWs={null}
        onSelectWs={() => undefined}
        recent={[{ ws: OTHER, at: NOW - 3 * DAY }]}
        now={NOW}
      />
    );
    expect(screen.getByText("Recent")).toBeTruthy();
    expect(screen.getByText("All workspaces · 3")).toBeTruthy();
    const options = screen.getAllByRole("option");
    // Recent first, then the two that are not in it — never four rows.
    expect(options.map((o) => (o.textContent ?? "").replace(/opened.*/, "").trim())).toEqual([
      "scratch",
      "docs",
      "pricing-model",
    ]);
  });

  it("omits the Recent group entirely when this browser has no records", () => {
    render(
      <WorkspaceList
        workspaces={[wsSummary({ ws: PARENT, path: "/Users/maya/docs" })]}
        selectedWs={null}
        onSelectWs={() => undefined}
        now={NOW}
      />
    );
    expect(screen.queryByText("Recent")).toBeNull();
    expect(screen.getByText("All workspaces · 1")).toBeTruthy();
  });

  it("caps Recent at four and drops records for workspaces that are gone", () => {
    const ids = ["01WSR1AAAAAAAAAAAAAAAAAAAA", "01WSR2AAAAAAAAAAAAAAAAAAAA", "01WSR3AAAAAAAAAAAAAAAAAAAA", "01WSR4AAAAAAAAAAAAAAAAAAAA", "01WSR5AAAAAAAAAAAAAAAAAAAA"];
    render(
      <WorkspaceList
        workspaces={ids.map((ws, i) => wsSummary({ ws, path: `/Users/maya/w${i}` }))}
        selectedWs={null}
        onSelectWs={() => undefined}
        recent={[
          // An unregistered workspace: the record survives storage, the row
          // does not — that is what makes an unregister self-healing.
          { ws: "01WSGONEAAAAAAAAAAAAAAAAAA", at: NOW },
          ...ids.map((ws, i) => ({ ws, at: NOW - i * DAY })),
        ]}
        now={NOW}
      />
    );
    const recentHeading = screen.getByText("Recent");
    const allHeading = screen.getByText("All workspaces · 5");
    const items = Array.from(recentHeading.parentElement!.children);
    const between = items.slice(items.indexOf(recentHeading) + 1, items.indexOf(allHeading));
    expect(between).toHaveLength(4);
  });

  it("prints when each recent row was last opened, and nothing for the rest", () => {
    render(
      <WorkspaceList
        workspaces={[
          wsSummary({ ws: PARENT, path: "/Users/maya/docs" }),
          wsSummary({ ws: OTHER, path: "/Users/maya/scratch" }),
        ]}
        selectedWs={null}
        onSelectWs={() => undefined}
        recent={[{ ws: PARENT, at: NOW - 3 * DAY }]}
        now={NOW}
      />
    );
    expect(screen.getByText("opened 3d ago")).toBeTruthy();
    const scratch = screen
      .getAllByRole("option")
      .find((o) => (o.textContent ?? "").includes("scratch"))!;
    expect(scratch.textContent).toBe("scratch");
  });

  it("marks the current row and hangs the waiting count on it alone", () => {
    render(
      <WorkspaceList
        workspaces={[
          wsSummary({ ws: PARENT, path: "/Users/maya/docs" }),
          wsSummary({ ws: OTHER, path: "/Users/maya/scratch" }),
        ]}
        selectedWs={PARENT}
        onSelectWs={() => undefined}
        waitingCount={3}
        now={NOW}
      />
    );
    const options = screen.getAllByRole("option");
    const current = options.find((o) => o.getAttribute("aria-selected") === "true")!;
    expect(current.textContent).toContain("docs");
    expect(within(current).getByText("3 waiting")).toBeTruthy();
    const other = options.find((o) => o !== current)!;
    expect(within(other).queryByText(/waiting/)).toBeNull();
  });

  it("renders no waiting chip when the shell has not counted anything", () => {
    render(
      <WorkspaceList
        workspaces={[wsSummary({ ws: PARENT, path: "/Users/maya/docs" })]}
        selectedWs={PARENT}
        onSelectWs={() => undefined}
        waitingCount={0}
        now={NOW}
      />
    );
    expect(screen.queryByText(/waiting/)).toBeNull();
  });

  it("groups limited-access rows under their own quiet heading, still as options", () => {
    render(
      <WorkspaceList
        workspaces={[
          wsSummary({ ws: PARENT, path: "/Users/maya/docs" }),
          wsSummary({
            ws: OTHER,
            path: "Compound Interest Calculator",
            access: "shared",
            via: "role",
            workspaceCapability: "comment",
          }),
        ]}
        selectedWs={null}
        onSelectWs={() => undefined}
        now={NOW}
      />
    );
    expect(screen.getByText("Limited access")).toBeTruthy();
    expect(screen.queryByText("Shared with you")).toBeNull();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(2);
    expect(within(options[1]!).getByText("Can comment")).toBeTruthy();
    expect(within(options[1]!).queryByText("Shared")).toBeNull();
    // The shared row is NOT counted into the owned group's rows.
    expect(screen.getByText("All workspaces · 2")).toBeTruthy();
  });

  it("selects the workspace the clicked row names", () => {
    const onSelectWs = vi.fn();
    render(
      <WorkspaceList
        workspaces={[parentRow(), childRow()]}
        selectedWs={null}
        onSelectWs={onSelectWs}
        now={NOW}
      />
    );
    const rows = screen.getAllByRole("option");
    expect(rows).toHaveLength(2);
    fireEvent.click(within(rows[1]!).getByText("pricing-model"));
    expect(onSelectWs).toHaveBeenCalledWith(CHILD);
  });

  it("shows attaching rows but does not let pointer or keyboard select them", () => {
    const onSelectWs = vi.fn();
    render(
      <WorkspaceList
        workspaces={[
          wsSummary({ ws: OTHER, path: "/Users/maya/starting", availability: "attaching" }),
        ]}
        selectedWs={null}
        onSelectWs={onSelectWs}
        now={NOW}
      />
    );

    const option = screen.getByRole("option");
    const rowButton = within(option).getByRole("button");
    expect(option.getAttribute("aria-disabled")).toBe("true");
    expect(within(option).getByText("Attaching…")).toBeTruthy();
    fireEvent.click(rowButton);
    fireEvent.keyDown(rowButton, { key: "Enter" });
    expect(onSelectWs).not.toHaveBeenCalled();
  });
});

// OSS: memory is not a kind this server offers — no create card, no filter chip.
describe("no memory kind", () => {
  it("offers the four choosable kinds as cards, and no Memory card", () => {
    expect(KIND_CARDS.map((c) => c.kind)).toEqual(["project", "skill", "dashboard", "prototype"]);
  });

  it("has no Memory filter bucket", () => {
    const rows = [
      wsSummary({ ws: PARENT, kind: "memory" }),
      wsSummary({ ws: OTHER, kind: "project" }),
    ];
    expect(kindFilterChips(rows.map((r) => r.kind)).some((c) => c.value === "memory")).toBe(false);
  });
});
