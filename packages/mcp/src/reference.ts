import { TOOL_DESCRIPTORS } from "./registry.js";
import type { ToolDescriptor, ToolDoor } from "./registry.js";
import { CLI_VERBS, cliCommand, projectCliArguments } from "./cli/verbs.js";
import { HOSTED_CLI_TOOLS } from "./cli/hosted-tools.js";
import type { VerbSpec } from "./cli/verbs.js";

export type ReferenceDoor = Exclude<ToolDoor, "both">;
export type ReferenceFormat = "mcp" | "cli";

export const GENERATED_TOOLS_START = "<!-- generated:tools:start -->";
export const GENERATED_TOOLS_END = "<!-- generated:tools:end -->";

function compareToolNames(left: ToolDescriptor, right: ToolDescriptor): number {
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}

/** The complete catalog for one door, in a stable order suitable for committed docs. */
export function toolDescriptorsForDoor(door: ReferenceDoor): readonly ToolDescriptor[] {
  const descriptors = TOOL_DESCRIPTORS.filter(
    (descriptor) => descriptor.door === "both" || descriptor.door === door
  ).sort(compareToolNames);
  const names = new Set<string>();
  for (const descriptor of descriptors) {
    if (names.has(descriptor.name)) {
      throw new Error(`duplicate ${door} tool descriptor: ${descriptor.name}`);
    }
    names.add(descriptor.name);
  }
  return descriptors;
}

function cliInvocation(descriptor: ToolDescriptor): string {
  if (!(descriptor.name in CLI_VERBS)) {
    throw new Error(`no CLI verb for ${descriptor.name}`);
  }
  const verb: VerbSpec = CLI_VERBS[descriptor.name as keyof typeof CLI_VERBS];
  const arguments_ = projectCliArguments(descriptor);
  const positionals = verb.positional ?? [];
  const parts = [cliCommand(verb)];
  for (const name of positionals) {
    const argument = arguments_.find((candidate) => candidate.name === name);
    if (argument === undefined) throw new Error(`${descriptor.name} has no positional argument ${name}`);
    parts.push(argument.required ? `<${name}>` : `[<${name}>]`);
  }
  for (const argument of arguments_) {
    if (!argument.required || positionals.includes(argument.name)) continue;
    parts.push(argument.kind === "boolean" ? argument.flag : `${argument.flag} <${argument.name}>`);
  }
  return parts.join(" ");
}

/** Render the byte-exact block committed in each DraftMesh skill. */
export function renderToolReference(door: ReferenceDoor, format: ReferenceFormat = "mcp"): string {
  if (format === "cli" && door !== "local") throw new Error("CLI references require the local door");
  // The CLI is hosted-only (#1407): list only what it can run with a token.
  const descriptors =
    format === "cli"
      ? toolDescriptorsForDoor(door).filter((descriptor) => HOSTED_CLI_TOOLS.has(descriptor.name))
      : toolDescriptorsForDoor(door);
  const rows = descriptors.map(
    (descriptor) => `- \`${format === "cli" ? cliInvocation(descriptor) : descriptor.name}\` — ${descriptor.title}`
  );
  return [
    GENERATED_TOOLS_START,
    "## Tool reference",
    "",
    format === "cli"
      ? "CLI commands and their required arguments. Use a command's --help for optional flags and file-backed forms; availability depends on the credential's capability and the person's access:"
      : "DraftMesh can expose these tools through this door; availability on a connection depends on its capabilities:",
    "",
    ...rows,
    GENERATED_TOOLS_END,
  ].join("\n");
}
