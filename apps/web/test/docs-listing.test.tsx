// The recent-documents rules: what "recent" is allowed to mean, how many
// documents a folder holds, and the heading that names the basis.
//
// The recents rule is the load-bearing part. `modifiedAt` is optional ON THE
// WIRE and its presence is a property of the HOST, so both bases below are
// shipping behaviour, not a happy path plus a defensive fallback.

import { describe, expect, it } from "vitest";
import type { DocListItem } from "@draftmesh/contracts";
import { folderDocCount, recentDocs, recentsHeading } from "../src/inbox/docs-listing";
import { buildDocTree, type TreeFolderNode } from "../src/workspaces/doc-tree";

const DATED: DocListItem[] = [
  { path: "specs/api/auth.md", modifiedAt: "2026-08-01T10:00:00.000Z" },
  { path: "product/overview.md", modifiedAt: "2026-08-14T10:00:00.000Z" },
  { path: "plans/launch.md", modifiedAt: "2026-08-09T10:00:00.000Z" },
];

const UNDATED: DocListItem[] = [
  { path: "specs/api/auth.md" },
  { path: "product/overview.md" },
  { path: "plans/launch.md" },
];

describe("recentDocs", () => {
  it("orders by modifiedAt, newest first, when every document carries one", () => {
    const result = recentDocs(DATED, [], 5);
    expect(result.basis).toBe("modified");
    expect(result.docs.map((d) => d.path)).toEqual([
      "product/overview.md",
      "plans/launch.md",
      "specs/api/auth.md",
    ]);
  });

  it("drops to the waiting basis when even ONE document has no timestamp", () => {
    // The all-or-nothing test is the honesty: sorting a partially-dated list by
    // date and heading it "Recently edited" makes a claim about the undated
    // half that nothing supports.
    const mixed = [...DATED.slice(0, 2), { path: "plans/launch.md" }];
    const result = recentDocs(mixed, [], 5);
    expect(result.basis).toBe("waiting");
  });

  it("on the waiting basis puts the inbox's documents first, then A–Z", () => {
    const result = recentDocs(UNDATED, ["plans/launch.md"], 5);
    expect(result.basis).toBe("waiting");
    expect(result.docs.map((d) => d.path)).toEqual([
      "plans/launch.md",
      "product/overview.md",
      "specs/api/auth.md",
    ]);
  });

  it("ignores a waiting path that names no document in the list", () => {
    // The inbox and the doc list are two sweeps; they can disagree for a moment,
    // and a fabricated row would open a reader onto nothing.
    const result = recentDocs(UNDATED, ["gone/removed.md"], 5);
    expect(result.docs.map((d) => d.path)).not.toContain("gone/removed.md");
    expect(result.docs.length).toBe(3);
  });

  it("counts a folder's documents at any depth", () => {
    const roots = buildDocTree([
      { path: "specs/api/auth.md" },
      { path: "specs/api/tokens.md" },
      { path: "specs/top.md" },
    ]);
    const specs = roots.find((n): n is TreeFolderNode => n.kind === "folder");
    expect(specs === undefined ? -1 : folderDocCount(specs)).toBe(3);
  });
});

describe("recentsHeading", () => {
  it("claims a time order only on the timestamped basis", () => {
    expect(recentsHeading("modified", false)).toBe("Recently edited");
    expect(recentsHeading("modified", true)).toBe("Recently edited");
  });

  it("names the waiting rank only when something is actually waiting", () => {
    // Inbox-zero is the STEADY STATE, and the inbox is identity-gated, so a
    // host that cannot resolve identity never loads one at all: "Waiting on
    // you, then A–Z" over a plain alphabetical list is a claim about a queue
    // the user does not have.
    expect(recentsHeading("waiting", true)).toBe("Waiting on you, then A–Z");
    expect(recentsHeading("waiting", false)).toBe("A–Z");
  });
});
