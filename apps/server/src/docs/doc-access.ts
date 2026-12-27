// ---------------------------------------------------------------------------
// OSS doc access (p2-interfaces §5, §5.3): identity -> policy -> store.
//
// `createOssDocAccess` is the OSS host's `docStores` resolver, workspace
// directory and workspace creator. Every document request on the OSS host
// resolves here:
//
//   1. the caller, from the trusted DocAccessContext the front stamped, read
//      FRESH from the MetaStore on every call (a disabled member or agent
//      loses access on its next request: nothing about a caller is cached);
//   2. the workspace row; 3. its version backend and one cached
//      BackendDocStore per workspace (the STORE is cached, never a caller's
//      authorization);
//   4. Phase 4: the workspace's own policy (`draftmesh.policy.yml` at the
//      workspace head, through the WorkspacePolicyCache);
//   5. the resolve-time gate: the route's DocOp and server-set flags, through
//      THAT workspace's evaluator. This is what protects writes that happen
//      OUTSIDE the DocStore (`PUT …/summary` writes the workspace map after a
//      `marker_comment` resolve). It runs after the workspace lookup, so an
//      unknown workspace answers not_found before any policy refusal
//      (workspace ids are listed to every caller);
//   6. a fresh policy decorator per resolve, for that caller.
//
// The install-level `opts.policy` (role defaults only) still decides the
// workspace-less calls: `directory`, `createWorkspace`, `may`, and the
// owner-only gate of the policy-file write (a policy file can never grant
// `manage_policy`).
//
// Fail closed: an unexpected context shape is `unauthorized`, an unknown op
// or flag value refuses.
//
// Must not import anything under apps/daemon (dependency direction).
// ---------------------------------------------------------------------------

import type { WorkspaceStorageFact, WorkspaceSummary } from "@draftmesh/contracts";
import type {
  DocAccessContext,
  DocError,
  DocPrincipal,
  DocResult,
  DocStore,
  DocStoreResolver,
} from "@draftmesh/engine/docs/doc-store";
import {
  AGENT_ROLES,
  HUMAN_ROLES,
  type Action,
  type Decision,
  type DocAction,
  type PolicyEvaluator,
  type PolicyMarkerFacts,
  type PolicyPrincipal,
  type PolicyVerdict,
} from "@draftmesh/engine/policy/types";
import type { AgentRecord, MemberRecord, WorkspaceRecord } from "@draftmesh/platform/meta/meta-store";
import { apiTokenStampId, principalCommitAuthor } from "@draftmesh/engine/docs/author-stamp";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { blobSha256 } from "@draftmesh/engine/store/envelope";
import { contentBytes } from "@draftmesh/engine/version/file-content";
import { readFileAt } from "@draftmesh/engine/version/read-file";
import { buildMayReport, type MayReport } from "@draftmesh/engine/policy/may-report";
import {
  createBackendPolicyReader,
  createWorkspacePolicyCache,
  type LoadedPolicy,
} from "@draftmesh/engine/policy/policy-cache";
import {
  POLICY_FILE_MAX_BYTES,
  POLICY_FILE_PATH,
  humanRequirementsForPath,
  parsePolicyYaml,
  type PolicyFileSeam,
  type PolicyFileView,
  type PolicyFileWrite,
} from "@draftmesh/engine/policy/policy-file";
import { PolicyParseError } from "@draftmesh/engine/policy/rules";
import { agentWritePrincipal, isOssAgentId, memberPrincipal } from "../oss/identity.js";
import { createBackendDocStore } from "./backend-doc-store.js";
import {
  DATASTORE_GONE,
  DOC_OP_ACTION,
  POLICY_FILE_OWNER_ONLY,
  type OssCreateWorkspaceInput,
  type OssDocAccess,
  type OssDocAccessOptions,
  type OssPerson,
  type ResolvedCaller,
} from "./doc-access-types.js";
import { deniedVerdict, refusalFor } from "./marker-gates.js";
import { ossWorkspaceSummary, validateWorkspaceName } from "./oss-workspace-rows.js";
import { decorateStoreWithPolicy } from "./policy-doc-store.js";

/** The built-in datastore's id: a create naming it gets `defaultStore`, as one naming none does. */
const DEFAULT_DATASTORE = "default";

/** The commit author for writes that carry no per-call principal (rollback, rename). */
const FALLBACK_COMMIT_AUTHOR = { name: "DraftMesh", email: "system@draftmesh.local" } as const;

/** Store label used when `describeStore` itself fails (the row must still list). */
const UNDESCRIBED_STORE_LABEL = "a store this server could not describe";

const fail = <T>(error: DocError): DocResult<T> => ({ ok: false, error });
const ok = <T>(value: T): DocResult<T> => ({ ok: true, value });

/** A floor-shaped verdict: refusalFor turns it into the generic policy refusal. */
function policyVerdict(principal: PolicyPrincipal): PolicyVerdict {
  return { decision: "deny", source: "floor", role: principal.role };
}

function isStoreUnavailable(err: unknown): err is { code: "store_unavailable"; message?: unknown } {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "store_unavailable";
}

function errorMessage(err: unknown): string {
  const message = typeof err === "object" && err !== null ? (err as { message?: unknown }).message : undefined;
  return typeof message === "string" && message !== "" ? message : "This workspace's store is not available.";
}

/** A per-document or whole-workspace compare-and-set refusal, from any backend (checked by `code`). */
function isCasRefusal(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return code === "document_moved" || code === "head_moved";
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The raw-read failure a policy-file view reports (the cache's own wording). */
const POLICY_FILE_UNREADABLE = "the policy file could not be read";

/**
 * Phase 4 (p4-interfaces §5.2): an agent's write principal, plus `actor` naming the member it works
 * for when known. `worksFor` records attribution only; it grants nothing.
 */
export function agentActingPrincipal(
  agent: Pick<AgentRecord, "id" | "name">,
  worksFor: Pick<MemberRecord, "id" | "displayName"> | null
): DocPrincipal {
  const base = agentWritePrincipal(agent);
  return worksFor === null
    ? { ...base, actor: { kind: "agent" } }
    : {
        ...base,
        actor: { kind: "agent", onBehalfOf: { principalId: worksFor.id, displayName: worksFor.displayName } },
      };
}

/** A member's token (or a connected app's grant) as the actor of a write, working for that member. */
export function tokenActingPrincipal(
  token: { id: string; name: string },
  member: Pick<MemberRecord, "id" | "displayName">
): DocPrincipal {
  const principalId = apiTokenStampId(token.id);
  return {
    principalId,
    // An OAuth grant's name already says so ("claude-desktop (OAuth)").
    displayName: token.id.startsWith("oauth_") ? token.name : `${token.name} (API token)`,
    email: `${principalId}@draftmesh.agent`,
    principalKind: "user",
    actor: { kind: "agent", onBehalfOf: { principalId: member.id, displayName: member.displayName } },
  };
}

function isWorkspaceNameTaken(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { code?: unknown; reason?: unknown };
  return e.code === "meta_conflict" && e.reason === "workspace_name_taken";
}

export function createOssDocAccess(opts: OssDocAccessOptions): OssDocAccess {
  const { meta, policy } = opts;
  const policyCache = opts.policyCache ?? createWorkspacePolicyCache();
  /** Every workspace id handed to the policy cache, so close() can forget them (the cache may be injected). */
  const policyKeys = new Set<string>();

  // ---- 1. caller ----------------------------------------------------------

  const resolveCaller = async (ctx: DocAccessContext): Promise<ResolvedCaller | null> => {
    if (typeof ctx !== "object" || ctx === null) return null;
    const id = ctx.principalId;
    if (typeof id !== "string" || id === "") return null;
    // The OSS host never stamps these; their presence is an unexpected shape.
    if (ctx.localAgent !== undefined) return null;
    if (ctx.apiToken?.agent !== undefined) return null;
    // A stamped organization that is not this install is not a caller of ours.
    if (ctx.organizationId !== null && ctx.organizationId !== undefined && ctx.organizationId !== opts.installId) {
      return null;
    }

    if (isOssAgentId(id)) {
      // An agent never carries a personal-token posture.
      if (ctx.apiToken !== undefined) return null;
      if (ctx.apiAgent !== undefined && ctx.apiAgent.principalId !== id) return null;
      const agent = await meta.agents.get(id);
      if (agent === null || agent.id !== id || agent.disabledAt !== null) return null;
      if (!(AGENT_ROLES as readonly string[]).includes(agent.role)) return null;
      return {
        kind: "agent",
        agent,
        principal: { kind: "agent", id: agent.id, name: agent.name, role: agent.role },
      };
    }

    // A member never carries an agent posture.
    if (ctx.apiAgent !== undefined) return null;
    const member = await meta.members.get(id);
    if (member === null || member.id !== id || member.disabledAt !== null) return null;
    if (!(HUMAN_ROLES as readonly string[]).includes(member.role)) return null;
    return {
      kind: "member",
      member,
      principal: {
        kind: "member",
        id: member.id,
        role: member.role,
        ...(ctx.apiToken !== undefined ? { viaToken: true as const } : {}),
      },
    };
  };

  // ---- 2. resolve-time gate -------------------------------------------------

  /** `null` when `action` at `path` is allowed; else its refusal (§5.1). */
  const check = (
    evaluator: PolicyEvaluator,
    principal: PolicyPrincipal,
    action: DocAction,
    path: string | null
  ): DocError | null => {
    // A non-read action at a path the caller may not read must not confirm the path.
    if (action !== "read" && path !== null) {
      const hidden = deniedVerdict(evaluator, principal, "read", path);
      if (hidden !== null) return refusalFor(hidden, "read", principal, { readHides: true });
    }
    const verdict = deniedVerdict(evaluator, principal, action, path);
    if (verdict === null) return null;
    return refusalFor(verdict, action, principal, { readHides: action === "read" });
  };

  const resolveGate = (
    ctx: DocAccessContext,
    principal: PolicyPrincipal,
    evaluator: PolicyEvaluator
  ): DocError | null => {
    const refused = refusalFor(policyVerdict(principal), "edit", principal, { readHides: false });
    let path: string | null = null;
    if (ctx.docPath !== undefined) {
      if (typeof ctx.docPath !== "string" || ctx.docPath === "") return refused;
      path = ctx.docPath;
    }

    if (ctx.docOp !== undefined) {
      const op: unknown = ctx.docOp;
      if (typeof op !== "string" || !Object.hasOwn(DOC_OP_ACTION, op)) return refused;
      const action = DOC_OP_ACTION[op as keyof typeof DOC_OP_ACTION];
      if (action === "refuse") return refused;
      const refusal = check(evaluator, principal, action, path);
      if (refusal !== null) return refusal;
    }
    if (ctx.workspaceExport !== undefined) {
      const refusal = check(evaluator, principal, "export", null);
      if (refusal !== null) return refusal;
    }
    if (ctx.deletedList !== undefined) {
      const refusal = check(evaluator, principal, "restore", null);
      if (refusal !== null) return refusal;
    }
    return null;
  };

  // ---- 3-5. workspace -> backend -> cached inner store ----------------------

  interface OpenWorkspace {
    backend: VersionBackend;
    store: DocStore;
  }

  /** One backend + inner store per workspace id; the PROMISE is cached so concurrent first resolves share one open. */
  const stores = new Map<string, Promise<OpenWorkspace>>();

  const innerStore = (row: WorkspaceRecord): Promise<OpenWorkspace> => {
    const hit = stores.get(row.id);
    if (hit !== undefined) return hit;
    const wsId = row.id;
    const opening = (async (): Promise<OpenWorkspace> => {
      const backend = await opts.openBackend(row);
      const store = createBackendDocStore({
        backend,
        maxDocumentBytes: opts.maxDocumentBytes,
        workspaceId: wsId,
        audit: { record: async () => {}, recordRollback: async () => {} },
        fallbackCommitAuthor: { ...FALLBACK_COMMIT_AUTHOR },
        onCommit: (commit) => {
          const observer = opts.onCommit;
          if (observer === undefined) return;
          try {
            observer(wsId, {
              versionId: commit.versionId,
              paths: [...commit.paths],
              createdPaths: [...commit.createdPaths],
              deletedPaths: [...commit.deletedPaths],
            });
          } catch {
            // An observer never fails a write.
          }
        },
      });
      return { backend, store };
    })();
    stores.set(wsId, opening);
    // A rejected open is evicted (only if it is still the cached one) so a later config fix can succeed.
    opening.catch(() => {
      if (stores.get(wsId) === opening) stores.delete(wsId);
    });
    return opening;
  };

  /** Whether `row`'s store opens. Never throws: one bad row must not blank the list. */
  const probe = async (row: WorkspaceRecord): Promise<boolean> => {
    try {
      await innerStore(row);
      return true;
    } catch {
      return false;
    }
  };

  const storeLabel = (storeUrl: string): string => {
    try {
      const label = opts.describeStore(storeUrl);
      return typeof label === "string" && label !== "" ? label : UNDESCRIBED_STORE_LABEL;
    } catch {
      return UNDESCRIBED_STORE_LABEL;
    }
  };

  /** The row's storage fact; a throwing or absent `storageFact` omits it (the list still answers). */
  const storageOf = (storeUrl: string): WorkspaceStorageFact | null => {
    if (opts.storageFact === undefined) return null;
    try {
      return opts.storageFact(storeUrl) ?? null;
    } catch {
      return null;
    }
  };

  /** The workspace's own policy, at its head (Phase 4). Never rejects (the cache fails closed). */
  const workspacePolicy = (row: WorkspaceRecord, backend: VersionBackend): Promise<LoadedPolicy> => {
    policyKeys.add(row.id);
    return policyCache.load(row.id, createBackendPolicyReader(backend));
  };

  /** The workspace row, by id; null when unknown (or a malformed id). */
  const workspaceRow = async (workspaceId: string): Promise<WorkspaceRecord | null> => {
    if (typeof workspaceId !== "string" || workspaceId === "") return null;
    const row = await meta.workspaces.get(workspaceId);
    return row === null || row.id !== workspaceId ? null : row;
  };

  /** Open a row's store; `store_unavailable` becomes feature_unavailable, anything else rethrows. */
  const openWorkspace = async (row: WorkspaceRecord): Promise<DocResult<OpenWorkspace>> => {
    try {
      return ok(await innerStore(row));
    } catch (err) {
      if (isStoreUnavailable(err)) return fail({ code: "feature_unavailable", detail: errorMessage(err) });
      throw err;
    }
  };

  /** The member an agent works for (worksFor ?? createdBy), disabled or not; null when unknown or the lookup fails. */
  const worksForMember = async (agent: AgentRecord): Promise<MemberRecord | null> => {
    try {
      const id = agent.worksFor ?? agent.createdBy;
      if (typeof id !== "string" || id === "") return null;
      const member = await meta.members.get(id);
      return member !== null && member.id === id ? member : null;
    } catch {
      return null;
    }
  };

  /**
   * Caller + workspace + its loaded policy, with the read gate the report-style calls share
   * (mayReport, people, policyFile.read): `path` given → `read` at it must be allowed; null →
   * `read` at null must be allowed, or (when `pathScopedAdmits`) the caller is path-scoped. A
   * refusal is `not_found`, so a hidden path is never confirmed.
   */
  const readableWorkspace = async (
    ctx: DocAccessContext,
    workspaceId: string,
    path: string | null,
    pathScopedAdmits = true
  ): Promise<DocResult<{ caller: ResolvedCaller; row: WorkspaceRecord; open: OpenWorkspace; loaded: LoadedPolicy }>> => {
    const caller = await resolveCaller(ctx);
    if (caller === null) return fail({ code: "unauthorized" });
    if (path !== null && (typeof path !== "string" || path === "")) return fail({ code: "not_found" });
    const row = await workspaceRow(workspaceId);
    if (row === null) return fail({ code: "not_found" });
    const opened = await openWorkspace(row);
    if (!opened.ok) return opened;
    const loaded = await workspacePolicy(row, opened.value.backend);
    const evaluator = loaded.evaluator;
    const principal = caller.principal;
    const readable =
      path !== null
        ? evaluator.evaluate(principal, "read", path) === "allow"
        : evaluator.evaluate(principal, "read", null) === "allow" ||
          (pathScopedAdmits && evaluator.pathScoped(principal));
    if (!readable) return fail({ code: "not_found" });
    return ok({ caller, row, open: opened.value, loaded });
  };

  // ---- resolver --------------------------------------------------------------

  const resolver: DocStoreResolver = {
    async resolve(workspaceId: string, ctx: DocAccessContext): Promise<DocResult<DocStore>> {
      const caller = await resolveCaller(ctx);
      if (caller === null) return fail({ code: "unauthorized" });

      const row = await workspaceRow(workspaceId);
      if (row === null) return fail({ code: "not_found" });

      const opened = await openWorkspace(row);
      if (!opened.ok) return opened;
      const { backend, store: inner } = opened.value;

      const loaded = await workspacePolicy(row, backend);
      const refusal = resolveGate(ctx, caller.principal, loaded.evaluator);
      if (refusal !== null) return fail(refusal);

      if (caller.kind === "agent") {
        const acting = agentActingPrincipal(caller.agent, await worksForMember(caller.agent));
        return ok(
          decorateStoreWithPolicy(inner, {
            caller: caller.principal,
            callerIds: [caller.agent.id],
            policy: loaded.evaluator,
            actingPrincipal: acting,
            writePrincipal: acting,
            writeStamp: { author: caller.agent.name, principalKind: "agent" as const, principalId: caller.agent.id },
          })
        );
      }
      return ok(
        decorateStoreWithPolicy(inner, {
          caller: caller.principal,
          callerIds: [caller.member.id],
          policy: loaded.evaluator,
          actingPrincipal: memberPrincipal(caller.member),
          ...(ctx.apiToken !== undefined ? { tokenPrincipal: tokenActingPrincipal(ctx.apiToken, caller.member) } : {}),
        })
      );
    },
  };

  // ---- directory / create ---------------------------------------------------

  const directory = async (ctx: DocAccessContext): Promise<DocResult<WorkspaceSummary[]>> => {
    const caller = await resolveCaller(ctx);
    if (caller === null) return fail({ code: "unauthorized" });
    const rows = await meta.workspaces.list();
    const role = caller.principal.role;
    const summaries = await Promise.all(
      rows.map(async (row) =>
        ossWorkspaceSummary(row, role, null, storeLabel(row.store), await probe(row), storageOf(row.store))
      )
    );
    return ok(summaries);
  };

  const createWorkspace = async (
    ctx: DocAccessContext,
    input: OssCreateWorkspaceInput
  ): Promise<DocResult<WorkspaceSummary>> => {
    const caller = await resolveCaller(ctx);
    if (caller === null) return fail({ code: "unauthorized" });
    const principal = caller.principal;

    const verdict = deniedVerdict(policy, principal, "create_workspace", null);
    if (verdict !== null) return fail(refusalFor(verdict, "create_workspace", principal));

    const rawName: unknown = typeof input === "object" && input !== null ? (input as { name?: unknown }).name : undefined;
    const name = validateWorkspaceName(rawName);
    if (!name.ok) return fail({ code: "bad_request", detail: name.detail });

    // Named datastores: the id is only a lookup key; the store comes from the catalog, never the caller.
    let store = opts.defaultStore;
    const datastore: unknown = (input as { datastore?: unknown }).datastore;
    if (datastore !== undefined && datastore !== DEFAULT_DATASTORE) {
      if (typeof datastore !== "string" || opts.resolveDatastoreStore === undefined) {
        return fail({ code: "bad_request", detail: DATASTORE_GONE });
      }
      const resolved = await opts.resolveDatastoreStore(datastore);
      if (resolved === null) return fail({ code: "bad_request", detail: DATASTORE_GONE });
      store = resolved;
    }

    let row: WorkspaceRecord;
    try {
      row = await meta.workspaces.create({
        name: name.name,
        store,
        source: "created",
        createdBy: principal.id,
      });
    } catch (err) {
      if (isWorkspaceNameTaken(err)) return fail({ code: "already_exists" });
      throw err;
    }
    return ok(
      ossWorkspaceSummary(row, principal.role, null, storeLabel(row.store), await probe(row), storageOf(row.store))
    );
  };

  const may = async (ctx: DocAccessContext, action: Action, path: string | null): Promise<Decision> => {
    const caller = await resolveCaller(ctx);
    if (caller === null) return "deny";
    return policy.evaluate(caller.principal, action, path);
  };

  // ---- Phase 4: per-workspace decisions and reports ---------------------------

  const mayIn = async (
    ctx: DocAccessContext,
    workspaceId: string,
    action: Action,
    path: string | null,
    marker?: PolicyMarkerFacts
  ): Promise<Decision> => {
    try {
      const caller = await resolveCaller(ctx);
      if (caller === null) return "deny";
      const row = await workspaceRow(workspaceId);
      if (row === null) return "deny";
      const { backend } = await innerStore(row);
      const loaded = await workspacePolicy(row, backend);
      const decision = loaded.evaluator.evaluate(caller.principal, action, path, marker);
      return decision === "allow" || decision === "human_required" ? decision : "deny";
    } catch {
      return "deny";
    }
  };

  const mayReport = async (
    ctx: DocAccessContext,
    workspaceId: string,
    path: string | null
  ): Promise<DocResult<MayReport>> => {
    const gate = await readableWorkspace(ctx, workspaceId, path);
    if (!gate.ok) return gate;
    const { caller, loaded } = gate.value;
    return ok(
      buildMayReport(loaded.evaluator, caller.principal, path, {
        state: loaded.state,
        ...(loaded.error !== undefined ? { error: loaded.error } : {}),
      })
    );
  };

  const people = async (
    ctx: DocAccessContext,
    workspaceId: string,
    path: string | null
  ): Promise<DocResult<OssPerson[]>> => {
    const gate = await readableWorkspace(ctx, workspaceId, path);
    if (!gate.ok) return gate;
    const evaluator = gate.value.loaded.evaluator;
    const mayOf = (principal: PolicyPrincipal): OssPerson["may"] => ({
      decide: evaluator.evaluate(principal, "decide", path),
      answer: evaluator.evaluate(principal, "answer", path),
      approve: evaluator.evaluate(principal, "approve", path),
    });
    const out: OssPerson[] = [];
    for (const m of await meta.members.list()) {
      if (m.disabledAt !== null) continue;
      if (!(HUMAN_ROLES as readonly string[]).includes(m.role)) continue;
      const principal: PolicyPrincipal = { kind: "member", id: m.id, role: m.role };
      out.push({ kind: "user", principalId: m.id, name: m.displayName, role: m.role, may: mayOf(principal) });
    }
    for (const a of await meta.agents.list()) {
      if (a.disabledAt !== null) continue;
      if (!(AGENT_ROLES as readonly string[]).includes(a.role)) continue;
      const principal: PolicyPrincipal = { kind: "agent", id: a.id, name: a.name, role: a.role };
      out.push({ kind: "agent", principalId: a.id, name: a.name, role: a.role, may: mayOf(principal) });
    }
    return ok(out);
  };

  const worksFor = async (ctx: DocAccessContext): Promise<{ principalId: string; displayName: string } | null> => {
    const caller = await resolveCaller(ctx);
    if (caller === null || caller.kind !== "agent") return null;
    const member = await worksForMember(caller.agent);
    return member === null ? null : { principalId: member.id, displayName: member.displayName };
  };

  // ---- Phase 4: the policy-file seam (p4-interfaces §8.3) ---------------------

  /** The file's text at `head` (null: absent), or "unreadable". Decoded exactly as the cache decodes it. */
  const rawPolicyText = async (backend: VersionBackend, head: string | null): Promise<string | null | "unreadable"> => {
    if (head === null) return null;
    try {
      return await createBackendPolicyReader(backend).readAt(head);
    } catch {
      return "unreadable";
    }
  };

  /**
   * The sha256 of the file's stored BYTES at `head`, decoded or not (null: absent or unreadable).
   * A file that is not valid UTF-8 has no text to hash, but the owner still needs the CAS base the
   * commit compares (`blobSha256(contentBytes(…))`) to overwrite or delete it.
   */
  const rawPolicyHash = async (backend: VersionBackend, head: string | null): Promise<string | null> => {
    if (head === null) return null;
    try {
      const bytes = await readFileAt(backend, head, POLICY_FILE_PATH);
      return bytes === null ? null : blobSha256(contentBytes(bytes));
    } catch {
      return null;
    }
  };

  const policyView = async (
    row: WorkspaceRecord,
    backend: VersionBackend,
    forPath: string | undefined
  ): Promise<PolicyFileView> => {
    const head = await backend.head();
    const raw = await rawPolicyText(backend, head);
    const loaded = await workspacePolicy(row, backend);
    if (raw === "unreadable") {
      return {
        path: POLICY_FILE_PATH,
        state: "invalid",
        content: null,
        contentHash: await rawPolicyHash(backend, head),
        versionId: head,
        error: POLICY_FILE_UNREADABLE,
      };
    }
    const view: PolicyFileView = {
      path: POLICY_FILE_PATH,
      state: loaded.state,
      content: raw,
      contentHash: raw === null ? null : blobSha256(contentBytes(raw)),
      versionId: head,
    };
    if (loaded.state === "invalid" && loaded.error !== undefined) view.error = loaded.error;
    if (loaded.state === "file" && loaded.doc !== undefined) {
      view.policy = loaded.doc;
      if (forPath !== undefined) {
        view.forPath = { path: forPath, requirements: humanRequirementsForPath(loaded.doc, forPath) };
      }
    }
    return view;
  };

  const readPolicyFile = async (
    ctx: DocAccessContext,
    workspaceId: string,
    readOpts?: { path?: string }
  ): Promise<DocResult<PolicyFileView>> => {
    const rawPath: unknown = typeof readOpts === "object" && readOpts !== null ? readOpts.path : undefined;
    // A malformed path (not a non-empty string) answers not_found from the gate, after the caller check.
    // §8.3: the whole file (no path) needs `read` at null — a path-scoped caller must name a path
    // it may read; path-scoped reach alone never shows other agents' globs.
    const forPath = rawPath as string | undefined;
    const gate = await readableWorkspace(ctx, workspaceId, forPath ?? null, false);
    if (!gate.ok) return gate;
    return ok(await policyView(gate.value.row, gate.value.open.backend, forPath));
  };

  const writePolicyFile = async (
    ctx: DocAccessContext,
    workspaceId: string,
    input: PolicyFileWrite
  ): Promise<DocResult<PolicyFileView>> => {
    // Shape first: nothing below may read a field the request did not type correctly.
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return fail({ code: "bad_request", detail: "body must be { content, baseContentHash }" });
    }
    const { content, baseContentHash } = input as { content?: unknown; baseContentHash?: unknown };
    if (typeof content !== "string") return fail({ code: "bad_request", detail: "content must be a string" });
    if (baseContentHash !== null && (typeof baseContentHash !== "string" || !SHA256_HEX.test(baseContentHash))) {
      return fail({ code: "bad_request", detail: "baseContentHash must be a lower-hex sha256 or null" });
    }

    const caller = await resolveCaller(ctx);
    if (caller === null) return fail({ code: "unauthorized" });
    const row = await workspaceRow(workspaceId);
    if (row === null) return fail({ code: "not_found" });
    // Owner-only, by the INSTALL role defaults: the file itself can never grant manage_policy.
    if (caller.kind !== "member" || policy.evaluate(caller.principal, "manage_policy", null) !== "allow") {
      return fail({ code: "forbidden", detail: POLICY_FILE_OWNER_ONLY });
    }
    const member = caller.member;
    const base = baseContentHash as string | null;

    if (Buffer.byteLength(content, "utf8") > POLICY_FILE_MAX_BYTES) {
      return fail({ code: "bad_request", detail: "policy file too large" });
    }
    const blank = content.trim() === "";
    if (!blank) {
      try {
        parsePolicyYaml(content);
      } catch (err) {
        if (err instanceof PolicyParseError) return fail({ code: "bad_request", detail: `policy_invalid: ${err.message}` });
        throw err;
      }
    }

    const opened = await openWorkspace(row);
    if (!opened.ok) return opened;
    const { backend } = opened.value;

    if (blank) {
      // Removing a file that is already absent: nothing to commit. Decided from the raw read at the
      // head (an invalid or unreadable file is still present).
      const raw = await rawPolicyText(backend, await backend.head());
      if (raw === null) {
        if (base !== null) return fail({ code: "precondition_failed" });
        return ok(await policyView(row, backend, undefined));
      }
    }

    try {
      await backend.commit({
        files: blank ? {} : { [POLICY_FILE_PATH]: content },
        ...(blank ? { deletePaths: [POLICY_FILE_PATH] } : {}),
        message: blank ? "remove draftmesh.policy.yml" : "update draftmesh.policy.yml",
        author: principalCommitAuthor(memberPrincipal(member)),
        expectedDocuments: { [POLICY_FILE_PATH]: base },
      });
    } catch (err) {
      if (isCasRefusal(err)) return fail({ code: "precondition_failed" });
      throw err;
    } finally {
      // Not a document: no onCommit (a workspace.file.changed would make clients fetch a non-document).
      policyCache.forget(row.id);
    }
    return readPolicyFile(ctx, workspaceId, {});
  };

  const policyFile: PolicyFileSeam = { read: readPolicyFile, write: writePolicyFile };

  return {
    resolver,
    directory,
    createWorkspace,
    resolveCaller,
    may,
    mayIn,
    mayReport,
    people,
    worksFor,
    policyFile,
    async close(): Promise<void> {
      stores.clear();
      for (const ws of policyKeys) policyCache.forget(ws);
      policyKeys.clear();
    },
  };
}
