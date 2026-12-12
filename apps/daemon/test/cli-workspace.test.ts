import { describe, expect, it } from "vitest";
import { resolveWorkspaceFromRows } from "../src/cli/workspace.js";

describe("CLI workspace resolution", () => {
  it("chooses the longest containing workspace", async () => {
    const resolved = await resolveWorkspaceFromRows(
      [
        { ws: "outer", path: "/work" },
        { ws: "inner", path: "/work/project" },
      ],
      { cwd: "/work/project/docs", realpath: async (value) => value, caseSensitive: true }
    );
    expect(resolved).toBe("inner");
  });

  it("uses canonical paths so a symlinked cwd still resolves", async () => {
    const aliases: Record<string, string> = {
      "/alias/docs": "/real/project/docs",
      "/real/project": "/real/project",
    };
    const resolved = await resolveWorkspaceFromRows(
      [{ ws: "ws-1", path: "/real/project" }],
      {
        cwd: "/alias/docs",
        realpath: async (value) => aliases[value] ?? value,
        caseSensitive: true,
      }
    );
    expect(resolved).toBe("ws-1");
  });

  it("supports case-insensitive volume comparison", async () => {
    const resolved = await resolveWorkspaceFromRows(
      [{ ws: "ws-1", path: "/Users/Theo/Notes" }],
      {
        cwd: "/users/theo/notes/specs",
        realpath: async (value) => value,
        caseSensitive: false,
      }
    );
    expect(resolved).toBe("ws-1");
  });

  it("does not accept a sibling with the same prefix", async () => {
    const resolved = await resolveWorkspaceFromRows(
      [{ ws: "ws-1", path: "/work/project" }],
      { cwd: "/work/project-old", realpath: async (value) => value, caseSensitive: true }
    );
    expect(resolved).toBeNull();
  });
});
