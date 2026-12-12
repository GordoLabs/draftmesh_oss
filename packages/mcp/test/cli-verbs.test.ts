import { describe, expect, it } from "vitest";
import { z } from "zod";
import { CLI_VERBS, descriptorForTool, projectCliArguments, toolForCliCommand } from "../src/cli/verbs.js";
import type { VerbSpec } from "../src/cli/verbs.js";
import { toolDescriptorsForDoor } from "../src/reference.js";

describe("generated CLI verb table", () => {
  it("routes every local-door tool exactly once", () => {
    const local = toolDescriptorsForDoor("local").map((descriptor) => descriptor.name).sort();
    expect(Object.keys(CLI_VERBS).sort()).toEqual(local);
    const commands = Object.values(CLI_VERBS).map((spec) => spec.command.join(" "));
    expect(new Set(commands).size).toBe(commands.length);
  });

  it("projects every local input schema without throwing", () => {
    for (const descriptor of toolDescriptorsForDoor("local")) {
      const args = projectCliArguments(descriptor);
      expect(descriptor.inputSchema).toBeInstanceOf(z.ZodObject);
      if (!(descriptor.inputSchema instanceof z.ZodObject)) continue;
      expect(args.map((arg) => arg.name)).toEqual(Object.keys(descriptor.inputSchema.shape));
    }
  });

  it("resolves every verb to its local-door descriptor, positionals included", () => {
    for (const descriptor of toolDescriptorsForDoor("local")) {
      const resolved = descriptorForTool(descriptor.name as keyof typeof CLI_VERBS);
      // Not the same OBJECT (#657): the CLI's copy is rendered over the
      // descriptor stub's capabilities, so only its wording differs.
      expect({ name: resolved.name, door: resolved.door }).toEqual({ name: descriptor.name, door: descriptor.door });
      expect(resolved.title).toBe(descriptor.title);
      const names = new Set(projectCliArguments(resolved).map((arg) => arg.name));
      const verb: VerbSpec = CLI_VERBS[descriptor.name as keyof typeof CLI_VERBS];
      for (const positional of verb.positional ?? []) {
        expect({ tool: descriptor.name, positional, known: names.has(positional) }).toEqual({
          tool: descriptor.name,
          positional,
          known: true,
        });
      }
    }
  });

  it("renders descriptions for the local door, never the empty-surface fallback (#657)", () => {
    for (const descriptor of toolDescriptorsForDoor("local")) {
      const resolved = descriptorForTool(descriptor.name as keyof typeof CLI_VERBS);
      expect({ tool: resolved.name, description: resolved.description }).not.toEqual(
        expect.objectContaining({ description: expect.stringMatching(/not available on this server/i) })
      );
    }
    expect(descriptorForTool("search_docs").description).toContain(
      "Search documents by name, text or meaning; retry an empty indexing or indexPartial result."
    );
  });

  it("has no verb for the local door's deleted tools (#1407)", () => {
    for (const gone of ["register_workspace", "connect_cloud", "watch_reviews", "complete_task"]) {
      expect(Object.keys(CLI_VERBS)).not.toContain(gone);
    }
    for (const words of [["ws", "register"], ["cloud", "connect"], ["watch"], ["task", "complete"]]) {
      expect(toolForCliCommand(words)).toBeNull();
    }
  });

  // Issue #469: a `.refine` on the schema would wrap dueDate in ZodEffects and
  // project it as `--due-date-json`, which no one would type.
  it("gives request_sign_off's dueDate a plain string flag", () => {
    const signOff = toolDescriptorsForDoor("local").find((tool) => tool.name === "request_sign_off")!;
    expect(projectCliArguments(signOff)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "dueDate", flag: "--due-date", kind: "string" }),
      ])
    );
  });

  it("uses JSON flags for nested inputs and file flags for content strings", () => {
    const ask = toolDescriptorsForDoor("local").find((tool) => tool.name === "ask_question")!;
    expect(projectCliArguments(ask)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "anchor", flag: "--anchor-json", kind: "json" }),
        expect.objectContaining({ name: "prompt", flag: "--prompt", fromFile: false }),
      ])
    );
    const add = toolDescriptorsForDoor("local").find((tool) => tool.name === "add_comment")!;
    expect(projectCliArguments(add)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "text", flag: "--text", fromFile: true }),
      ])
    );
  });
});
