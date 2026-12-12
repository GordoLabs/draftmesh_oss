// Phase 4 (p4-interfaces §4.3): the workspace policy file, `draftmesh.policy.yml`.
//
// The format (the docs reuse this comment):
//
//   # draftmesh.policy.yml — workspace root. Owners edit it in Settings; it is versioned.
//   version: 1
//   rules:                       # first matching rule wins; an action it does not list falls to the agent's role
//     - paths: ["contracts/**"]  # a folder rule
//       actions: { approve: human, decide: human }
//     - agents: ["release-bot"]  # by agent id or name (glob)
//       role: collaborator
//     - actions: { approve: human }   # no agents/paths: a workspace rule
//
// The effects are `allow`, `deny` and `human`. Floor actions (`manage_*`) are rejected. Rules bind
// agents only; members always get their role.
//
// Parsing is hardened, because the file is workspace content any editor can write: the YAML 1.2
// core schema only, no anchors or aliases (no "billion laughs" expansion), no merge keys, no tag
// outside the core scalar/collection set (a tag never constructs an object), duplicate keys
// rejected, a 64 KiB cap measured in UTF-8 bytes before parsing. Every failure is a
// `PolicyParseError` whose message is at most 300 characters and never quotes the source beyond the
// yaml library's own message and a line/column.

import { LineCounter, isAlias, isMap, isPair, isScalar, parseDocument, visit } from "yaml";
import type { DocAccessContext, DocResult } from "../docs/doc-store.js";
import { globMatch } from "./glob.js";
import { PolicyParseError, parsePolicyDocument } from "./rules.js";
import { DOC_ACTIONS } from "./types.js";
import type { DocAction, PolicyDocument } from "./types.js";

/** The ONE definition of the policy file name. Everything except contracts imports it from here. */
export const POLICY_FILE_PATH = "draftmesh.policy.yml";
export const POLICY_FILE_MAX_BYTES = 65_536;

const MAX_ERROR_CHARS = 300;

/** The only explicit tags a policy file may carry: the YAML 1.2 core schema's own. */
const CORE_TAGS: ReadonlySet<string> = new Set([
  "tag:yaml.org,2002:str",
  "tag:yaml.org,2002:int",
  "tag:yaml.org,2002:float",
  "tag:yaml.org,2002:bool",
  "tag:yaml.org,2002:null",
  "tag:yaml.org,2002:map",
  "tag:yaml.org,2002:seq",
]);

function truncate(message: string): string {
  return message.length <= MAX_ERROR_CHARS ? message : message.slice(0, MAX_ERROR_CHARS);
}

function yamlError(message: string): PolicyParseError {
  return new PolicyParseError(truncate(`yaml: ${message}`));
}

/** NFC-normalized, case-insensitive equality with POLICY_FILE_PATH (root only; "a/draftmesh.policy.yml" is false). */
export function isPolicyFilePath(path: string): boolean {
  if (typeof path !== "string") return false;
  const p = path.startsWith("/") ? path.slice(1) : path;
  return p.normalize("NFC").toLowerCase() === POLICY_FILE_PATH;
}

/**
 * YAML → validated PolicyDocument. Blank or comment-only text → `{ version: 1, rules: [] }`. Then
 * `parsePolicyDocument`, whose error is rethrown unchanged. Throws PolicyParseError for: YAML
 * syntax, anchors/aliases, merge keys, non-core tags, duplicate keys, > POLICY_FILE_MAX_BYTES
 * (UTF-8), a non-mapping top level and any shape error.
 */
export function parsePolicyYaml(text: string): PolicyDocument {
  if (typeof text !== "string") throw new PolicyParseError("policy file must be text");
  if (new TextEncoder().encode(text).byteLength > POLICY_FILE_MAX_BYTES) {
    throw new PolicyParseError("policy file is larger than 64 KiB");
  }

  const lineCounter = new LineCounter();
  const doc = parseYaml(text, lineCounter);

  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem !== undefined) {
    const offset = problem.pos[0];
    const at = typeof offset === "number" ? lineCounter.linePos(offset) : undefined;
    const where = at === undefined ? "" : ` at line ${at.line}, column ${at.col}`;
    throw yamlError(`${problem.message}${where}`);
  }

  if (doc.contents === null) return parsePolicyDocument({ version: 1, rules: [] });

  // Structural hardening before any conversion: no anchors, aliases or non-core tags anywhere.
  let refusal = null as string | null;
  visit(doc, (_key, node) => {
    // Checked on the syntax tree, so a merge the library might honour can never hide the key.
    if (isPair(node) && isScalar(node.key) && node.key.value === "<<") {
      refusal = "merge keys (<<) are not allowed";
      return visit.BREAK;
    }
    if (isAlias(node)) {
      refusal = "anchors and aliases are not allowed";
      return visit.BREAK;
    }
    const n = node as { anchor?: unknown; tag?: unknown };
    if (typeof n.anchor === "string" && n.anchor.length > 0) {
      refusal = "anchors and aliases are not allowed";
      return visit.BREAK;
    }
    if (typeof n.tag === "string" && !CORE_TAGS.has(n.tag)) {
      refusal = `tag ${n.tag} is not allowed`;
      return visit.BREAK;
    }
    return undefined;
  });
  if (refusal !== null) throw yamlError(refusal);

  if (!isMap(doc.contents)) throw new PolicyParseError("policy file must be a YAML mapping");

  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw yamlError("anchors and aliases are not allowed");
  }
  return parsePolicyDocument(raw);
}

/** The hardened parse. The library reports problems in `errors` / `warnings`; a throw is wrapped too. */
function parseYaml(text: string, lineCounter: LineCounter) {
  try {
    return parseDocument(text, {
      schema: "core",
      uniqueKeys: true,
      merge: false,
      prettyErrors: false,
      lineCounter,
    });
  } catch {
    throw yamlError("the policy file could not be parsed");
  }
}

/** For the Settings badge and whoami: the rules that make an action human for agents at `path`. */
export interface PathHumanRequirement {
  ruleIndex: number;
  actions: DocAction[];
  agents?: readonly string[];
}

/**
 * Every rule whose `paths` matches `path` (or that has none) and lists at least one action with the
 * effect `human`. A display hint only: it does not resolve first-match precedence per agent.
 */
export function humanRequirementsForPath(doc: PolicyDocument, path: string): PathHumanRequirement[] {
  const out: PathHumanRequirement[] = [];
  for (const [ruleIndex, rule] of doc.rules.entries()) {
    if (rule.paths !== undefined && !rule.paths.some((glob) => globMatch(glob, path))) continue;
    const actions = DOC_ACTIONS.filter((action) => rule.actions?.[action] === "human");
    if (actions.length === 0) continue;
    const entry: PathHumanRequirement = { ruleIndex, actions };
    if (rule.agents !== undefined) entry.agents = rule.agents;
    out.push(entry);
  }
  return out;
}

export type PolicyFileState = "none" | "file" | "invalid";

export interface PolicyFileView {
  path: string; // POLICY_FILE_PATH
  state: PolicyFileState;
  content: string | null; // null when absent
  /** lower-hex sha256 of the UTF-8 bytes (the backend's expectedDocuments form); null when absent. */
  contentHash: string | null;
  /** The workspace head the view was read at (null: empty workspace). */
  versionId: string | null;
  error?: string; // state "invalid"
  policy?: PolicyDocument; // state "file"
  /** Present when the read asked about a path. */
  forPath?: { path: string; requirements: PathHumanRequirement[] };
}

export interface PolicyFileWrite {
  /** Whole new file. "" or whitespace-only deletes the file. */
  content: string;
  /** The contentHash the writer read (null = it read "absent"). Mismatch → precondition_failed. */
  baseContentHash: string | null;
}

/** Implemented by OssDocAccess (`p4-access`), served by routes/policy-file.ts (`p4-daemon-routes`). */
export interface PolicyFileSeam {
  read(
    ctx: DocAccessContext,
    workspaceId: string,
    opts?: { path?: string },
  ): Promise<DocResult<PolicyFileView>>;
  write(
    ctx: DocAccessContext,
    workspaceId: string,
    input: PolicyFileWrite,
  ): Promise<DocResult<PolicyFileView>>;
}
