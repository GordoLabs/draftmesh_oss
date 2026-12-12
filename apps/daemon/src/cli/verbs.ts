import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { formatDescriptorForPath, isErrorEnvelope, isWritableAssetPath, quoteUntrustedName, staleRefusalMessage } from "@draftmesh/contracts";
import type { ErrorEnvelope } from "@draftmesh/contracts";
import {
  CLI_VERBS,
  cliCommand,
  descriptorForTool,
  describeJsonShape,
  projectCliArguments,
  toolForCliCommand,
} from "@draftmesh/mcp/cli/verbs";
import type { CliArgumentSpec, ToolName, VerbSpec } from "@draftmesh/mcp/cli/verbs";
import { forbiddenHint, staleFactsOf } from "@draftmesh/mcp/errors";
import { exactQuoteOccurrences } from "@draftmesh/engine/docs/quote-occurrences";
import { versionNumberLabel } from "@draftmesh/engine/history/text-ordinal";
import { HISTORY_WINDOW_END_LINE } from "@draftmesh/engine/history/history-window";
import type { CliToolClient } from "./tool-call.js";
import { WORKSPACE_ARCHIVE_HELP_ROWS } from "./workspace-archive.js";
import { DOC_DELETE_HELP_ROWS, WS_DELETED_HELP_ROWS } from "./doc-delete.js";
import { docPathProblem, workspaceProblem } from "./doc-path.js";
import { HOSTED_TOOLS } from "./hosted-tools.js";

/** What a verb needs from its door (#1001): one tool call at a time, and a close. */
export type CliVerbClient = Pick<CliToolClient, "callTool" | "close">;
import {
  buildSuggestionHunks,
  createReadLedger,
  findOtherAgentRead,
  formatDryRunHunks,
  scratchSha256,
  type OtherAgentRead,
} from "./file-content.js";
import { defaultWorkspaceResolution, HOSTED_NO_WORKSPACE_MESSAGE, jsonTextValue, parseWorkspaceRows, resolveWorkspaceFlag } from "./workspace.js";

export interface GlobalCliOptions {
  json: boolean;
  workspaceId?: string;
  agentName?: string;
  maxChars?: number;
  fields?: string[];
}

export interface ParsedVerbInvocation {
  toolName: ToolName;
  args: Record<string, unknown>;
  global: GlobalCliOptions;
  /** Argument names whose value was read from a file or stdin (`--<flag>-from`). */
  fromFile?: string[];
}

export type ParseVerbResult =
  | { ok: true; value: ParsedVerbInvocation }
  | { ok: false; message: string };

const GLOBAL_VALUE_FLAGS = new Set(["--ws", "--agent", "--max-chars", "--fields"]);

function formatVerbGroupHelp(group: string): string | null {
  const commands = (Object.entries(CLI_VERBS) as Array<[ToolName, VerbSpec]>)
    // #1586: list only what the hosted CLI can run. A refused verb (ws create,
    // marker sign-off, ws link…) keeps its refusal, which names the way through.
    .filter(([name, spec]) => spec.command.length === 2 && spec.command[0] === group && HOSTED_TOOLS.has(name))
    .map(([toolName, spec]) => ({
      command: spec.command[1]!,
      summary: descriptorForTool(toolName).title,
    }));
  // #1407 Phase 2 (D11): `ws export` / `ws import` are plain HTTP verbs, not
  // projected tools, so the registry does not list them.
  if (group === "ws") commands.push(...WORKSPACE_ARCHIVE_HELP_ROWS, ...WS_DELETED_HELP_ROWS);
  // #1648 (spec §4.6): delete, restore and the deleted list have no tool either.
  if (group === "doc") commands.push(...DOC_DELETE_HELP_ROWS);
  if (commands.length === 0) return null;
  const width = Math.max(...commands.map(({ command }) => command.length)) + 2;
  return [
    `Usage: draftmesh ${group} <command> [options]`,
    "",
    "Commands:",
    ...commands.map(({ command, summary }) => `  ${command.padEnd(width)}${summary}`),
    "",
    `Run \`draftmesh ${group} <command> --help\` for command-specific flags.`,
  ].join("\n");
}

export function formatVerbHelp(argv: readonly string[]): string | null {
  const words: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const { flag, inline } = splitFlag(arg);
    if (flag === "--help" || flag === "-h" || flag === "--json") continue;
    if (GLOBAL_VALUE_FLAGS.has(flag)) {
      if (inline === undefined) index += 1;
      continue;
    }
    if (!arg.startsWith("-")) words.push(arg);
  }
  const toolName = toolForCliCommand(words);
  if (toolName === null) {
    return words.length === 1 && words[0] !== undefined
      ? formatVerbGroupHelp(words[0])
      : null;
  }
  const verb: VerbSpec = CLI_VERBS[toolName];
  const descriptor = descriptorForTool(toolName);
  const positionals = verb.positional ?? [];
  const arguments_ = projectCliArguments(descriptor);
  const usage = [cliCommand(verb)];
  for (const name of positionals) {
    const argument = arguments_.find((candidate) => candidate.name === name);
    usage.push(argument?.required === false ? `[<${name}>]` : `<${name}>`);
  }
  const inputShape = (descriptor.inputSchema as { shape?: Record<string, unknown> }).shape ?? {};
  const hiddenFlags = HOSTED_HIDDEN_ARGUMENTS[toolName] ?? [];
  const options = arguments_
    .filter((argument) => !positionals.includes(argument.name) && !hiddenFlags.includes(argument.name))
    .map((argument) => {
      const value =
        argument.kind === "boolean"
          ? argument.name === "includeContent"
            ? " <true|false>"
            : ""
          : ` <${argument.name}>`;
      const required = argument.required ? " (required)" : "";
      const from = argument.fromFile ? `; ${argument.flag}-from <path|->` : "";
      const override = HOSTED_ARGUMENT_NOTES[toolName]?.[argument.name];
      const described = override ?? argument.description;
      const notes = described === undefined ? [] : [cliHelpText(described)];
      // #442: `--options "x,y"` became ONE option containing a comma. The
      // flag is repeatable (a value may itself contain a comma, so it is
      // never split) — say so, with the literal spelling.
      if (argument.kind === "string[]") {
        notes.push(
          `Repeatable: pass the flag once per value (${argument.flag} a ${argument.flag} b). ` +
            "Values are never split on commas."
        );
      }
      // …and `--anchor-json` never said what JSON it wanted.
      if (argument.kind === "json") {
        const schema = inputShape[argument.name];
        if (schema !== undefined) {
          notes.push(`JSON: ${describeJsonShape(schema as Parameters<typeof describeJsonShape>[0])}`);
        }
      }
      return `  ${argument.flag}${value}${from}${required}${notes.map((note) => `\n      ${note}`).join("")}`;
    });
  const special =
    toolName === "read_doc"
      ? [
          "  --out <scratch-file>\n      Write exact whole-document bytes and record the read version (refuses --section, --offset and --limit).\n      With --json, print version and file metadata.\n" +
            "      Refuses to overwrite a file edited since DraftMesh last wrote or saved it.",
          "  --force\n      With --out, overwrite the scratch file even if it holds unsaved edits.",
          "  --raw\n      Print the document text exactly as stored, markers intact, and nothing else on stdout.\n" +
            "      The versionId (and nextOffset for a page, or the size when --max-chars cut it) goes to stderr.\n" +
            "      Works with --section, --offset/--limit and --max-chars; refuses --json, --fields and --out.",
        ]
      : toolName === "save_doc"
        ? [
            "  --from <scratch-file>\n      Read complete content from disk; uses the read ledger unless --base is given.\n" +
              "      With no recorded base, creates a new file; an existing file is refused, never overwritten.",
            "  --base <versionId>\n      Explicit safe base for --from.",
          ]
        : toolName === "suggest_edit"
          ? [
              "  --from <scratch-file>\n      Diff a scratch copy and submit one suggestion per changed hunk.\n" +
                "      --note goes on every hunk; --mentions-json notifies once, on the first hunk.",
              "  --dry-run\n      Print hunks without writing.",
            ]
          : [];
  return [
    `Usage: ${usage.join(" ")} [options]`,
    "",
    descriptor.title,
    // #1586: the MCP description speaks to agents in tool names and offers
    // what this door refuses; the CLI says what it can do, in its own verbs.
    ...(HOSTED_TOOLS.has(toolName) ? [] : [HOSTED_UNAVAILABLE_LINE]),
    cliHelpText(HOSTED_DESCRIPTIONS[toolName] ?? descriptor.description),
    // Issue #453. Said here, not in the MCP description: that one is held to
    // the tools/list byte budget, and the result field names itself anyway.
    ...(toolName === "save_doc"
      ? [
          "The result's orphanedMarkers lists open markers whose quoted text this save removed; " +
            "reanchoredMarkers lists comments and questions moved to a table row this save rewrote; " +
            "outdated lists the sign-offs this save put out of date.",
        ]
      : []),
    // Issue #999, same reasoning: the schema field carries no description
    // (tools/list budget), so the CLI says what --verbose adds.
    ...(toolName === "list_workspaces" || toolName === "list_docs" || toolName === "search_docs"
      ? ["Rows are compact by default; --verbose returns every field."]
      : []),
    // #1581: the wire keeps these fields for older clients; say what they mean here.
    ...(toolName === "list_workspaces"
      ? ['On the hosted service every row has state "synced" and syncEnabled true: they are constant, not a status. path holds the workspace\'s name, not a folder.']
      : []),
    "",
    "Options:",
    ...options,
    ...special,
    "  --json\n      Print machine-readable output.",
    "  --fields <paths>\n      With --json, select comma-separated dot paths; omit missing fields and project arrays per item. Parent paths include all descendants.",
    "  --max-chars <count>\n      Limit the output preview to Unicode code points; truncation reports original UTF-8 bytes. JSON uses {truncated, originalBytes, preview}.",
    `  --agent <name>\n      ${AGENT_FLAG_HELP}`,
  ].join("\n");
}

/** #1586: `--agent` names the caller in the CLI's read record; DraftMesh attributes writes to the credential. */
export const AGENT_FLAG_HELP =
  "Label this invocation with an assistant name; doc read and doc save pair by it. DraftMesh attributes writes to the credential, not this name.";

/** #1586: what a verb's help says when the hosted CLI refuses it outright. */
export const HOSTED_UNAVAILABLE_LINE = "Not available to the DraftMesh CLI: the CLI refuses it.";

/**
 * #1586: flags the hosted door refuses (hosted-client.ts `save_doc`), so help
 * does not offer them. The parser still accepts them, so the refusal names
 * the whole-document save instead of an unknown flag.
 */
const HOSTED_HIDDEN_ARGUMENTS: Partial<Record<ToolName, readonly string[]>> = {
  save_doc: ["section", "append", "edits", "chunk"],
};

/** #1586: argument notes whose registry text describes a refused flag. */
const HOSTED_ARGUMENT_NOTES: Partial<Record<ToolName, Record<string, string>>> = {
  save_doc: { content: "Complete text with markers." },
};

/** #1586: descriptions the CLI states itself, where the registry's offers a refused path. */
const HOSTED_DESCRIPTIONS: Partial<Record<ToolName, string>> = {
  save_doc:
    "Save only when asked. Send the complete document: --content, --content-from or --from for text, " +
    "or --content-base64. A document that exists needs its last-read version as the base.",
};

/**
 * #1586: registry prose in CLI terms. A `list_people` pointer is dropped, not
 * translated: `draftmesh people list` is refused to the CLI too (#1192); every
 * other tool name becomes its command.
 */
function cliHelpText(text: string): string {
  return cliVocabulary(
    text
      .replace(/\s*Look up (?:the assignee|mentions) with list_people(?: first)?\./g, "")
      .trim()
  );
}

/**
 * #639/#657: the line a refusal's `detail` earns in plain-text output, or null.
 * Shared messages are deliberately feature-agnostic ("That isn't available in
 * this copy of DraftMesh"), so the reason — the host's semantic search
 * being unavailable, say — rides in `detail`, which --json always
 * showed and plain text dropped. Printed verbatim (it may open with a path).
 * Skipped when it would only repeat the message: the message already holds
 * it, or the MCP door already spelled a `forbidden`'s reason out in the
 * message (`forbiddenHint`, which the detail paraphrases).
 */
function plainErrorDetail(envelope: ErrorEnvelope): string | null {
  const detail = typeof envelope.detail === "string" ? envelope.detail.trim() : "";
  if (detail === "" || envelope.message.includes(detail)) return null;
  if (envelope.code === "forbidden" && forbiddenHint(envelope) !== "") return null;
  return detail;
}

/**
 * #1210: each MCP tool name that has a verb, as the command a person runs.
 * Only underscore names are rewritten: `whoami` is also an ordinary word. `\b` treats `_` as a word character, so `read_doc` never
 * matches inside `read_doc_version`; a name the copy already quoted in
 * backticks is replaced with its quotes, never quoted twice.
 */
const CLI_TOOL_COMMANDS: ReadonlyMap<string, string> = new Map(
  (Object.entries(CLI_VERBS) as Array<[ToolName, VerbSpec]>)
    .filter(([name]) => name.includes("_"))
    .map(([name, spec]) => [name, `\`${cliCommand(spec)}\``] as const)
);

/** One pass over every name, longest first, so a match is judged against the whole text. */
const CLI_TOOL_NAME_PATTERN = new RegExp(
  `(\`?)\\b(${[...CLI_TOOL_COMMANDS.keys()].sort((a, b) => b.length - a.length).join("|")})\\b\\1`,
  "g"
);

/**
 * #1210: the shared MCP error copy names tools because agents are its primary
 * reader; the CLI prints the same words to a person, who can only run verbs.
 * Plain-text stderr only: --json keeps the host's envelope byte-for-byte.
 *
 * `callerValues` are strings the person supplied (a path, a workspace name,
 * content, a scratch file): the copy may quote them back (#1248's not_found
 * names the path and workspace), and they are printed exactly as given — a
 * document at `api/save_doc.md` is never shown as `api/\`draftmesh doc save\`.md`.
 */
export function cliVocabulary(text: string, callerValues: readonly string[] = []): string {
  const shielded: Array<readonly [number, number]> = [];
  for (const value of new Set(callerValues)) {
    if (value === "" || !hasToolName(value)) continue;
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) {
      shielded.push([at, at + value.length]);
    }
  }
  return text.replace(CLI_TOOL_NAME_PATTERN, (match: string, _quote: string, name: string, offset: number) => {
    const end = offset + match.length;
    if (shielded.some(([from, to]) => offset < to && end > from)) return match;
    return CLI_TOOL_COMMANDS.get(name) ?? match;
  });
}

function hasToolName(text: string): boolean {
  CLI_TOOL_NAME_PATTERN.lastIndex = 0;
  const found = CLI_TOOL_NAME_PATTERN.test(text);
  CLI_TOOL_NAME_PATTERN.lastIndex = 0;
  return found;
}

/** Every string the person supplied to this invocation, at any depth of its arguments. */
function invocationCallerValues(invocation: ParsedVerbInvocation, extra: readonly (string | null | undefined)[] = []): string[] {
  const values: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === "string") values.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(visit);
  };
  visit(invocation.args);
  visit([invocation.global.workspaceId, invocation.global.agentName, ...extra]);
  return values;
}

/**
 * The MCP envelope speaks in MCP tool names and Markdown because agents are
 * its primary reader. The CLI's decide refusal is also shown directly to a
 * person, so do not leak Markdown emphasis into terminal output (#578/#674);
 * `cliVocabulary` turns every tool name into its command (#1210). The
 * original envelope remains untouched for --json.
 */
function plainErrorMessage(
  envelope: ErrorEnvelope,
  invocation: ParsedVerbInvocation,
  callerValues: readonly string[] = invocationCallerValues(invocation)
): string {
  if (
    invocation.toolName !== "decide_suggestion" ||
    envelope.code !== "forbidden" ||
    envelope.reason !== "assistant_decide_not_enabled"
  ) {
    return cliVocabulary(envelope.message, callerValues);
  }
  return cliVocabulary(
    envelope.message.replaceAll("**Agents may accept and reject suggestions**", '"Agents may accept and reject suggestions"'),
    callerValues
  );
}

/**
 * A refusal as a person reads it on stderr (#1210): the envelope's message and
 * any detail in CLI vocabulary, or, with --json, the result exactly as the
 * door returned it. Sites that printed `outputText` for a refusal printed the
 * raw envelope JSON even in plain mode.
 */
function refusalText(result: CallToolResult, invocation: ParsedVerbInvocation): string {
  if (invocation.global.json) return outputText(result, true);
  const value = jsonTextValue(result);
  const callerValues = invocationCallerValues(invocation);
  if (!isErrorEnvelope(value)) return cliVocabulary(outputText(result, false), callerValues);
  const detail = plainErrorDetailForInvocation(value, invocation, callerValues);
  return [plainErrorMessage(value, invocation, callerValues), ...(detail === null ? [] : [detail])].join("\n");
}

/** A refusal's detail in CLI vocabulary; `--json` keeps the host's complete envelope. */
function plainErrorDetailForInvocation(
  envelope: ErrorEnvelope,
  _invocation: ParsedVerbInvocation,
  callerValues: readonly string[]
): string | null {
  const detail = plainErrorDetail(envelope);
  return detail === null ? null : cliVocabulary(detail, callerValues);
}

/**
 * #1155: `doc save --from` sent no base because its own agent's ledger held no
 * read of this file, but another agent's did. The code stays `base_required`
 * (published contract); only the message changes, to name the mismatch
 * rather than send the person to repeat the read they already ran.
 */
export interface AgentLedgerMismatch {
  docPath: string;
  sourceFile: string;
  agentName: string;
  other: OtherAgentRead;
}

/**
 * #1582: the head of a stale save's refusal — the host's shared sentence
 * (who moved the document, when it could tell), recomputed from the
 * envelope's validated facts rather than read off `message`, which arrives
 * already carrying the MCP door's read_doc recovery; then the version the
 * document is on now. The mover's name is JSON-quoted and capped, as on the
 * MCP door: an agent reads this output, and an unquoted name would read as
 * DraftMesh's own words.
 */
function staleSaveHead(envelope: ErrorEnvelope): string {
  const facts = staleFactsOf(envelope);
  const shared = staleRefusalMessage({
    staleReason: facts.staleReason,
    movedBy: facts.movedBy,
    formatName: quoteUntrustedName,
  });
  const head = /[.!?]$/.test(shared) ? shared : `${shared}.`;
  return facts.currentVersionId === undefined ? head : `${head} The document is now at version ${facts.currentVersionId}.`;
}

function cliSaveErrorEnvelope(
  envelope: ErrorEnvelope,
  fileBacked: boolean,
  mismatch?: AgentLedgerMismatch,
  sentBase?: string
): ErrorEnvelope {
  if (envelope.code === "base_required" && mismatch !== undefined) {
    const recordedFor = mismatch.other.agentName === null
      ? "for a different --agent"
      : `for agent ${JSON.stringify(mismatch.other.agentName)}`;
    const retry = mismatch.other.agentName === null
      ? `\`draftmesh doc save ${mismatch.docPath} --from ${mismatch.sourceFile} --agent <the name the read used>\``
      : `\`draftmesh doc save ${mismatch.docPath} --from ${mismatch.sourceFile} --agent ${JSON.stringify(mismatch.other.agentName)}\``;
    return {
      ...envelope,
      message:
        "A safe base is required to update this existing document. " +
        `A read of ${mismatch.docPath} into ${mismatch.sourceFile} was recorded ${recordedFor}, ` +
        `not ${JSON.stringify(mismatch.agentName)}; pass the same --agent to doc read and doc save. ` +
        `Retry with ${retry}, or pass \`--base <versionId>\`. Nothing you sent was saved.`,
    };
  }
  if (envelope.code !== "precondition_failed" && envelope.code !== "base_required") return envelope;
  if (envelope.code === "precondition_failed" && staleFactsOf(envelope).staleReason === "base_unknown") {
    // #1582: the base itself names no version here, so nothing says what
    // changed since the caller's read: read the current content, re-apply the
    // change to it, and save with its version — never the old content again.
    const base = sentBase === undefined || sentBase === "" ? "sent" : sentBase;
    return {
      ...envelope,
      message:
        `The base version ${base} is not a version of this workspace. Run \`draftmesh doc read <path>\` for the ` +
        "current content and version, re-apply your change to THAT content, then save it with that version. " +
        "Do not resend content built on an earlier read: someone may have changed the document since, and it " +
        "would overwrite their change. Nothing you sent was saved.",
    };
  }
  const head = envelope.code === "base_required"
    ? "A safe base is required to update this existing document."
    : staleSaveHead(envelope);
  if (!fileBacked) {
    // #1244: `doc save --content` has no scratch file to point at.
    return {
      ...envelope,
      message:
        `${head} Run \`draftmesh doc read <path>\` for the current content and version, apply your change to it, ` +
        "then save again with `--base <versionId>`. Nothing you sent was saved.",
    };
  }
  return {
    ...envelope,
    // #1153: reading back into the SAME scratch file destroyed the agent's
    // only copy of its edit. Name a new file; `--out` also refuses to
    // overwrite an edited one.
    message:
      `${head} Your scratch file still holds your edit. Run \`draftmesh doc read <path> --out <new-scratch-file>\` ` +
      "to get the current content and version in a NEW file, carry your change into it " +
      "(diff your old scratch file against it), then run `draftmesh doc save <path> --from <new-scratch-file>`. " +
      "The read records the safe base; if it could not be recorded, pass `--base <versionId>`. " +
      "Nothing you sent was saved.",
  };
}

function warnToolError(
  result: CallToolResult,
  invocation: ParsedVerbInvocation,
  seams: RunVerbSeams,
  save?: { fileBacked: boolean; mismatch?: AgentLedgerMismatch }
): void {
  const rawValue = jsonTextValue(result);
  // #1244: only content that came from a file leaves a scratch file to name.
  const fileBacked = save?.fileBacked === true ||
    (invocation.fromFile ?? []).some((name) => name === "content" || name === "contentBase64");
  const value = isErrorEnvelope(rawValue) && invocation.toolName === "save_doc"
    ? cliSaveErrorEnvelope(
        rawValue,
        fileBacked,
        save?.mismatch,
        typeof invocation.args["baseVersionId"] === "string" ? invocation.args["baseVersionId"] : undefined
      )
    : rawValue;
  if (invocation.global.json) {
    seams.warn(JSON.stringify(value ?? { error: outputText(result, false) }));
    return;
  }
  // The save copy quotes the scratch file and agent names back (#1155).
  const mismatch = save?.mismatch;
  const callerValues = invocationCallerValues(invocation, [
    seams.env["DRAFTMESH_WS"],
    seams.agentName,
    mismatch?.docPath,
    mismatch?.sourceFile,
    mismatch?.agentName,
    mismatch?.other.agentName,
    // #1582: a mover's name is printed as given, never rewritten as a command
    // — raw, and in the quoted form the stale head prints it in.
    ...(() => {
      const name = isErrorEnvelope(value) ? staleFactsOf(value).movedBy?.name : undefined;
      return name === undefined ? [] : [name, quoteUntrustedName(name)];
    })(),
  ]);
  if (isErrorEnvelope(value)) {
    const detail = plainErrorDetailForInvocation(value, invocation, callerValues);
    seams.warn([
      plainErrorMessage(value, invocation, callerValues),
      ...(detail === null ? [] : [detail]),
    ].join("\n"));
  } else {
    seams.warn(cliVocabulary(outputText(result, false), callerValues));
  }
}

function splitFlag(arg: string): { flag: string; inline?: string } {
  const equals = arg.indexOf("=");
  return equals === -1
    ? { flag: arg }
    : { flag: arg.slice(0, equals), inline: arg.slice(equals + 1) };
}

function readFlagValue(
  argv: readonly string[],
  index: number,
  inline: string | undefined,
  flag: string,
  allowStdin = false
): { ok: true; value: string; consumed: number } | { ok: false; message: string } {
  if (inline !== undefined) {
    return inline.length === 0
      ? { ok: false, message: `${flag} needs a value` }
      : { ok: true, value: inline, consumed: 0 };
  }
  const value = argv[index + 1];
  return value === undefined || (value.startsWith("-") && !(allowStdin && value === "-"))
    ? { ok: false, message: `${flag} needs a value` }
    : { ok: true, value, consumed: 1 };
}

function extractGlobals(
  argv: readonly string[]
): { ok: true; words: string[]; global: GlobalCliOptions } | { ok: false; message: string } {
  const words: string[] = [];
  const global: GlobalCliOptions = { json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const { flag, inline } = splitFlag(arg);
    if (flag === "--json") {
      global.json = true;
      continue;
    }
    if (!GLOBAL_VALUE_FLAGS.has(flag)) {
      words.push(arg);
      continue;
    }
    const read = readFlagValue(argv, index, inline, flag);
    if (!read.ok) return read;
    index += read.consumed;
    if (flag === "--ws") global.workspaceId = read.value;
    if (flag === "--agent") global.agentName = read.value;
    if (flag === "--max-chars") {
      const parsed = Number(read.value);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        return { ok: false, message: "--max-chars needs a positive integer" };
      }
      global.maxChars = parsed;
    }
    if (flag === "--fields") {
      const fields = read.value.split(",").map((field) => field.trim());
      if (fields.some((field) => !/^[A-Za-z_$][\w$-]*(?:\.[A-Za-z_$][\w$-]*)*$/.test(field))) {
        return { ok: false, message: "--fields needs comma-separated dot paths (no array indices or wildcards)" };
      }
      global.fields = [...new Set([...(global.fields ?? []), ...fields])];
    }
  }
  if (global.fields !== undefined && !global.json) {
    return { ok: false, message: "--fields requires --json" };
  }
  return { ok: true, words, global };
}

function parseScalar(spec: CliArgumentSpec, value: string): unknown {
  switch (spec.kind) {
    case "number":
      return Number(value);
    case "boolean":
      return value !== "false" && value !== "0";
    case "json":
      return JSON.parse(value) as unknown;
    default:
      return value;
  }
}

export interface ParseVerbSeams {
  readFile(path: string): Promise<string>;
  /**
   * Raw bytes of a file, for `doc save --from` on a BINARY path — an image
   * (issue #473) or a .docx/.xlsx/.pptx — whose content must never pass
   * through a UTF-8 decode. Optional so existing seam fakes stay valid; the
   * default reads the file off disk.
   */
  readFileBytes?(path: string): Promise<Uint8Array>;
  readStdin(): Promise<string>;
}

const defaultParseSeams: ParseVerbSeams = {
  readFile: (filePath) => fs.readFile(filePath, "utf8"),
  readStdin: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  },
};

/** Parse registry-derived flags, then validate the final object with the original Zod schema. */
export async function parseVerbInvocation(
  argv: readonly string[],
  seams: ParseVerbSeams = defaultParseSeams
): Promise<ParseVerbResult> {
  const extracted = extractGlobals(argv);
  if (!extracted.ok) return extracted;
  const toolName = toolForCliCommand(extracted.words);
  if (toolName === null) return { ok: false, message: "Unknown DraftMesh CLI command." };
  const verb: VerbSpec = CLI_VERBS[toolName];
  const descriptor = descriptorForTool(toolName);
  const commandLength = verb.command.length;
  const rest = extracted.words.slice(commandLength);
  const projected = projectCliArguments(descriptor);
  const byFlag = new Map<string, CliArgumentSpec>();
  for (const spec of projected) {
    byFlag.set(spec.flag, spec);
    if (spec.fromFile) byFlag.set(`${spec.flag}-from`, spec);
  }
  const synthetic = (name: string, flag: string, kind: CliArgumentSpec["kind"] = "string"):
    CliArgumentSpec => ({ name, flag, kind, required: false, fromFile: false });
  if (toolName === "read_doc") {
    byFlag.set("--out", synthetic("__out", "--out"));
    byFlag.set("--raw", synthetic("__raw", "--raw", "boolean"));
    byFlag.set("--force", synthetic("__force", "--force", "boolean"));
  }
  if (toolName === "save_doc" || toolName === "suggest_edit") {
    byFlag.set("--from", synthetic("__from", "--from"));
  }
  if (toolName === "save_doc") {
    const base = projected.find((spec) => spec.name === "baseVersionId");
    if (base !== undefined) byFlag.set("--base", base);
  }
  if (toolName === "suggest_edit") {
    byFlag.set("--dry-run", synthetic("__dryRun", "--dry-run", "boolean"));
  }

  const args: Record<string, unknown> = {};
  if (extracted.global.workspaceId !== undefined) args["workspaceId"] = extracted.global.workspaceId;
  const positionals = verb.positional ?? [];
  let positionalIndex = 0;
  const readFromFile: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (!arg.startsWith("-")) {
      const name = positionals[positionalIndex];
      if (name === undefined) return { ok: false, message: `Unexpected argument: ${arg}` };
      args[name] = arg;
      positionalIndex += 1;
      continue;
    }

    const { flag, inline } = splitFlag(arg);
    const spec = byFlag.get(flag);
    if (spec === undefined) return { ok: false, message: `Unknown option for this command: ${flag}` };
    if (spec.kind === "boolean" && inline === undefined) {
      const explicit = rest[index + 1];
      if (
        spec.name === "includeContent" &&
        (explicit === "true" || explicit === "false" || explicit === "1" || explicit === "0")
      ) {
        args[spec.name] = parseScalar(spec, explicit);
        index += 1;
      } else {
        args[spec.name] = true;
      }
      continue;
    }
    const fromFile = spec.fromFile && flag.endsWith("-from");
    const read = readFlagValue(rest, index, inline, flag, fromFile);
    if (!read.ok) return read;
    index += read.consumed;
    if (fromFile) readFromFile.push(spec.name);
    try {
      const value = fromFile
        ? read.value === "-"
          ? await seams.readStdin()
          : await seams.readFile(read.value)
        : parseScalar(spec, read.value);
      if (spec.kind === "string[]") {
        const existing = args[spec.name];
        args[spec.name] = [...(Array.isArray(existing) ? existing : []), value];
      } else {
        args[spec.name] = value;
      }
    } catch (error: unknown) {
      return {
        ok: false,
        message: `${flag}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const outputControls = extracted.global.fields !== undefined || extracted.global.maxChars !== undefined;
  const fileBackedSuggest = toolName === "suggest_edit" && args["__from"] !== undefined;
  if ((args["__out"] !== undefined || fileBackedSuggest) && outputControls) {
    return { ok: false, message: "--fields and --max-chars cannot be combined with --out or --from" };
  }
  if (extracted.global.json && fileBackedSuggest) {
    return { ok: false, message: "--json cannot be combined with doc suggest --from" };
  }
  if (fileBackedSuggest) {
    // #1182: --from computes each hunk's op, anchor, replacement and base
    // itself. A flag it would ignore is refused by name, never dropped.
    const ignored = projected
      .filter((spec) => FROM_COMPUTED_SUGGEST_ARGS.has(spec.name) && args[spec.name] !== undefined)
      .map((spec) => spec.flag);
    if (ignored.length > 0) {
      return { ok: false, message: `doc suggest --from computes ${ignored.join(", ")} from the file; drop ${ignored.length === 1 ? "it" : "them"}.` };
    }
    // The per-hunk calls skip the whole-input parse below, so check what the
    // person typed here: a bad --mentions-json is a usage error, not hunk 1 failing.
    const shape = (descriptor.inputSchema as { shape?: Record<string, SafeParser> }).shape ?? {};
    for (const name of ["note", "mentions"]) {
      const field = shape[name];
      if (field === undefined || args[name] === undefined) continue;
      const checked = field.safeParse(args[name]);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        return {
          ok: false,
          message: validationMessage(toolName, issue && { ...issue, path: [name, ...issue.path] }, { [name]: args[name] }),
        };
      }
    }
  }
  if (toolName === "read_doc" && args["__raw"] === true) {
    if (args["__out"] !== undefined) {
      return { ok: false, message: "--raw prints to stdout; it cannot be combined with --out" };
    }
    if (extracted.global.json || extracted.global.fields !== undefined) {
      return { ok: false, message: "--raw prints the document text; it cannot be combined with --json or --fields" };
    }
  }
  if (toolName === "read_doc" && args["__force"] === true && args["__out"] === undefined) {
    return { ok: false, message: "--force only applies with --out" };
  }
  if (toolName === "read_doc" && args["__out"] !== undefined) {
    const refusal = partialExportRefusal(args);
    if (refusal !== null) return { ok: false, message: refusal };
  }
  if (toolName === "read_workspace_map" && extracted.global.fields !== undefined && args["format"] !== "json") {
    return { ok: false, message: "ws map --fields requires --format json as well as --json" };
  }
  // #1648 review: the one place every document verb's path passes. A `.` or
  // `..` segment would be resolved by the URL parser and take the request out
  // of the document, or the workspace, the caller named (doc-path.ts).
  // `ws map`'s path is a folder filter sent as a query value, never a route.
  if (verb.positional?.[0] === "path" && toolName !== "read_workspace_map" && typeof args["path"] === "string") {
    const problem = docPathProblem(args["path"]);
    if (problem !== null) return { ok: false, message: `draftmesh ${verb.command.join(" ")}: ${problem}` };
  }
  if (typeof args["workspaceId"] === "string") {
    const problem = workspaceProblem(args["workspaceId"]);
    if (problem !== null) return { ok: false, message: `draftmesh ${verb.command.join(" ")}: --ws: ${problem}` };
  }
  return {
    ok: true,
    value: { toolName, args, global: extracted.global, ...(readFromFile.length > 0 ? { fromFile: readFromFile } : {}) },
  };
}

/** The slice of a zod field the --from check needs; the daemon has no zod import of its own. */
interface SafeParser {
  safeParse(value: unknown):
    | { success: true }
    | { success: false; error: { issues: Array<ValidationIssue> } };
}

/** What `doc suggest --from` derives per hunk, so the matching flags would be ignored (#1182). */
const FROM_COMPUTED_SUGGEST_ARGS = new Set(["op", "anchor", "replacement", "baseVersionId"]);

export interface RunVerbSeams extends ParseVerbSeams {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stateDir: string;
  agentName: string;
  realpath(value: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  now(): Date;
  /**
   * Only `callTool` and `close` are used: the local daemon's scoped session
   * and the hosted door (#1001, hosted-client.ts) both provide them.
   */
  connect(agentName: string): Promise<CliVerbClient>;
  log(message: string): void;
  warn(message: string): void;
  /** Stdout with no added newline, for `doc read --raw` (#1000). Defaults to process.stdout. */
  write?(text: string): void;
  /** What to say when no workspace resolves; defaults to asking for `--ws` (#1182). */
  noWorkspaceMessage?: string;
}

function outputText(result: CallToolResult, json: boolean): string {
  if (json && result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
  if (json) {
    const firstText = result.content.find((item) => item.type === "text");
    if (firstText?.type === "text") {
      try { return JSON.stringify(JSON.parse(firstText.text) as unknown); } catch { /* Plain text is a JSON string. */ }
    }
    return JSON.stringify(outputText(result, false));
  }
  return result.content
    .filter((item) => item.type === "text")
    .map((item) => (item.type === "text" ? item.text : ""))
    .join("\n");
}

/** Array paths select the same properties on each item; missing properties are omitted. */
function projectFields(value: unknown, paths: readonly string[][]): unknown {
  if (Array.isArray(value)) return value.map((item) => projectFields(item, paths));
  const projected: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  if (value === null || typeof value !== "object") return projected;
  const source = value as Record<string, unknown>;
  const grouped = new Map<string, string[][]>();
  for (const [head, ...tail] of paths) {
    if (head === undefined || !Object.hasOwn(source, head)) continue;
    const tails = grouped.get(head) ?? [];
    tails.push(tail);
    grouped.set(head, tails);
  }
  for (const [key, tails] of grouped) {
    // Null-prototype output and own-property reads keep even __proto__ inert.
    projected[key] = tails.some((tail) => tail.length === 0)
      ? source[key]
      : projectFields(source[key], tails);
  }
  return projected;
}

function boundedOutput(value: string, maxChars: number | undefined, json = false): string {
  if (maxChars === undefined || value.length <= maxChars) return value;
  let end = 0;
  let count = 0;
  for (const character of value) {
    if (count === maxChars) break;
    end += character.length;
    count += 1;
  }
  if (end === value.length) return value;
  const preview = value.slice(0, end);
  const originalBytes = Buffer.byteLength(value, "utf8");
  return json
    ? JSON.stringify({ truncated: true, originalBytes, preview })
    : `${preview}\n… [truncated; ${originalBytes} bytes total]`;
}

function formatOutput(result: CallToolResult, options: GlobalCliOptions): string {
  let output = outputText(result, options.json);
  if (options.fields !== undefined) {
    output = JSON.stringify(projectFields(JSON.parse(output) as unknown, options.fields.map((field) => field.split("."))));
  }
  return boundedOutput(output, options.maxChars, options.json);
}

/**
 * A bounded suggestion decision deliberately omits the document body. Give a
 * person one useful line instead of printing its transport object; the full
 * result keeps its established rendering because existing callers may rely on
 * seeing the returned content. Machine output always passes through unchanged.
 */
function formatBoundedDecide(result: CallToolResult): string | null {
  const value = objectResult(result);
  if (value === null || Object.hasOwn(value, "content")) return null;
  const decision = value["decision"];
  const markerId = value["markerId"];
  const versionId = value["versionId"];
  if (
    (decision !== "accepted" && decision !== "rejected") ||
    typeof markerId !== "string" ||
    typeof versionId !== "string"
  ) {
    return null;
  }
  const label = decision === "accepted" ? "Accepted" : "Rejected";
  return `${label} ${markerId} at version ${versionId}.`;
}

/** Per-value caps for the human history lines; `--json` keeps the full item. */
const HISTORY_REASON_MAX = 300;
const HISTORY_WORDING_MAX = 120;

/** Cap `text` at `max` UTF-16 units without splitting a surrogate pair. */
function capHistoryText(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), cut: true };
}

/**
 * Characters JSON.stringify leaves raw that a terminal still acts on: DEL and
 * the C1 controls (U+009B starts an escape sequence), the line/paragraph
 * separators, and the bidi embeddings/overrides/isolates that reorder a line.
 */
const TERMINAL_UNSAFE = /[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * #741 (stale-signoff spec D12): the one line a person at a terminal gets when
 * a save or an Accept put someone's sign-off out of date — the result's
 * `outdated` list, by name. `null` when it lists nobody. A name comes from a
 * marker in the file, so terminal controls are dropped from it.
 */
function outdatedNotice(value: Record<string, unknown> | null, act: "This save" | "Accepting"): string | null {
  const outdated = value?.["outdated"];
  if (!Array.isArray(outdated) || outdated.length === 0) return null;
  const names = outdated
    .map((entry) => {
      const name = ((entry ?? {}) as Record<string, unknown>)["name"];
      // eslint-disable-next-line no-control-regex
      const clean = typeof name === "string" ? name.replace(/[\u0000-\u001f]/g, "").replace(TERMINAL_UNSAFE, "") : "";
      return clean === "" ? "Someone" : clean;
    })
    .join(", ");
  return `${act} put ${outdated.length} sign-off${outdated.length === 1 ? "" : "s"} out of date: ${names}.`;
}

/** One quoted, single-line value; a cut value ends in "…" inside the quotes. */
function quoteHistoryText(text: string, max: number): { quoted: string; cut: boolean } {
  const capped = capHistoryText(text, max);
  const quoted = JSON.stringify(capped.cut ? `${capped.text}…` : capped.text).replace(
    TERMINAL_UNSAFE,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return { quoted, cut: capped.cut };
}

/**
 * #1171: the indented lines under a REJECT decision row — the reason when one
 * was recorded, and the rejected wording when the host could recover it. An
 * accept row, an item without `suggestionDecision` (older hosts), or a
 * malformed one yields nothing, so those print exactly as before.
 */
function formatRejectDecisionLines(raw: unknown): string[] {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
  const decision = raw as Record<string, unknown>;
  if (decision["action"] !== "reject") return [];
  const lines: string[] = [];
  const reason = decision["reason"];
  if (typeof reason === "string" && reason.trim() !== "") {
    const { quoted, cut } = quoteHistoryText(reason, HISTORY_REASON_MAX);
    lines.push(`  Reason: ${quoted}${cut ? " [truncated]" : ""}`);
  }
  const suggestion = decision["suggestion"];
  if (suggestion !== null && typeof suggestion === "object" && !Array.isArray(suggestion)) {
    const s = suggestion as Record<string, unknown>;
    const quote = typeof s["quote"] === "string" ? quoteHistoryText(s["quote"], HISTORY_WORDING_MAX) : null;
    const replacement =
      typeof s["replacement"] === "string" ? quoteHistoryText(s["replacement"], HISTORY_WORDING_MAX) : null;
    let wording: string | null = null;
    if (s["op"] === "replace" && quote !== null && replacement !== null) {
      wording = `${quote.quoted} → ${replacement.quoted}`;
    } else if (s["op"] === "delete" && quote !== null) {
      wording = `delete ${quote.quoted}`;
    } else if (s["op"] === "insert" && replacement !== null) {
      wording = quote !== null && quote.quoted !== '""'
        ? `insert ${replacement.quoted} after ${quote.quoted}`
        : `insert ${replacement.quoted}`;
    }
    if (wording !== null) {
      const cut = quote?.cut === true || replacement?.cut === true || s["truncated"] === true;
      lines.push(`  Rejected wording: ${wording}${cut ? " [truncated]" : ""}`);
    }
  }
  return lines;
}

/**
 * What a `doc history` line leads with (#740 D1/D10): the version's number
 * as the host counted it, a text-version number. A version that changed the
 * text leads with "v18"; one that only wrote annotations (a comment, a
 * sign-off) leads with "on v18", the text it sits on. The opaque `versionId`
 * stays in `--json`; it leads only a line the host sent no number for (a
 * history too long to number), so every line still names its version.
 */
function historyLineLead(item: Record<string, unknown>): string {
  const ordinal = item["versionOrdinal"];
  if (typeof ordinal !== "number" || !Number.isInteger(ordinal) || ordinal < 1) {
    return String(item["versionId"] ?? "unknown version");
  }
  return versionNumberLabel(ordinal, item["textChange"] !== false);
}

function formatHistory(result: CallToolResult): string {
  const structured = result.structuredContent;
  const value = structured !== null && typeof structured === "object" && !Array.isArray(structured)
    ? structured as Record<string, unknown>
    : objectResult(result);
  const items = value?.["items"];
  const searchTruncated = value?.["searchTruncated"] === true;
  // Issue #596: set when the history window withheld older versions. An empty
  // page past the window is not "No saved versions" — the window line alone
  // says what happened.
  const windowed = typeof value?.["historyWindowStart"] === "string";
  const lines = !Array.isArray(items) || items.length === 0
    ? windowed ? [] : [searchTruncated ? "No versions found in this scan." : "No saved versions."]
    : items.map((raw) => {
        const item = (raw ?? {}) as Record<string, unknown>;
        const when = String(item["when"] ?? "unknown time");
        const principal = String(item["principal"] ?? "Unknown author");
        const changed = String(item["whatChanged"] ?? "Saved");
        const head = `${historyLineLead(item)} · ${when} · ${principal}\n  ${changed}`;
        const decision = formatRejectDecisionLines(item["suggestionDecision"]);
        return decision.length === 0 ? head : `${head}\n${decision.join("\n")}`;
      });
  if (typeof value?.["nextCursor"] === "string") {
    if (searchTruncated) {
      lines.push(`History scan stopped before reaching the end. Continue with --cursor ${value["nextCursor"]}`);
    } else if (value["hasMore"] === true) {
      lines.push(`More versions are available. Continue with --cursor ${value["nextCursor"]}`);
    }
  }
  // Issue #596: a list the history window cut short ends with no cursor, so
  // without this line it would read as the whole history.
  if (windowed) lines.push(HISTORY_WINDOW_END_LINE);
  return lines.join("\n");
}

async function ensureWorkspace(
  invocation: ParsedVerbInvocation,
  client: CliVerbClient,
  seams: RunVerbSeams
): Promise<string | null | { failed: CallToolResult }> {
  const descriptor = descriptorForTool(invocation.toolName);
  const needsWorkspace = projectCliArguments(descriptor).some((arg) => arg.name === "workspaceId");
  if (!needsWorkspace) return null;
  if (typeof invocation.args["workspaceId"] === "string") return invocation.args["workspaceId"] as string;
  const envWorkspace = seams.env["DRAFTMESH_WS"];
  if (envWorkspace !== undefined && envWorkspace.length > 0) return envWorkspace;
  const listed = await client.callTool("list_workspaces", {});
  // #1182: a refused listing (no token, a dead daemon) is that refusal, not
  // "this directory is not registered".
  if (listed.isError === true) return { failed: listed };
  const rows = parseWorkspaceRows(listed);
  if (rows === null) return null;
  return defaultWorkspaceResolution(rows, seams.cwd);
}

/**
 * Issue #707 D6: `--ws` may name a workspace shared with the person by its
 * DISPLAY NAME (a shared workspace has no folder to be addressed by, and its
 * cloud id is not something a person remembers). The value is tried as an id
 * first, exactly as before — no extra round trip for the common case. Only
 * when a call answers `not_found` is the listing consulted once; if a shared
 * row carries that name, the call is retried with its id, and every later
 * call in this invocation uses the id directly. A `not_found` means nothing
 * was done, so the retry cannot double a write.
 */
export function withWorkspaceNameFallback(client: CliVerbClient, given: string): CliVerbClient {
  let resolvedId: string | null = null;
  let looked = false;
  const isNotFound = (result: CallToolResult): boolean => {
    if (result.isError !== true) return false;
    const value = jsonTextValue(result);
    return (
      value !== null &&
      typeof value === "object" &&
      (value as Record<string, unknown>)["code"] === "not_found"
    );
  };
  const swap = (args: Record<string, unknown>, id: string): Record<string, unknown> =>
    args["workspaceId"] === given ? { ...args, workspaceId: id } : args;
  return {
    ...client,
    close: () => client.close(),
    async callTool(name, args) {
      if (resolvedId !== null) return client.callTool(name, swap(args, resolvedId));
      const first = await client.callTool(name, args);
      if (looked || args["workspaceId"] !== given || !isNotFound(first)) return first;
      looked = true;
      const rows = parseWorkspaceRows(await client.callTool("list_workspaces", {}));
      if (rows === null) return first;
      const id = resolveWorkspaceFlag(rows, given);
      if (id === given) return first;
      resolvedId = id;
      return client.callTool(name, swap(args, id));
    },
  };
}

function objectResult(result: CallToolResult): Record<string, unknown> | null {
  const value = jsonTextValue(result);
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function canonicalTarget(
  filePath: string,
  seams: Pick<RunVerbSeams, "cwd" | "realpath">
): Promise<string> {
  const absolute = path.resolve(seams.cwd, filePath);
  try {
    return await seams.realpath(absolute);
  } catch {
    const parent = await seams.realpath(path.dirname(absolute));
    return path.join(parent, path.basename(absolute));
  }
}

/**
 * True when `outputPath` resolves inside any registered workspace (or cannot
 * be proven not to): `doc read --out` refuses to overwrite a workspace file.
 */
export async function refusesWorkspaceOverwrite(
  client: Pick<CliToolClient, "callTool">,
  outputPath: string,
  seams: Pick<RunVerbSeams, "cwd" | "realpath">
): Promise<boolean> {
  const listed = parseWorkspaceRows(await client.callTool("list_workspaces", {}));
  if (listed === null) return true;
  let target: string;
  try {
    target = await canonicalTarget(outputPath, seams);
  } catch {
    return true;
  }
  for (const row of listed) {
    // Issue #707 D6: a reach row has no folder to write into.
    if (row.reach === "cloud") continue;
    let root: string;
    try {
      root = await seams.realpath(path.resolve(row.path));
    } catch {
      // If a registered root cannot be canonicalized, do not risk writing a
      // scratch export through an alias that resolves inside it.
      return true;
    }
    const relative = path.relative(root, target);
    if (
      relative === "" ||
      (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * `doc read --out` records the WHOLE document's versionId in the read ledger,
 * so the scratch file must hold the whole document: an unchanged
 * `doc save --from` would otherwise replace the document with one section or
 * one page (#826). Checked at parse time and again before any file write.
 */
function partialExportRefusal(args: Record<string, unknown>): string | null {
  if (args["section"] !== undefined) {
    return "--out requires a whole-document read. Remove --section so a later save cannot replace the document with one section.";
  }
  if (args["offset"] !== undefined || args["limit"] !== undefined) {
    return "--out requires a whole-document read. Remove --offset/--limit so a later save cannot replace the document with one page.";
  }
  return null;
}

/**
 * `doc read --raw` (#1000): stdout carries the document text exactly as the
 * daemon returned it, markers intact, with no envelope, escaping or trailing
 * newline, so `doc read a.md --raw > a.md.copy` is byte-identical. Everything
 * an agent needs besides the text goes to stderr, one `key: value` line each:
 * the `versionId` write base always, `nextOffset` when the read was one page,
 * and the original size when `--max-chars` cut the text. A binary document
 * has no text to print and is refused rather than dumped.
 */
async function runRawRead(
  invocation: ParsedVerbInvocation,
  client: CliVerbClient,
  seams: RunVerbSeams
): Promise<{ handled: boolean; exitCode: 0 | 1 | 2 }> {
  if (invocation.args["__raw"] !== true) return { handled: false, exitCode: 0 };
  delete invocation.args["__raw"];
  const validated = descriptorForTool("read_doc").inputSchema.safeParse(invocation.args);
  if (!validated.success) {
    seams.warn(validated.error.issues[0]?.message ?? "Invalid document read arguments.");
    return { handled: true, exitCode: 2 };
  }
  const result = await client.callTool("read_doc", validated.data);
  if (result.isError === true) {
    warnToolError(result, invocation, seams);
    return { handled: true, exitCode: 1 };
  }
  const value = objectResult(result);
  const content = value?.["content"];
  const versionId = value?.["versionId"];
  if (value?.["encoding"] !== "text" || typeof content !== "string") {
    seams.warn(
      value?.["encoding"] === "binary"
        ? "This document is binary and has no raw text. Use `--json` for its metadata and any extracted text."
        : "DraftMesh returned an unreadable document response."
    );
    return { handled: true, exitCode: 1 };
  }
  const maxChars = invocation.global.maxChars;
  let text = content;
  if (maxChars !== undefined && content.length > maxChars) {
    let end = 0;
    let count = 0;
    for (const character of content) {
      if (count === maxChars) break;
      end += character.length;
      count += 1;
    }
    text = content.slice(0, end);
  }
  if (typeof versionId === "string") seams.warn(`versionId: ${versionId}`);
  const nextOffset = value["nextOffset"];
  if (typeof nextOffset === "number") seams.warn(`nextOffset: ${nextOffset}`);
  if (text.length < content.length) {
    seams.warn(`truncated: ${Buffer.byteLength(content, "utf8")} bytes total`);
  }
  (seams.write ?? ((chunk: string) => { process.stdout.write(chunk); }))(text);
  return { handled: true, exitCode: 0 };
}

async function runFileBackedRead(
  invocation: ParsedVerbInvocation,
  client: CliVerbClient,
  seams: RunVerbSeams
): Promise<{ handled: boolean; exitCode: 0 | 1 | 2 }> {
  const outputPath = invocation.args["__out"];
  if (typeof outputPath !== "string") return { handled: false, exitCode: 0 };
  const force = invocation.args["__force"] === true;
  delete invocation.args["__out"];
  delete invocation.args["__force"];
  const refusal = partialExportRefusal(invocation.args);
  if (refusal !== null) {
    seams.warn(refusal);
    return { handled: true, exitCode: 2 };
  }
  const validated = descriptorForTool("read_doc").inputSchema.safeParse(invocation.args);
  if (!validated.success) {
    seams.warn(validated.error.issues[0]?.message ?? "Invalid document read arguments.");
    return { handled: true, exitCode: 2 };
  }
  if (await refusesWorkspaceOverwrite(client, outputPath, seams)) {
    seams.warn(
      "Refusing to write a scratch copy inside a registered workspace. Choose a path outside every DraftMesh workspace and retry."
    );
    return { handled: true, exitCode: 2 };
  }
  const result = await client.callTool("read_doc", validated.data);
  if (result.isError === true) {
    seams.warn(refusalText(result, invocation));
    return { handled: true, exitCode: 1 };
  }
  const value = objectResult(result);
  const content = value?.["content"];
  const versionId = value?.["versionId"];
  const workspaceId = invocation.args["workspaceId"];
  const docPath = invocation.args["path"];
  if (
    typeof content !== "string" ||
    typeof versionId !== "string" ||
    typeof workspaceId !== "string" ||
    typeof docPath !== "string"
  ) {
    seams.warn("DraftMesh returned an unreadable document response.");
    return { handled: true, exitCode: 1 };
  }
  // Belt and braces: a paged response (nextOffset/totalLength) is never a
  // whole document, whatever the arguments said.
  const nextOffset = value?.["nextOffset"];
  const totalLength = value?.["totalLength"];
  if ((typeof nextOffset === "number") || (typeof totalLength === "number" && totalLength !== content.length)) {
    seams.warn("DraftMesh returned one page, not the whole document; nothing was written. Read again without --offset/--limit.");
    return { handled: true, exitCode: 1 };
  }
  const absoluteOutput = path.resolve(seams.cwd, outputPath);
  const sourcePath = await canonicalTarget(absoluteOutput, seams);
  const ledger = createReadLedger(seams.stateDir, seams.agentName);
  const kept = force ? null : await unsavedEditRefusal(absoluteOutput, sourcePath, content, ledger, seams);
  if (kept !== null) {
    seams.warn(
      `${kept} so it was not overwritten. ` +
        "Read into a new file instead (`--out <new-scratch-file>`) and carry your change across, " +
        "or pass `--force` to replace it."
    );
    return { handled: true, exitCode: 1 };
  }
  await seams.writeFile(absoluteOutput, content);
  // The scratch file is already written and usable, so a state dir this
  // process may not write to (a harness sandbox confined to the workspace —
  // epic #383 T4.2) must not fail the read. Say what was lost instead, with
  // the one flag that recovers it, rather than letting the next `--from`
  // refuse for a reason the person cannot connect to this command.
  const recorded = await ledger.put({
    workspaceId,
    docPath,
    sourcePath,
    versionId,
    readAt: seams.now().toISOString(),
    sha256: scratchSha256(content),
  });
  if (!recorded.persisted) {
    seams.warn(unrecordedBaseWarning(seams.stateDir, versionId, recorded.stalePriorVersionId));
  }
  const bytes = Buffer.byteLength(content);
  const rawUiUrl = value?.["uiUrl"];
  if (invocation.global.json) {
    seams.log(JSON.stringify({
      versionId,
      bytes,
      out: absoluteOutput,
      ...(typeof rawUiUrl === "string" ? { uiUrl: rawUiUrl } : {}),
    }));
  } else {
    const uiUrl = typeof rawUiUrl === "string" ? ` · ${rawUiUrl}` : "";
    seams.log(`${versionId} · ${bytes} bytes · ${absoluteOutput}${uiUrl}`);
  }
  return { handled: true, exitCode: 0 };
}

/**
 * #1153: why `doc read --out` would destroy work, or null. An absent or empty
 * file, a non-regular one (a FIFO, `/dev/stdout`), or one already holding
 * exactly these bytes has nothing to lose; so has one whose bytes match what
 * DraftMesh last wrote into it, saved from it or proposed from it (any
 * document's ledger row for this file), and one whose only rows predate the
 * hash. Anything else is an edit nothing has carried, or a file DraftMesh
 * has no record of writing, and is kept.
 */
async function unsavedEditRefusal(
  absoluteOutput: string,
  sourcePath: string,
  incoming: string,
  ledger: ReturnType<typeof createReadLedger>,
  seams: Pick<RunVerbSeams, "readFile">
): Promise<string | null> {
  try {
    if (!(await fs.stat(absoluteOutput)).isFile()) return null;
  } catch {
    // Absent: nothing to lose.
    return null;
  }
  let existing: string;
  try {
    existing = await seams.readFile(absoluteOutput);
  } catch {
    // Unreadable: the write below fails on its own.
    return null;
  }
  if (existing.length === 0 || existing === incoming) return null;
  const rows = await ledger.forSource(sourcePath);
  if (rows.length > 0 && rows.every((entry) => entry.sha256 === undefined)) return null;
  const hash = scratchSha256(existing);
  if (rows.some((entry) => entry.sha256 === hash)) return null;
  return rows.length > 0
    ? `${absoluteOutput} has changes DraftMesh has not saved,`
    : `DraftMesh has no record of writing ${absoluteOutput}'s current contents,`;
}

/**
 * One line wherever a base version could not be persisted. See the ledger's
 * `put`. SAVING only — `doc suggest --from` takes its base from its own fresh
 * read and never consults the ledger, so naming it here would send the person
 * after a flag that verb ignores.
 */
function unrecordedBaseWarning(
  stateDir: string,
  versionId: string,
  stalePriorVersionId: string | undefined
): string {
  const head = `Could not record the base version in ${stateDir} — it is not writable from here.`;
  // The stale row is the dangerous half: `doc save --from` would find it and
  // send a base this person never read, so the save is refused as a conflict
  // rather than for the reason they could act on.
  return stalePriorVersionId === undefined
    ? `${head}\nSaving from the file will need \`--base ${versionId}\`.`
    : `${head}\nAn older base (${stalePriorVersionId}) is still on file and would be used instead, ` +
      `so the save would be refused as a conflict.\nPass \`--base ${versionId}\`.`;
}

async function runFileBackedSave(
  invocation: ParsedVerbInvocation,
  client: CliVerbClient,
  seams: RunVerbSeams
): Promise<{ handled: boolean; exitCode: 0 | 1 | 2 }> {
  const inputPath = invocation.args["__from"];
  if (typeof inputPath !== "string") return { handled: false, exitCode: 0 };
  delete invocation.args["__from"];
  const workspaceId = invocation.args["workspaceId"];
  const docPath = invocation.args["path"];
  if (typeof workspaceId !== "string" || typeof docPath !== "string") {
    seams.warn(seams.noWorkspaceMessage ?? HOSTED_NO_WORKSPACE_MESSAGE);
    return { handled: true, exitCode: 1 };
  }
  const sourcePath = await canonicalTarget(inputPath, seams);
  // Issue #575: no recorded base means CREATE for every supported format.
  // The store answers base_required for an existing path, so this cannot
  // overwrite one. A recorded (including stale) base is always submitted;
  // never retry its refusal as a create.
  const image = isWritableAssetPath(docPath);
  const binary = image || formatDescriptorForPath(docPath)?.encoding === "binary";
  let ledgerMissed = false;
  if (invocation.args["baseVersionId"] === undefined) {
    const entry = await createReadLedger(seams.stateDir, seams.agentName).get(
      workspaceId,
      docPath,
      sourcePath
    );
    if (entry !== undefined) {
      invocation.args["baseVersionId"] = entry.versionId;
    } else {
      ledgerMissed = true;
    }
  }
  const sourceFile = path.resolve(seams.cwd, inputPath);
  if (binary) {
    const bytes = await (seams.readFileBytes ?? ((file: string) => fs.readFile(file)))(sourceFile);
    invocation.args["contentBase64"] = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  } else {
    invocation.args["content"] = await seams.readFile(sourceFile);
  }
  const validated = descriptorForTool("save_doc").inputSchema.safeParse(invocation.args);
  if (!validated.success) {
    seams.warn(validated.error.issues[0]?.message ?? "Invalid document save arguments.");
    return { handled: true, exitCode: 2 };
  }
  const result = await client.callTool("save_doc", validated.data);
  if (result.isError === true) {
    // #1155: diagnostic only — runs after the refusal, so it can never change
    // the base that was (not) sent.
    let mismatch: AgentLedgerMismatch | undefined;
    const refused = jsonTextValue(result);
    if (ledgerMissed && isErrorEnvelope(refused) && refused.code === "base_required") {
      const other = await findOtherAgentRead(seams.stateDir, seams.agentName, workspaceId, docPath, sourcePath);
      if (other !== null) {
        mismatch = { docPath, sourceFile: inputPath, agentName: seams.agentName, other };
      }
    }
    warnToolError(result, invocation, seams, { fileBacked: true, ...(mismatch !== undefined ? { mismatch } : {}) });
    return { handled: true, exitCode: 1 };
  }
  const value = objectResult(result);
  const versionId = value?.["versionId"];
  if (typeof versionId === "string") {
    const sent = invocation.args["content"];
    const recorded = await createReadLedger(seams.stateDir, seams.agentName).put({
      workspaceId,
      docPath,
      sourcePath,
      versionId,
      readAt: seams.now().toISOString(),
      ...(typeof sent === "string" ? { sha256: scratchSha256(sent) } : {}),
    });
    if (!recorded.persisted) {
      seams.warn(unrecordedBaseWarning(seams.stateDir, versionId, recorded.stalePriorVersionId));
    }
  }
  seams.log(formatOutput(result, invocation.global));
  // Issue #453: the save landed, but it deleted the text some open markers
  // quote. The JSON result names them (`orphanedMarkers`); a human at a
  // terminal also gets one line on stderr so it is not lost in the output.
  const orphaned = value?.["orphanedMarkers"];
  if (!invocation.global.json && Array.isArray(orphaned) && orphaned.length > 0) {
    const names = orphaned
      .map((entry) => {
        const record = (entry ?? {}) as Record<string, unknown>;
        return `${String(record["type"])} ${String(record["markerId"])} ("${String(record["quote"])}")`;
      })
      .join(", ");
    seams.warn(
      `This save removed the quoted text of ${orphaned.length} open marker${orphaned.length === 1 ? "" : "s"}: ${names}. ` +
        "They now show as orphaned; restore the text or resolve them."
    );
  }
  const outdated = invocation.global.json ? null : outdatedNotice(value, "This save");
  if (outdated !== null) seams.warn(outdated);
  return { handled: true, exitCode: 0 };
}

async function runFileBackedSuggest(
  invocation: ParsedVerbInvocation,
  client: CliVerbClient,
  seams: RunVerbSeams
): Promise<{ handled: boolean; exitCode: 0 | 1 | 2 }> {
  const inputPath = invocation.args["__from"];
  if (typeof inputPath !== "string") return { handled: false, exitCode: 0 };
  const dryRun = invocation.args["__dryRun"] === true;
  delete invocation.args["__from"];
  delete invocation.args["__dryRun"];
  // #1182: the agent's reason rides every hunk's card; the mentions ride the
  // first hunk only, so one proposal notifies each person once, not per hunk.
  const note = invocation.args["note"];
  const mentions = invocation.args["mentions"];
  const workspaceId = invocation.args["workspaceId"];
  const docPath = invocation.args["path"];
  if (typeof workspaceId !== "string" || typeof docPath !== "string") {
    seams.warn(seams.noWorkspaceMessage ?? HOSTED_NO_WORKSPACE_MESSAGE);
    return { handled: true, exitCode: 1 };
  }
  const current = await client.callTool("read_doc", { workspaceId, path: docPath });
  if (current.isError === true) {
    seams.warn(refusalText(current, invocation));
    return { handled: true, exitCode: 1 };
  }
  const value = objectResult(current);
  const original = value?.["content"];
  const versionId = value?.["versionId"];
  if (typeof original !== "string" || typeof versionId !== "string") {
    seams.warn("DraftMesh returned an unreadable document response.");
    return { handled: true, exitCode: 1 };
  }
  const edited = await seams.readFile(path.resolve(seams.cwd, inputPath));
  let hunks;
  try {
    hunks = buildSuggestionHunks(original, edited);
  } catch (error: unknown) {
    seams.warn(error instanceof Error ? error.message : String(error));
    return { handled: true, exitCode: 2 };
  }
  if (dryRun) {
    seams.log(formatDryRunHunks(hunks));
    return { handled: true, exitCode: 0 };
  }
  const lines: string[] = [];
  for (const [index, hunk] of hunks.entries()) {
    // One read serves every hunk (#587), and every hunk is sent against THAT
    // read's versionId — never the one an earlier hunk's write returned. An
    // earlier hunk's envelope can land inside a later hunk's quote (a quote
    // widened across a blank line to be unique), and a write on a chained,
    // current base would then orphan the suggestion. On the original base the
    // door's stale-base rebase (D2) re-checks the quote is unique outside
    // markers both at the read and now, and refuses with no write when an
    // earlier hunk split it. The offset is the hunk's sole occurrence in that
    // read, which is the base it is sent against.
    const anchorOffset = exactQuoteOccurrences(original, hunk.quote)[0] ?? hunk.spliceByteOffset;
    const result = await client.callTool("suggest_edit", {
      workspaceId,
      path: docPath,
      baseVersionId: versionId,
      op: "replace",
      anchor: { quote: hunk.quote, spliceByteOffset: anchorOffset },
      replacement: hunk.replacement,
      ...(note === undefined ? {} : { note }),
      ...(mentions === undefined || index > 0 ? {} : { mentions }),
    });
    if (result.isError === true) {
      // A later hunk's 412 on the read's base is the door refusing to rebase
      // it: its quote is no longer unique (or present) outside markers now.
      const lostAnchor = index > 0 && objectResult(result)?.["code"] === "precondition_failed";
      seams.warn(
        `${index === 0
          ? "No suggestion was created."
          : `${index} suggestion${index === 1 ? "" : "s"} created before a later hunk ${
            lostAnchor ? "lost its unique anchor. Reread the document and retry." : "failed."
          }`}\n${refusalText(result, invocation)}`
      );
      return { handled: true, exitCode: 1 };
    }
    const written = objectResult(result);
    if (typeof written?.["versionId"] !== "string") {
      const created = index + 1;
      seams.warn(
        `${created} suggestion${created === 1 ? "" : "s"} created before DraftMesh returned an unreadable response.`
      );
      return { handled: true, exitCode: 1 };
    }
    const marker = written?.["marker"];
    const markerId =
      marker !== null && typeof marker === "object" && typeof (marker as Record<string, unknown>)["id"] === "string"
        ? String((marker as Record<string, unknown>)["id"])
        : `hunk ${index + 1}`;
    // Belt: a suggestion the server wrote ORPHANED no longer anchors to the
    // text it was computed against. It exists (nothing here removes it), so
    // name it, count it, and fail — never report it as a clean success.
    if (marker !== null && typeof marker === "object" && (marker as Record<string, unknown>)["orphaned"] === true) {
      seams.warn(
        `${index} suggestion${index === 1 ? "" : "s"} created before a later hunk lost its unique anchor; ` +
          `that hunk's suggestion ${markerId} was written orphaned. Reject it, reread the document and retry.`
      );
      return { handled: true, exitCode: 1 };
    }
    const uiUrl = typeof written?.["uiUrl"] === "string" ? ` · ${written["uiUrl"]}` : "";
    lines.push(`${markerId}${uiUrl}`);
    // #1182: the mentions rode this hunk; a name that reached nobody is said, not dropped.
    const unresolved = written?.["unresolvedMentions"];
    if (Array.isArray(unresolved) && unresolved.length > 0) {
      const names = unresolved
        .map((entry) => (entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>)["name"] : undefined))
        .filter((name): name is string => typeof name === "string");
      const note = typeof written?.["unresolvedMentionsNote"] === "string" ? ` ${cliVocabulary(written["unresolvedMentionsNote"], [...invocationCallerValues(invocation), ...names])}` : "";
      seams.warn(`Not notified: ${names.join(", ")}.${note}`);
    }
  }
  // #1153: what was proposed is carried, so a re-read into the same scratch
  // file (the skill's next step) may replace it.
  await createReadLedger(seams.stateDir, seams.agentName).markCarried(
    await canonicalTarget(path.resolve(seams.cwd, inputPath), seams),
    scratchSha256(edited)
  );
  seams.log(lines.length === 0 ? "No changes." : lines.join("\n"));
  return { handled: true, exitCode: 0 };
}

/** The slice of a zod issue the CLI words; the daemon has no zod import of its own. */
interface ValidationIssue {
  code?: string;
  message: string;
  path: PropertyKey[];
}

/** Zod 4 has no "Required" message: a missing key is an `invalid_type` over `undefined`. */
function isMissing(issue: ValidationIssue, input: unknown): boolean {
  if (issue.code !== "invalid_type") return false;
  let value = input;
  for (const key of issue.path) {
    if (value === null || typeof value !== "object") return false;
    value = (value as Record<PropertyKey, unknown>)[key];
  }
  return value === undefined;
}

/**
 * #1182: a bare "missing value" names nothing. Say which argument, spelled the
 * way the person types it: `<query>` for a positional, `--note` for a flag.
 */
function validationMessage(toolName: ToolName, issue: ValidationIssue | undefined, input: unknown): string {
  if (issue === undefined) return "Invalid command arguments.";
  const field = issue.path[0];
  if (typeof field !== "string") return issue.message;
  const verb: VerbSpec = CLI_VERBS[toolName];
  const positionals = verb.positional ?? [];
  const spec = projectCliArguments(descriptorForTool(toolName)).find((arg) => arg.name === field);
  const name = positionals.includes(field) ? `<${field}>` : (spec?.flag ?? field);
  const missing = isMissing(issue, input);
  if (missing && issue.path.length === 1) return `Missing ${name}.`;
  const inner = issue.path.slice(1).map(String).join(".");
  return `${name}: ${inner === "" ? "" : `${inner}: `}${missing ? "required" : issue.message}`;
}

/**
 * What a help request among the document verbs prints, or null when `argv`
 * is not one. A help request needs no site and no credential (#1407), so the
 * dispatcher answers it before choosing a site.
 */
export function resolveVerbHelp(
  argv: readonly string[]
): { exitCode: 0; help: string } | { exitCode: 2; message: string } | null {
  // These discoverable command groups are useful on their own: show the same
  // registry-derived list as `<group> --help` instead of calling them unknown
  // (#673). Keep this exact-one-argument check narrow so misspelled or missing
  // verbs for every other invocation still take the normal parse error path.
  if (argv.length === 1 && ["ws", "doc", "marker"].includes(argv[0]!)) {
    const groupHelp = formatVerbHelp(argv);
    if (groupHelp !== null) return { exitCode: 0, help: groupHelp };
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    const help = formatVerbHelp(argv);
    return help === null ? { exitCode: 2, message: "Unknown DraftMesh CLI command." } : { exitCode: 0, help };
  }
  return null;
}

export async function runCliVerb(
  argv: readonly string[],
  seams: RunVerbSeams
): Promise<{ exitCode: 0 | 1 | 2 }> {
  const help = resolveVerbHelp(argv);
  if (help !== null) {
    if (help.exitCode === 0) seams.log(help.help);
    else seams.warn(help.message);
    return { exitCode: help.exitCode };
  }
  const parsed = await parseVerbInvocation(argv, seams);
  if (!parsed.ok) {
    seams.warn(parsed.message);
    return { exitCode: 2 };
  }
  const invocation = parsed.value;
  const connected = await seams.connect(invocation.global.agentName ?? seams.agentName);
  const givenWs = invocation.args["workspaceId"];
  const client =
    typeof givenWs === "string" && givenWs !== ""
      ? withWorkspaceNameFallback(connected, givenWs)
      : connected;
  try {
    const ensured = await ensureWorkspace(invocation, client, seams);
    if (ensured !== null && typeof ensured === "object") {
      warnToolError(ensured.failed, invocation, seams);
      return { exitCode: 1 };
    }
    const workspaceId = ensured;
    const needsWorkspace = projectCliArguments(descriptorForTool(invocation.toolName)).some(
      (arg) => arg.name === "workspaceId"
    );
    if (needsWorkspace && workspaceId === null) {
      seams.warn(seams.noWorkspaceMessage ?? HOSTED_NO_WORKSPACE_MESSAGE);
      return { exitCode: 1 };
    }
    if (workspaceId !== null) invocation.args["workspaceId"] = workspaceId;

    if (invocation.toolName === "read_doc") {
      const raw = await runRawRead(invocation, client, seams);
      if (raw.handled) return { exitCode: raw.exitCode };
      const handled = await runFileBackedRead(invocation, client, seams);
      if (handled.handled) return { exitCode: handled.exitCode };
    }
    if (invocation.toolName === "save_doc") {
      const handled = await runFileBackedSave(invocation, client, seams);
      if (handled.handled) return { exitCode: handled.exitCode };
    }
    if (invocation.toolName === "suggest_edit") {
      const handled = await runFileBackedSuggest(invocation, client, seams);
      if (handled.handled) return { exitCode: handled.exitCode };
    }

    const validated = descriptorForTool(invocation.toolName).inputSchema.safeParse(invocation.args);
    if (!validated.success) {
      seams.warn(validationMessage(invocation.toolName, validated.error.issues[0], invocation.args));
      return { exitCode: 2 };
    }
    const result = await client.callTool(invocation.toolName, validated.data);
    if (result.isError === true) {
      warnToolError(result, invocation, seams);
      return { exitCode: 1 };
    }
    const boundedDecide =
      invocation.toolName === "decide_suggestion" && !invocation.global.json
        ? formatBoundedDecide(result)
        : null;
    seams.log(
      boundedDecide !== null
        ? boundedOutput(boundedDecide, invocation.global.maxChars)
        : invocation.toolName === "read_history" && !invocation.global.json
          ? boundedOutput(formatHistory(result), invocation.global.maxChars)
          : formatOutput(result, invocation.global)
    );
    // #741 D12: whose sign-off this write put out of date, on stderr like
    // the file-backed save's orphan line, so it is not lost in the output.
    if (!invocation.global.json && (invocation.toolName === "save_doc" || invocation.toolName === "decide_suggestion")) {
      const notice = outdatedNotice(objectResult(result), invocation.toolName === "save_doc" ? "This save" : "Accepting");
      if (notice !== null) seams.warn(notice);
    }
    return { exitCode: 0 };
  } finally {
    await client.close();
  }
}
