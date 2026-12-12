import { z } from "zod";
import { createToolDefinitions } from "../registry.js";
import type { ToolDescriptor } from "../registry.js";
import { toolDescriptorStub } from "../tool-descriptor-stub.js";

type ToolDefinitions = ReturnType<typeof createToolDefinitions>;
export type ToolName = {
  [Name in keyof ToolDefinitions]: ToolDefinitions[Name]["door"] extends "cloud"
    ? never
    : ToolDefinitions[Name]["name"];
}[keyof ToolDefinitions] & string;

export interface VerbSpec {
  command: readonly [string] | readonly [string, string];
  positional?: readonly string[];
  aliases?: readonly string[];
}

/**
 * Total by design: adding a non-cloud-only tool without deciding how the CLI
 * exposes it is a compile failure.
 */
export const CLI_VERBS = {
  list_workspaces: { command: ["ws", "list"] },
  list_docs: { command: ["doc", "list"] },
  read_doc: { command: ["doc", "read"], positional: ["path"] },
  search_docs: { command: ["doc", "search"], positional: ["query"] },
  read_workspace_map: { command: ["ws", "map"], positional: ["path"] },
  read_history: { command: ["doc", "history"], positional: ["path"] },
  read_doc_version: { command: ["doc", "version"], positional: ["path", "versionId"] },
  read_asset: { command: ["doc", "asset"], positional: ["path"] },
  query_markers: { command: ["marker", "query"] },
  find_questions: { command: ["marker", "questions"], positional: ["path"] },
  add_comment: { command: ["marker", "add"], positional: ["path"] },
  ask_question: { command: ["marker", "ask"], positional: ["path"] },
  answer_question: { command: ["marker", "answer"], positional: ["path", "markerId"] },
  reply_to_marker: { command: ["marker", "reply"], positional: ["path", "markerId"] },
  set_marker_status: { command: ["marker", "status"], positional: ["path", "markerId", "status"] },
  suggest_edit: { command: ["doc", "suggest"], positional: ["path"] },
  save_doc: { command: ["doc", "save"], positional: ["path"] },
  describe_doc: { command: ["doc", "describe"], positional: ["path"] },
  request_sign_off: { command: ["marker", "sign-off"], positional: ["path"] },
  decide_suggestion: { command: ["decide"], positional: ["path", "markerId", "action"] },
  // Phase 4 (p4-interfaces §7.2). The hand-written `doc delete`
  // (hosted-dispatch.ts) intercepts first and calls the same /v1 DELETE.
  approve_doc: { command: ["doc", "approve"], positional: ["path"] },
  rename_doc: { command: ["doc", "rename"], positional: ["from", "to"] },
  delete_doc: { command: ["doc", "delete"], positional: ["path"] },
  rollback_doc: { command: ["doc", "rollback"], positional: ["path", "versionId"] },
  create_workspace: { command: ["ws", "create"], positional: ["name"] },
  get_health: { command: ["diagnostic", "health"] },
  // #1181: `draftmesh whoami` already names the device's cloud sign-in, so
  // the acting agent's identity is its own noun.
  whoami: { command: ["agent", "whoami"] },
  list_people: { command: ["people", "list"] },
} as const satisfies Record<ToolName, VerbSpec>;

export type CliArgumentKind = "string" | "number" | "boolean" | "enum" | "string[]" | "json";

export interface CliArgumentSpec {
  name: string;
  flag: string;
  kind: CliArgumentKind;
  required: boolean;
  description?: string;
  values?: readonly string[];
  fromFile: boolean;
}

const CONTENT_ARGUMENTS = new Set(["content", "text", "replacement", "summary", "note"]);

export function kebabCase(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}

function unwrap(schema: z.ZodType): { schema: z.ZodType; required: boolean } {
  let current = schema;
  let required = true;
  while (
    current instanceof z.ZodOptional ||
    current instanceof z.ZodDefault ||
    current instanceof z.ZodNullable
  ) {
    if (current instanceof z.ZodOptional || current instanceof z.ZodDefault) required = false;
    current = current.unwrap() as z.ZodType;
  }
  return { schema: current, required };
}

function argumentKind(schema: z.ZodType): Pick<CliArgumentSpec, "kind" | "values"> {
  if (schema instanceof z.ZodString) return { kind: "string" };
  if (schema instanceof z.ZodNumber) return { kind: "number" };
  if (schema instanceof z.ZodBoolean) return { kind: "boolean" };
  if (schema instanceof z.ZodEnum) return { kind: "enum", values: schema.options as readonly string[] };
  if (schema instanceof z.ZodArray) {
    const item = unwrap(schema.element as z.ZodType).schema;
    if (item instanceof z.ZodString) return { kind: "string[]" };
  }
  return { kind: "json" };
}

/**
 * A one-line JSON shape for a `--<name>-json` flag's help (#442): the CLI
 * help never said what `--anchor-json` wants. `"key"?` marks an optional key.
 * Depth-bounded; anything it cannot name renders as `…`.
 */
export function describeJsonShape(raw: z.ZodType, depth = 0): string {
  const { schema } = unwrap(raw);
  if (depth > 4) return "…";
  if (schema instanceof z.ZodString) return "string";
  if (schema instanceof z.ZodNumber) return "number";
  if (schema instanceof z.ZodBoolean) return "boolean";
  if (schema instanceof z.ZodLiteral) return JSON.stringify(schema.value);
  if (schema instanceof z.ZodEnum) {
    return (schema.options as readonly string[]).map((value) => JSON.stringify(value)).join(" | ");
  }
  if (schema instanceof z.ZodArray) {
    const item = describeJsonShape(schema.element as z.ZodType, depth + 1);
    return item.includes(" | ") ? `(${item})[]` : `${item}[]`;
  }
  if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    const options = (schema.options as readonly z.ZodType[]).map((option) =>
      describeJsonShape(option, depth + 1)
    );
    return options.join(" | ");
  }
  if (schema instanceof z.ZodObject) {
    const entries = Object.entries(schema.shape as Record<string, z.ZodType>).map(
      ([key, value]) =>
        `"${key}"${unwrap(value).required ? "" : "?"}: ${describeJsonShape(value, depth + 1)}`
    );
    return `{${entries.join(", ")}}`;
  }
  return "…";
}

/** Project the registry's closed Zod object into stable CLI flags. */
export function projectCliArguments(descriptor: ToolDescriptor): readonly CliArgumentSpec[] {
  if (!(descriptor.inputSchema instanceof z.ZodObject)) {
    throw new Error(`${descriptor.name} CLI schema must be an object`);
  }
  const shape = descriptor.inputSchema.shape;
  return Object.entries(shape).map(([name, raw]) => {
    const rawSchema = raw as z.ZodType;
    const { schema, required } = unwrap(rawSchema);
    const projected = argumentKind(schema);
    const baseFlag = name === "workspaceId" ? "--ws" : `--${kebabCase(name)}`;
    return {
      name,
      flag: projected.kind === "json" ? `${baseFlag}-json` : baseFlag,
      ...projected,
      required,
      ...(rawSchema.description === undefined ? {} : { description: rawSchema.description }),
      fromFile: CONTENT_ARGUMENTS.has(name) && schema instanceof z.ZodString,
    };
  });
}

/**
 * Issue #657: descriptions are rendered over the descriptor stub's
 * capabilities, never the registry's empty-surface default, which reads
 * "Semantic mode is not available on this server." for search_docs. Only
 * descriptions vary with the surface; the input schemas the CLI parses with
 * do not. Cloud-only tools have no verb.
 */
const CLI_DESCRIPTORS: readonly ToolDescriptor[] = Object.freeze(
  Object.values(createToolDefinitions(toolDescriptorStub()))
);

export function descriptorForTool(name: ToolName): ToolDescriptor {
  const descriptor = CLI_DESCRIPTORS.find(
    (candidate) => candidate.name === name && candidate.door !== "cloud"
  );
  if (descriptor === undefined) throw new Error(`missing tool descriptor: ${name}`);
  return descriptor;
}

export function cliCommand(spec: VerbSpec): string {
  return ["draftmesh", ...spec.command].join(" ");
}

export function toolForCliCommand(words: readonly string[]): ToolName | null {
  for (const [name, spec] of Object.entries(CLI_VERBS) as Array<[ToolName, VerbSpec]>) {
    if (spec.command.length > words.length) continue;
    if (spec.command.every((part, index) => words[index] === part)) return name;
    if (spec.aliases?.some((alias) => words[0] === alias) === true) return name;
  }
  return null;
}
