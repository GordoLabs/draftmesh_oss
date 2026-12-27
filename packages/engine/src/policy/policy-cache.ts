// Phase 4 (p4-interfaces §4.4): load `draftmesh.policy.yml` per workspace, keyed by the workspace
// head, and compile it into an evaluator.
//
// Fail closed everywhere: a file that does not parse, or cannot be read, yields the invalid-policy
// evaluator, under which agents may only read (every other doc action is `human_required`, source
// "invalid_policy", marker-gated or not). Members keep their role defaults AND the marker step: a
// broken file must not let a member answer or approve an `addressee` thread they are no party to. `load`
// never rejects. The cache is keyed by the workspace id alone — nothing else a caller supplies.

import { readFileAt } from "../version/read-file.js";
import type { VersionBackend } from "../version/backend.js";
import { createPolicyEvaluator } from "./evaluate.js";
import { checkPrincipal, FALLBACK_ROLE } from "./principal.js";
import { POLICY_FILE_PATH, parsePolicyYaml } from "./policy-file.js";
import type { PolicyFileState } from "./policy-file.js";
import { PolicyParseError } from "./rules.js";
import { DOC_ACTIONS, isFloorAction } from "./types.js";
import type {
  Action,
  PolicyDocument,
  PolicyEvaluator,
  PolicyMarkerFacts,
  PolicyPrincipal,
  PolicyVerdict,
} from "./types.js";

export interface PolicyFileReader {
  /** The workspace head a read would see now; null for an empty workspace. */
  head(): Promise<string | null>;
  /** The policy file's UTF-8 text at `head`, or null when absent. Throws when unreadable/not UTF-8. */
  readAt(head: string): Promise<string | null>;
}

/** Over a VersionBackend: head() and readFileAt(backend, head, POLICY_FILE_PATH), decoded fatal UTF-8. */
export function createBackendPolicyReader(backend: VersionBackend): PolicyFileReader {
  return {
    head: () => backend.head(),
    readAt: async (head) => {
      const content = await readFileAt(backend, head, POLICY_FILE_PATH);
      if (content === null) return null;
      if (typeof content === "string") return content;
      return new TextDecoder("utf-8", { fatal: true }).decode(content);
    },
  };
}

export interface LoadedPolicy {
  state: PolicyFileState;
  evaluator: PolicyEvaluator;
  head: string | null;
  text: string | null;
  doc?: PolicyDocument; // state "file"
  error?: string; // state "invalid"
}

/** The error a load reports when the reader (head or file) throws. */
const UNREADABLE = "the policy file could not be read";
/** The error for a parse failure that is not a PolicyParseError (never expected). */
const UNPARSEABLE = "the policy file is invalid";

const DOC_ACTION_SET: ReadonlySet<string> = new Set<string>(DOC_ACTIONS);

/**
 * Members: role defaults (and the marker step). A member's token: as an
 * agent, since the rules it should be held to cannot be read. Agents: floor deny; `read` → role default; every
 * other DocAction → human_required, source "invalid_policy". Every agent verdict carries
 * `policyError`. pathScoped → false for a member (role defaults), true otherwise. Frozen, never throws.
 */
export function createInvalidPolicyEvaluator(error: string): PolicyEvaluator {
  const policyError = String(error).slice(0, 300);
  const base = createPolicyEvaluator();

  const explain = (
    principal: PolicyPrincipal,
    action: Action,
    path: string | null,
    marker?: PolicyMarkerFacts,
  ): PolicyVerdict => {
    try {
      const verdict = base.explain(principal, action, path, marker);
      const checked = checkPrincipal(principal);
      if (checked === null) return { decision: "deny", source: "role", role: FALLBACK_ROLE };
      if (checked.kind === "member" && !checked.viaToken) return verdict;
      // Agents. Garbage (unknown action, bad path) and the floor stay denied; `read` keeps its
      // role default. Everything else, marker-gated or not, waits for a human (§4.4).
      if (
        verdict.decision === "deny" &&
        (verdict.source === "floor" || isFloorAction(action) || !DOC_ACTION_SET.has(action))
      ) {
        return { ...verdict, policyError };
      }
      if (path !== null && typeof path !== "string") {
        return { decision: "deny", source: "role", role: checked.role, policyError };
      }
      if (action === "read" || isFloorAction(action)) return { ...verdict, policyError };
      return { decision: "human_required", source: "invalid_policy", role: checked.role, policyError };
    } catch {
      return { decision: "deny", source: "role", role: FALLBACK_ROLE, policyError };
    }
  };

  const evaluator: PolicyEvaluator = {
    evaluate: (principal, action, path, marker) => explain(principal, action, path, marker).decision,
    explain,
    // Members keep their role defaults (§4.4), so a broken file never makes a member path-scoped:
    // the owner may still rename, export and import to recover. Agents, and anything malformed,
    // filter conservatively.
    pathScoped: (principal) => {
      try {
        const checked = checkPrincipal(principal);
        return checked?.kind === "member" && !checked.viaToken ? base.pathScoped(principal) : true;
      } catch {
        return true;
      }
    },
  };
  return Object.freeze(evaluator);
}

export interface WorkspacePolicyCache {
  /** One head() per call. Re-reads the file only when the head moved; recompiles only when the text changed.
   *  Absent → state "none" + createPolicyEvaluator(). Parse error → "invalid" + createInvalidPolicyEvaluator.
   *  reader throws → "invalid" with error "the policy file could not be read". Never rejects. */
  load(workspaceId: string, reader: PolicyFileReader): Promise<LoadedPolicy>;
  forget(workspaceId: string): void;
}

interface CacheEntry {
  head: string | null;
  text: string | null;
  loaded: LoadedPolicy;
}

const DEFAULT_MAX_ENTRIES = 256;

export function createWorkspacePolicyCache(opts?: { maxEntries?: number }): WorkspacePolicyCache {
  const requested = opts?.maxEntries;
  const maxEntries =
    typeof requested === "number" && Number.isInteger(requested) && requested >= 1
      ? requested
      : DEFAULT_MAX_ENTRIES;
  /** Insertion order is recency order: the first key is the least recently used. */
  const entries = new Map<string, CacheEntry>();
  /** Single flight per workspace. `forget` drops the flight, so a load it outlived stores nothing. */
  const inflight = new Map<string, { promise: Promise<LoadedPolicy> }>();

  const store = (workspaceId: string, entry: CacheEntry): void => {
    entries.delete(workspaceId);
    entries.set(workspaceId, entry);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next();
      if (oldest.done === true) break;
      entries.delete(oldest.value);
    }
  };

  const loadOnce = async (
    workspaceId: string,
    reader: PolicyFileReader,
    current: () => boolean,
  ): Promise<LoadedPolicy> => {

    let head: string | null;
    try {
      head = await reader.head();
    } catch {
      return invalidLoaded(null, null, UNREADABLE);
    }
    const entry = entries.get(workspaceId);
    if (entry !== undefined && entry.head === head) {
      if (current()) store(workspaceId, entry);
      return entry.loaded;
    }

    let text: string | null;
    try {
      text = head === null ? null : await reader.readAt(head);
      if (text !== null && typeof text !== "string") throw new TypeError("not text");
    } catch {
      // Not cached: a transient read failure must not stick until the head moves.
      return invalidLoaded(head, null, UNREADABLE);
    }

    if (entry !== undefined && entry.text === text) {
      const loaded: LoadedPolicy = { ...entry.loaded, head };
      if (current()) store(workspaceId, { head, text, loaded });
      return loaded;
    }

    const loaded = compile(head, text);
    if (current()) store(workspaceId, { head, text, loaded });
    return loaded;
  };

  return {
    load(workspaceId, reader) {
      const pending = inflight.get(workspaceId);
      if (pending !== undefined) return pending.promise;
      const flight = {} as { promise: Promise<LoadedPolicy> };
      const current = (): boolean => inflight.get(workspaceId) === flight;
      flight.promise = Promise.resolve()
        .then(() => loadOnce(workspaceId, reader, current))
        .catch(() => invalidLoaded(null, null, UNREADABLE))
        .finally(() => {
          if (current()) inflight.delete(workspaceId);
        });
      inflight.set(workspaceId, flight);
      return flight.promise;
    },
    forget(workspaceId) {
      entries.delete(workspaceId);
      inflight.delete(workspaceId);
    },
  };
}

function compile(head: string | null, text: string | null): LoadedPolicy {
  if (text === null) return { state: "none", evaluator: createPolicyEvaluator(), head, text };
  let doc: PolicyDocument;
  try {
    doc = parsePolicyYaml(text);
  } catch (err) {
    const message = err instanceof PolicyParseError ? err.message : UNPARSEABLE;
    return invalidLoaded(head, text, message);
  }
  try {
    return { state: "file", evaluator: createPolicyEvaluator(doc), head, text, doc };
  } catch {
    return invalidLoaded(head, text, UNPARSEABLE);
  }
}

function invalidLoaded(head: string | null, text: string | null, error: string): LoadedPolicy {
  return { state: "invalid", evaluator: createInvalidPolicyEvaluator(error), head, text, error };
}
