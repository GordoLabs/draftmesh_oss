import { describe, expect, it } from "vitest";
import { TOOL_DESCRIPTORS } from "../src/registry.js";
import { renderToolReference, toolDescriptorsForDoor } from "../src/reference.js";
import { toolForCliCommand } from "../src/cli/verbs.js";
import { HOSTED_CLI_TOOLS } from "../src/cli/hosted-tools.js";

describe("generated tool reference", () => {
  it.each(["local", "cloud"] as const)("contains exactly the tools for the %s door", (door) => {
    const expected = TOOL_DESCRIPTORS.filter(
      (descriptor) => descriptor.door === "both" || descriptor.door === door
    )
      .map((descriptor) => descriptor.name)
      .sort();
    const actual = toolDescriptorsForDoor(door).map((descriptor) => descriptor.name);

    expect(actual).toEqual(expected);
    expect(new Set(actual).size).toBe(actual.length);
  });

  it("renders a deterministic, bounded markdown block", () => {
    const rendered = renderToolReference("local");

    expect(rendered).toMatch(/^<!-- generated:tools:start -->\n## Tool reference\n/);
    expect(rendered).toMatch(/\n<!-- generated:tools:end -->$/);
    expect(rendered).toContain("- `list_workspaces` — List workspaces");
    expect(rendered).not.toContain("`connect_receiver`");
    // #1407: the local door's own tools went with it.
    for (const gone of ["register_workspace", "connect_cloud", "watch_reviews", "complete_task"]) {
      expect(rendered).not.toContain(`\`${gone}\``);
    }
  });

  it("maps every CLI row back to its registry tool exactly once: what the hosted CLI can run (#1407)", () => {
    const rendered = renderToolReference("local", "cli");
    const invocations = [...rendered.matchAll(/^- `draftmesh ([^`]+)` — /gm)]
      .map((match) => match[1]!.split(" "));
    const tools = invocations.map((words) => toolForCliCommand(words));
    expect(tools).toEqual(
      toolDescriptorsForDoor("local")
        .map((descriptor) => descriptor.name)
        .filter((name) => HOSTED_CLI_TOOLS.has(name))
    );
    // Every hosted CLI tool is a real local-or-both tool with a row.
    expect([...HOSTED_CLI_TOOLS].sort()).toEqual([...tools].sort());
    expect(new Set(tools).size).toBe(tools.length);
    expect(rendered).not.toContain("draftmesh task complete");
    expect(rendered).toContain("draftmesh decide <path> <markerId> <action>");
  });

  it("projects required flags and optional positional arguments from each schema", () => {
    const rendered = renderToolReference("local", "cli");
    expect(rendered).toContain("draftmesh marker add <path> --ws <workspaceId> --base-version-id <baseVersionId> --anchor-json <anchor> --text <text>");
    expect(rendered).toContain("draftmesh ws map [<path>] --ws <workspaceId>");
    expect(rendered).not.toContain("--workspace-id");
    expect(rendered).not.toContain("--previous-agent-id");
  });

  it("lists no command a token is refused (#1407)", () => {
    const cli = renderToolReference("local", "cli");
    for (const refused of ["draftmesh memory add", "draftmesh ws create", "draftmesh ws link", "draftmesh people list", "draftmesh diagnostic", "draftmesh agent whoami"]) {
      expect(cli, refused).not.toContain(refused);
    }
    expect(toolForCliCommand(["memory", "add"])).toBeNull();
    // Phase 4: request_sign_off is allowed to a token, so the CLI lists it.
    expect(cli).toContain("draftmesh marker sign-off");
  });

  it("keeps the hosted reference on MCP and refuses nonexistent cloud CLI verbs", () => {
    expect(renderToolReference("cloud", "mcp")).toBe(renderToolReference("cloud"));
    expect(renderToolReference("cloud", "mcp")).toContain("- `get_health` — ");
    expect(() => renderToolReference("cloud", "cli")).toThrow("CLI references require the local door");
  });
});
