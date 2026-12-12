// workspaceDisplayName (issue #89): a workspace whose derived label would be
// its own raw ULID degrades to a human label instead.

import { describe, expect, it } from "vitest";
import { UNNAMED_WORKSPACE_LABEL, workspaceDisplayName } from "../src/workspaces/workspace-label";
import { wsSummary } from "./helpers";

describe("workspaceDisplayName", () => {
  it("titles a local workspace with its folder basename", () => {
    expect(workspaceDisplayName(wsSummary({ path: "/Users/maya/notes" }))).toBe("notes");
  });

  it("titles a named cloud workspace with its display name (path carries the name)", () => {
    expect(
      workspaceDisplayName(wsSummary({ ws: "01HXXXXXXXXXXXXXXXXXXXXXXA", path: "Team Notes" }))
    ).toBe("Team Notes");
  });

  it("degrades an unnamed legacy cloud row (path === ws, a raw ULID) to a human label", () => {
    expect(
      workspaceDisplayName(
        wsSummary({ ws: "01HXXXXXXXXXXXXXXXXXXXXXXA", path: "01HXXXXXXXXXXXXXXXXXXXXXXA" })
      )
    ).toBe(UNNAMED_WORKSPACE_LABEL);
  });
});
