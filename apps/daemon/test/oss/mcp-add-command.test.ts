import { describe, expect, it } from "vitest";
import { mcpAddCommand } from "../../src/oss/types.js";

describe("mcpAddCommand", () => {
  it("builds the claude mcp add line", () => {
    expect(mcpAddCommand("http://127.0.0.1:4400", "dm_agt_x")).toBe(
      "claude mcp add --transport http draftmesh http://127.0.0.1:4400/mcp --header 'Authorization: Bearer dm_agt_x'"
    );
  });

  it("does not double a trailing slash on the origin", () => {
    expect(mcpAddCommand("https://docs.example.com/", "dm_agt_x")).toBe(
      "claude mcp add --transport http draftmesh https://docs.example.com/mcp --header 'Authorization: Bearer dm_agt_x'"
    );
  });

  it("shell-quotes a name and a token carrying a single quote", () => {
    expect(mcpAddCommand("http://127.0.0.1:4400", "dm_agt_it's", "my server")).toBe(
      "claude mcp add --transport http 'my server' http://127.0.0.1:4400/mcp --header 'Authorization: Bearer dm_agt_it'\\''s'"
    );
    expect(mcpAddCommand("http://127.0.0.1:4400", "dm_agt_x", "o'brien")).toBe(
      "claude mcp add --transport http 'o'\\''brien' http://127.0.0.1:4400/mcp --header 'Authorization: Bearer dm_agt_x'"
    );
  });

  it("quotes shell metacharacters in the name", () => {
    expect(mcpAddCommand("http://127.0.0.1:4400", "dm_agt_x", "a;rm -rf ~")).toContain(" 'a;rm -rf ~' ");
  });
});
