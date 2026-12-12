// Workspace-map state machine behind the workspace landing page (issue #246,
// slices 5 + 7b).
//
// open(ws, scope): GET /v1/workspaces/{ws}/map?format=json&path=<scope> →
// loading → loaded | failed | unavailable. One scope at a time: the landing
// page shows the root (depth 1 — the root's own documents plus each subfolder
// as one line) and drills into a folder by asking for THAT folder's map, the
// same progressive-disclosure walk an agent makes through
// `read_workspace_map`. Nothing is expanded client-side from a deeper fetch;
// the daemon is the one source of the tree.
//
// contributeSummary(path, contentHash, summary): PUT
// /v1/workspaces/{ws}/docs/{path}/summary { contentHash, summary } — a
// person's one-line summary, bound to the document text it was written
// against (the entry's `contentHash` from the map). It lives in the host's
// map, never in the document. A 412 means the document changed since the map
// was read: the scope is re-fetched so the row shows the current entry, and
// the caller is told to look again. On success the entry is patched in place
// with the daemon's answer and flagged `contributedByYou` for this session —
// the map JSON carries no author, so "written by you" is a client-side fact
// about the write that just happened, not a claim read off the wire.
//
// "unavailable" is a distinct terminal state, not a failure: a host that
// answers 501 for the map route has no map surface (an older daemon, a cloud
// door without it). The landing page then steps aside to the plain "select a
// document" line — the same withdraw-not-error rule agents-availability.ts
// applies to the agent routes. Every other non-2xx is a real failure and
// renders the shared envelope message verbatim (ListErrorView).
//
// Stale-drop: a generation counter increments on every open(); responses
// from a previous generation are dropped silently, so switching workspaces or
// folders mid-fetch never bleeds a late map across. A contribute lands only
// when the generation it was issued under is still current.

import {
  isErrorEnvelope,
  isSkillInstallGate,
  isWorkspaceKind,
  type SkillCatalog,
  type SkillProblem,
  type WorkspaceKind,
  type WorkspaceLink,
  type WorkspaceMapDoc,
  type WorkspaceMapFacts,
  type WorkspaceMapResponse,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { ListFailure } from "./list-failure";
import { parseKnowledgeDocFacts, parseWorkspaceKnowledgeHint } from "./knowledge-view";

/** Longest summary the daemon accepts (spec §3: ≤ 240 characters). */
export const MAP_SUMMARY_MAX_LENGTH = 240;

/**
 * A map entry as the web app holds it. `summarySource` is widened to any
 * string: the wire enum grows as the map's layers land ("contributed" from a
 * person or agent, later a representative passage or a generated line) and
 * the page must render an entry whose source it has never heard of rather
 * than reject the whole map.
 */
export interface MapDoc extends Omit<WorkspaceMapDoc, "summarySource"> {
  summarySource: string;
  /** Set on an entry this session's person just wrote the summary of. */
  contributedByYou?: boolean;
}

export interface MapDirectory {
  path: string;
  docCount: number;
  directoryCount: number;
  description?: string;
  entryDoc?: string;
  /** AGENTS.md / CLAUDE.md in this folder — guidance for assistants, shown so people know it is there. */
  agentGuides?: string[];
  docs: MapDoc[];
  directories: MapDirectory[];
  expanded: boolean;
}

export interface MapResponse extends Omit<WorkspaceMapResponse, "directory" | "document" | "markdown"> {
  directory?: MapDirectory;
  document?: MapDoc;
}

export type MapNotice =
  /** A 412 on a summary write: the scope was re-fetched, the row is current again. */
  | { kind: "changed"; path: string }
  /** The summary write failed for a reason other than staleness. */
  | { kind: "save-failed"; path: string; failure: ListFailure }
  /** A re-fetch failed; the map shown is the one from before it. */
  | { kind: "refresh-failed"; failure: ListFailure };

export type WorkspaceMapState =
  | { status: "idle" }
  | { status: "loading"; ws: string; scope: string }
  | {
      status: "loaded";
      ws: string;
      scope: string;
      map: MapResponse;
      /** A re-fetch of this scope is in flight; the map shown is the previous one. */
      refreshing: boolean;
      notice: MapNotice | null;
      /** Path of the entry whose summary write is in flight, if any. */
      savingPath: string | null;
    }
  | { status: "unavailable"; ws: string }
  | { status: "failed"; ws: string; scope: string; failure: ListFailure };

export type ContributeOutcome =
  | { ok: true }
  | { ok: false; kind: "stale" }
  | { ok: false; kind: "failure"; failure: ListFailure }
  /** Nothing loaded to write against, or the write lost a scope switch. */
  | { ok: false; kind: "dropped" };

export interface WorkspaceMapStore {
  getState(): WorkspaceMapState;
  subscribe(listener: () => void): () => void;
  /** Fetch the map of `scope` ('' = root) for `ws`. Drops any earlier fetch. Never rejects. */
  open(ws: string, scope?: string): Promise<void>;
  /** Re-fetch the current scope, keeping the shown map until the answer lands. Never rejects. */
  refresh(): Promise<void>;
  /** Re-run a failed fetch. No-op unless failed. Never rejects. */
  retry(): Promise<void>;
  /** Write a person's summary for `path`, bound to `contentHash`. Never rejects. */
  contributeSummary(path: string, contentHash: string, summary: string): Promise<ContributeOutcome>;
  dismissNotice(): void;
  /** Forget everything (workspace closed / removed). */
  reset(): void;
}

export interface WorkspaceMapStoreDeps {
  request: DaemonRequest;
  /** Abort each call after this many ms (default 15000 — a cold sweep reads every document once). */
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Validate-then-use parsing of the wire shapes. Optional fields are tolerated
// absent but rejected when present with the wrong type — a malformed map is
// "unexpected response", never a half-rendered page.
// ---------------------------------------------------------------------------

function optionalString(rec: Record<string, unknown>, key: string): string | undefined | null {
  const v = rec[key];
  if (v === undefined) return undefined;
  if (typeof v !== "string") return null;
  return v;
}

function optionalStringArray(
  rec: Record<string, unknown>,
  key: string
): string[] | undefined | null {
  const v = rec[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((item) => typeof item === "string")) return null;
  return v as string[];
}

function optionalNumber(rec: Record<string, unknown>, key: string): number | undefined | null {
  const v = rec[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return v;
}

export function parseMapDoc(raw: unknown): MapDoc | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const path = rec["path"];
  const title = rec["title"];
  const summary = rec["summary"];
  const summarySource = rec["summarySource"];
  const headingCount = rec["headingCount"];
  if (typeof path !== "string" || typeof title !== "string") return null;
  if (typeof summary !== "string" || typeof summarySource !== "string") return null;
  if (typeof headingCount !== "number") return null;
  const byteSize = optionalNumber(rec, "byteSize");
  const modifiedAt = optionalString(rec, "modifiedAt");
  const contentHash = optionalString(rec, "contentHash");
  if (byteSize === null || modifiedAt === null || contentHash === null) return null;
  const doc: MapDoc = { path, title, summary, summarySource, headingCount };
  if (byteSize !== undefined) doc.byteSize = byteSize;
  if (modifiedAt !== undefined) doc.modifiedAt = modifiedAt;
  if (contentHash !== undefined) doc.contentHash = contentHash;
  const knowledge = parseKnowledgeDocFacts(rec["knowledge"]);
  if (knowledge !== undefined) doc.knowledge = knowledge;
  return doc;
}

export function parseMapDirectory(raw: unknown, depthGuard = 0): MapDirectory | null {
  // The daemon caps depth at 4; anything deeper is not a map we know.
  if (depthGuard > 8) return null;
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const path = rec["path"];
  const docCount = rec["docCount"];
  const directoryCount = rec["directoryCount"];
  const expanded = rec["expanded"];
  if (typeof path !== "string" || typeof docCount !== "number") return null;
  if (typeof directoryCount !== "number" || typeof expanded !== "boolean") return null;
  const description = optionalString(rec, "description");
  const entryDoc = optionalString(rec, "entryDoc");
  if (description === null || entryDoc === null) return null;
  const agentGuides = optionalStringArray(rec, "agentGuides");
  if (agentGuides === null) return null;
  const rawDocs = rec["docs"];
  const rawDirs = rec["directories"];
  if (!Array.isArray(rawDocs) || !Array.isArray(rawDirs)) return null;
  const docs: MapDoc[] = [];
  for (const item of rawDocs) {
    const doc = parseMapDoc(item);
    if (doc === null) return null;
    docs.push(doc);
  }
  const directories: MapDirectory[] = [];
  for (const item of rawDirs) {
    const dir = parseMapDirectory(item, depthGuard + 1);
    if (dir === null) return null;
    directories.push(dir);
  }
  const out: MapDirectory = { path, docCount, directoryCount, docs, directories, expanded };
  if (description !== undefined) out.description = description;
  if (entryDoc !== undefined) out.entryDoc = entryDoc;
  if (agentGuides !== undefined && agentGuides.length > 0) out.agentGuides = agentGuides;
  return out;
}

/**
 * Workspace facts on the map root (issue #257, D5): the kind, the resolved
 * links, and — for a skill workspace — the catalog tier and the check verdict.
 *
 * Enrichment, never the map: a `facts` block this parser cannot make sense of
 * is DROPPED (undefined), never a reason to reject the whole map. A daemon
 * that predates #257 sends none at all, and the landing page's rule for that
 * is the same as for `looksLike` — absent means "not known here", never "no".
 */
export function parseWorkspaceMapFacts(raw: unknown): WorkspaceMapFacts | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const kindRaw = rec["kind"];
  let kind: WorkspaceKind | null;
  if (kindRaw === null || kindRaw === undefined) kind = null;
  else if (typeof kindRaw === "string" && isWorkspaceKind(kindRaw)) kind = kindRaw;
  else return undefined;

  const links: WorkspaceLink[] = [];
  const rawLinks = rec["links"];
  if (rawLinks !== undefined) {
    if (!Array.isArray(rawLinks)) return undefined;
    for (const item of rawLinks) {
      const link = parseWorkspaceLink(item);
      // One malformed edge is dropped; the rest of the block still renders.
      if (link !== null) links.push(link);
    }
  }

  const out: WorkspaceMapFacts = { kind, links };
  const looksLike = rec["looksLike"];
  if (looksLike === "skill" || looksLike === "page" || looksLike === "memory") {
    out.looksLike = looksLike;
  }
  const skill = parseSkillCatalog(rec["skill"]);
  if (skill !== undefined) out.skill = skill;
  // Issue #707: enrichment on the same rule — a malformed block is dropped.
  // (A `memory` block is not read: memory is not a kind this server offers.)
  const skillInstall = parseSkillInstallFacts(rec["skillInstall"]);
  if (skillInstall !== undefined) out.skillInstall = skillInstall;
  return out;
}


/** `facts.skillInstall` (issue #707): `{ gate, required, orgRequired, approved }`; else undefined. */
export function parseSkillInstallFacts(raw: unknown): WorkspaceMapFacts["skillInstall"] {
  if (raw === null || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  const gate = rec["gate"];
  const required = rec["required"];
  if (!isSkillInstallGate(gate) || typeof required !== "boolean") return undefined;
  // `orgRequired` (issue #707): whether the ORGANIZATION requires approved
  // installs — the one lock the landing shows. Permissive: a host that
  // predates the field omits it, and then the only honest inference is the
  // old one (required with the workspace's own gate at "latest" can only have
  // come from the org).
  const rawOrgRequired = rec["orgRequired"];
  const orgRequired = typeof rawOrgRequired === "boolean" ? rawOrgRequired : required && gate === "latest";
  const rawApproved = rec["approved"];
  if (rawApproved === null || rawApproved === undefined) return { gate, required, orgRequired, approved: null };
  if (typeof rawApproved !== "object") return undefined;
  const a = rawApproved as Record<string, unknown>;
  if (typeof a["versionId"] !== "string" || typeof a["by"] !== "string" || typeof a["at"] !== "string") {
    return undefined;
  }
  return { gate, required, orgRequired, approved: { versionId: a["versionId"], by: a["by"], at: a["at"] } };
}

function parseWorkspaceLink(raw: unknown): WorkspaceLink | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const ws = rec["ws"];
  const direction = rec["direction"];
  if (typeof ws !== "string" || ws === "") return null;
  const relation = rec["relation"];
  let out: WorkspaceLink;
  if (relation === "part_of" && (direction === "parent" || direction === "child")) {
    out = { ws, relation: "part_of", direction };
  } else if (relation === "related" && direction === "peer") {
    out = { ws, relation: "related", direction: "peer" };
  } else {
    return null;
  }
  const name = rec["name"];
  if (typeof name === "string") out.name = name;
  const kind = rec["kind"];
  if (typeof kind === "string" && isWorkspaceKind(kind)) out.kind = kind;
  else if (kind === null) out.kind = null;
  if (rec["consented"] === true) out.consented = true;
  if (rec["reachable"] === false) out.reachable = false;
  if (rec["readOnly"] === true) out.readOnly = true;
  return out;
}

function parseSkillCatalog(raw: unknown): SkillCatalog | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec["ok"] !== "boolean") return undefined;
  const problems: SkillProblem[] = [];
  const rawProblems = rec["problems"];
  if (rawProblems !== undefined) {
    if (!Array.isArray(rawProblems)) return undefined;
    for (const item of rawProblems) {
      if (item === null || typeof item !== "object") continue;
      const p = item as Record<string, unknown>;
      if (typeof p["code"] !== "string" || typeof p["message"] !== "string") continue;
      const problem: SkillProblem = { code: p["code"], message: p["message"] };
      if (typeof p["path"] === "string") problem.path = p["path"];
      problems.push(problem);
    }
  }
  const out: SkillCatalog = { ok: rec["ok"], problems };
  if (typeof rec["name"] === "string") out.name = rec["name"];
  if (typeof rec["description"] === "string") out.description = rec["description"];
  return out;
}

export function parseMapResponse(raw: unknown): MapResponse | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const scope = rec["scope"];
  const kind = rec["kind"];
  const depth = rec["depth"];
  const format = rec["format"];
  const docCount = rec["docCount"];
  if (typeof scope !== "string" || (kind !== "directory" && kind !== "document")) return null;
  if (typeof depth !== "number" || (format !== "json" && format !== "markdown")) return null;
  if (typeof docCount !== "number") return null;
  const partial = rec["partial"];
  if (partial !== undefined && typeof partial !== "boolean") return null;
  const out: MapResponse = { scope, kind, depth, format, docCount };
  const knowledge = parseWorkspaceKnowledgeHint(rec["knowledge"]);
  if (knowledge !== undefined) out.knowledge = knowledge;
  if (partial === true) out.partial = true;
  const facts = parseWorkspaceMapFacts(rec["facts"]);
  if (facts !== undefined) out.facts = facts;
  if (kind === "directory") {
    const directory = parseMapDirectory(rec["directory"]);
    if (directory === null) return null;
    out.directory = directory;
  } else {
    const document = parseMapDoc(rec["document"]);
    if (document === null) return null;
    out.document = document;
  }
  return out;
}

/** The PUT …/summary answer: the daemon's own view of the entry after the write. */
export interface SummaryWriteResult {
  path: string;
  contentHash: string;
  summary: string;
  summarySource: string;
}

export function parseSummaryWriteResult(raw: unknown): SummaryWriteResult | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const path = rec["path"];
  const contentHash = rec["contentHash"];
  const summary = rec["summary"];
  const summarySource = rec["summarySource"];
  if (typeof path !== "string" || typeof contentHash !== "string") return null;
  if (typeof summary !== "string" || typeof summarySource !== "string") return null;
  return { path, contentHash, summary, summarySource };
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function mapPath(ws: string, scope: string): string {
  const params = new URLSearchParams();
  params.set("format", "json");
  if (scope !== "") params.set("path", scope);
  return `/v1/workspaces/${encodeURIComponent(ws)}/map?${params.toString()}`;
}

export function summaryPath(ws: string, docPath: string): string {
  const encodedPath = docPath.split("/").map(encodeURIComponent).join("/");
  return `/v1/workspaces/${encodeURIComponent(ws)}/docs/${encodedPath}/summary`;
}

/** Normalize a scope the way the daemon does: no leading/trailing slashes. */
export function normalizeScope(scope: string): string {
  return scope.replace(/^\/+/u, "").replace(/\/+$/u, "");
}

/** Replace one entry's summary wherever it appears in a loaded map. */
export function patchMapEntry(map: MapResponse, result: SummaryWriteResult): MapResponse {
  const patch = (doc: MapDoc): MapDoc =>
    doc.path === result.path
      ? {
          ...doc,
          summary: result.summary,
          summarySource: result.summarySource,
          contentHash: result.contentHash,
          contributedByYou: true,
        }
      : doc;
  const patchDir = (dir: MapDirectory): MapDirectory => ({
    ...dir,
    docs: dir.docs.map(patch),
    directories: dir.directories.map(patchDir),
    // The folder's lead is its entry document's summary — keep them in step.
    ...(dir.entryDoc === result.path ? { description: result.summary } : {}),
  });
  const out: MapResponse = { ...map };
  if (map.directory !== undefined) out.directory = patchDir(map.directory);
  if (map.document !== undefined) out.document = patch(map.document);
  return out;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export function createWorkspaceMapStore(deps: WorkspaceMapStoreDeps): WorkspaceMapStore {
  const timeoutMs = deps.timeoutMs ?? 15000;

  let state: WorkspaceMapState = { status: "idle" };
  const listeners = new Set<() => void>();
  let generation = 0;
  let activeController: AbortController | null = null;

  function setState(next: WorkspaceMapState): void {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors never corrupt the state machine.
      }
    }
  }

  type FetchResult =
    | { kind: "map"; map: MapResponse }
    | { kind: "unavailable" }
    | { kind: "failure"; failure: ListFailure }
    | null;

  /** One GET of the scope's map. Null when this call lost the generation race. */
  async function fetchMap(gen: number, ws: string, scope: string): Promise<FetchResult> {
    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(mapPath(ws, scope), { signal: controller.signal, cache: "no-store" });
    } catch {
      clearTimeout(timer);
      if (gen !== generation) return null;
      return { kind: "failure", failure: { kind: "unreachable" } };
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }
    if (gen !== generation) return null;
    if (!res.ok) {
      if (isErrorEnvelope(body)) {
        if (body.code === "feature_unavailable") return { kind: "unavailable" };
        return { kind: "failure", failure: { kind: "envelope", envelope: body } };
      }
      return { kind: "failure", failure: { kind: "malformed-response" } };
    }
    const map = parseMapResponse(body);
    if (map === null) return { kind: "failure", failure: { kind: "malformed-response" } };
    return { kind: "map", map };
  }

  async function load(ws: string, scope: string, keepShown: boolean): Promise<void> {
    generation += 1;
    const gen = generation;
    activeController?.abort();
    if (keepShown && state.status === "loaded" && state.ws === ws && state.scope === scope) {
      setState({ ...state, refreshing: true });
    } else {
      setState({ status: "loading", ws, scope });
    }
    const result = await fetchMap(gen, ws, scope);
    if (result === null) return;
    if (result.kind === "map") {
      setState({ status: "loaded", ws, scope, map: result.map, refreshing: false, notice: null, savingPath: null });
    } else if (result.kind === "unavailable") {
      setState({ status: "unavailable", ws });
    } else {
      // A refresh that fails keeps the map it was refreshing — a stale map
      // beats a blank page. A first fetch that fails has nothing to keep.
      if (keepShown && state.status === "loaded" && state.ws === ws && state.scope === scope) {
        setState({
          ...state,
          refreshing: false,
          notice: { kind: "refresh-failed", failure: result.failure },
        });
      } else {
        setState({ status: "failed", ws, scope, failure: result.failure });
      }
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async open(ws, scope = "") {
      await load(ws, normalizeScope(scope), false);
    },
    async refresh() {
      if (state.status !== "loaded") return;
      await load(state.ws, state.scope, true);
    },
    async retry() {
      if (state.status !== "failed") return;
      await load(state.ws, state.scope, false);
    },
    async contributeSummary(path, contentHash, summary) {
      if (state.status !== "loaded") return { ok: false, kind: "dropped" };
      const gen = generation;
      const { ws, scope } = state;
      setState({ ...state, savingPath: path, notice: null });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let res: Response;
      try {
        res = await deps.request(summaryPath(ws, path), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contentHash, summary }),
          signal: controller.signal,
        });
      } catch {
        clearTimeout(timer);
        if (gen !== generation || state.status !== "loaded") return { ok: false, kind: "dropped" };
        const failure: ListFailure = { kind: "unreachable" };
        setState({ ...state, savingPath: null, notice: { kind: "save-failed", path, failure } });
        return { ok: false, kind: "failure", failure };
      }
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      } finally {
        clearTimeout(timer);
      }
      if (gen !== generation || state.status !== "loaded") return { ok: false, kind: "dropped" };

      if (res.status === 412) {
        // The document moved on since the map was read. Re-fetch so the row
        // shows the entry (and contentHash) the daemon holds NOW; the notice
        // tells the person why their text was not taken.
        await load(ws, scope, true);
        if (state.status === "loaded" && state.ws === ws && state.scope === scope) {
          setState({ ...state, savingPath: null, notice: { kind: "changed", path } });
        }
        return { ok: false, kind: "stale" };
      }
      if (!res.ok) {
        const failure: ListFailure = isErrorEnvelope(body)
          ? { kind: "envelope", envelope: body }
          : { kind: "malformed-response" };
        setState({ ...state, savingPath: null, notice: { kind: "save-failed", path, failure } });
        return { ok: false, kind: "failure", failure };
      }
      const result = parseSummaryWriteResult(body);
      if (result === null) {
        const failure: ListFailure = { kind: "malformed-response" };
        setState({ ...state, savingPath: null, notice: { kind: "save-failed", path, failure } });
        return { ok: false, kind: "failure", failure };
      }
      setState({ ...state, savingPath: null, notice: null, map: patchMapEntry(state.map, result) });
      return { ok: true };
    },
    dismissNotice() {
      if (state.status !== "loaded" || state.notice === null) return;
      setState({ ...state, notice: null });
    },
    reset() {
      generation += 1;
      activeController?.abort();
      activeController = null;
      setState({ status: "idle" });
    },
  };
}
