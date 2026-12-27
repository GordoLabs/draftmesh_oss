// Phase 2 shared contract: OSS doc-access types and the DocOp -> action table.
// Verbatim from p2-interfaces §5 and §1.2.

import type { WorkspaceKind, WorkspaceStorageFact, WorkspaceSummary } from "@draftmesh/contracts";
import type {
  DocAccessContext, DocOp, DocPrincipal, DocResult, DocStore, DocStoreResolver,
} from "@draftmesh/engine/docs/doc-store";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type {
  Action, Decision, DocAction, PolicyEvaluator, PolicyMarkerFacts, PolicyPrincipal, Role,
} from "@draftmesh/engine/policy/types";
import type { PolicyFileSeam } from "@draftmesh/engine/policy/policy-file";
import type { WorkspacePolicyCache } from "@draftmesh/engine/policy/policy-cache";
import type { MayReport } from "@draftmesh/engine/policy/may-report";
import type { AgentRecord, MemberRecord, MetaStore, WorkspaceRecord } from "@draftmesh/platform/meta/meta-store";

/** Resolve-time gate. "refuse" = never served on an OSS host in Phase 2. */
export const DOC_OP_ACTION: Readonly<Record<DocOp, DocAction | "refuse">> = {
  read: "read", read_version: "read", history: "read", mentionables: "read",
  save: "edit", rollback: "rollback", approval: "approve",
  approval_answer: "read",          // the store's addressee check decides (§5.3)
  marker_comment: "comment", marker_suggest: "suggest", marker_decide: "decide",
  memory_entry: "refuse", memory_decide: "refuse",
  delete: "delete", restore: "restore",
};

/**
 * Phase 4 (p4-interfaces §8.3): the refusal for any write of `draftmesh.policy.yml` other than an
 * owner's through the policy-file seam. Lives here (beside DOC_OP_ACTION, never importing the
 * decorator) so policy-doc-store.ts can import it without a cycle through doc-access.ts.
 */
export const POLICY_FILE_OWNER_ONLY =
  "Only an owner can change this workspace's policy file (draftmesh.policy.yml), in Settings.";

/** The caller doc-access resolved from a DocAccessContext (MetaStore rows, active only). */
export type ResolvedCaller =
  | { kind: "member"; member: MemberRecord; principal: PolicyPrincipal }
  | { kind: "agent"; agent: AgentRecord; principal: PolicyPrincipal };

/** Structurally identical to apps/daemon/src/types.ts CreateWorkspaceInput (minus originPath). */
export interface OssCreateWorkspaceInput {
  name: string;
  kind?: WorkspaceKind;
  partOf?: string[];
  /** A named datastore's id (Settings → Storage). Absent or "default" = `defaultStore`. */
  datastore?: string;
}

/** The refusal when a create names a datastore that is not (or no longer) in the catalog. */
export const DATASTORE_GONE = "That datastore no longer exists; pick another.";

export interface OssCommit {
  versionId: string; paths: string[]; createdPaths: string[]; deletedPaths: string[];
}

export interface OssDocAccessOptions {
  meta: MetaStore;
  installId: string;
  /** Opens (and caches) a workspace's VersionBackend. Throws StoreUnavailableError-like errors (code "store_unavailable"). */
  openBackend(workspace: WorkspaceRecord): Promise<VersionBackend>;
  /** Human label for a store URL, for the row's writesNotice ("temporary memory store …"). */
  describeStore(storeUrl: string): string;
  /** Phase 3: the row's non-secret storage fact. null or a throw = the row carries no `storage`. */
  storageFact?(storeUrl: string): WorkspaceStorageFact | null;
  defaultStore: string;
  /**
   * Named datastores: the store a workspace created on datastore `id` gets, ALREADY derived (a
   * per-workspace slot, or the store as is when it holds many workspaces); null = unknown id.
   * Asked only after the create_workspace check, and never with "default". Absent = no datastores.
   */
  resolveDatastoreStore?(id: string): Promise<string | null>;
  maxDocumentBytes: number;
  policy: PolicyEvaluator;
  onCommit?(workspaceId: string, commit: OssCommit): void;
  now?(): number;
  /** Phase 4: injected in tests; default createWorkspacePolicyCache(). */
  policyCache?: WorkspacePolicyCache;
}

/** Phase 4: one entry of `people()` (list_people). */
export interface OssPerson {
  kind: "user" | "agent";
  principalId: string;
  name: string;
  role: Role;
  /** Decisions at the asked path (null = workspace-grained), from the workspace's policy. */
  may: { decide: Decision; answer: Decision; approve: Decision };
}

export interface OssDocAccess {
  readonly resolver: DocStoreResolver;
  /** GET /v1/workspaces. Same signature as the daemon's WorkspaceDirectory. */
  directory(ctx: DocAccessContext): Promise<DocResult<WorkspaceSummary[]>>;
  /** POST /v1/workspaces. Same signature as the daemon's WorkspaceCreator. */
  createWorkspace(ctx: DocAccessContext, input: OssCreateWorkspaceInput): Promise<DocResult<WorkspaceSummary>>;
  /** null when the context names no principal, an unknown one, or a disabled one. */
  resolveCaller(ctx: DocAccessContext): Promise<ResolvedCaller | null>;
  /** Policy decision for a caller context; "deny" when resolveCaller is null. */
  may(ctx: DocAccessContext, action: Action, path: string | null): Promise<Decision>;
  /** Per-workspace decision (the workspace's draftmesh.policy.yml). "deny" for an unknown caller or workspace. */
  mayIn(
    ctx: DocAccessContext, workspaceId: string, action: Action, path: string | null, marker?: PolicyMarkerFacts,
  ): Promise<Decision>;
  /** whoami / list_people. not_found: unknown workspace, or a path the caller may not read. */
  mayReport(ctx: DocAccessContext, workspaceId: string, path: string | null): Promise<DocResult<MayReport>>;
  /** Active members and active agents, each with may{decide,answer,approve} at `path`. */
  people(ctx: DocAccessContext, workspaceId: string, path: string | null): Promise<DocResult<OssPerson[]>>;
  /** Attribution for whoami: the member an agent caller works for; null for members. */
  worksFor(ctx: DocAccessContext): Promise<{ principalId: string; displayName: string } | null>;
  readonly policyFile: PolicyFileSeam;
  close(): Promise<void>;
}
export type CreateOssDocAccess = (opts: OssDocAccessOptions) => OssDocAccess;

/** Options for the fail-closed policy decorator (policy-store unit). */
export interface PolicyStoreOptions {
  caller: PolicyPrincipal;
  /** Every id the host vouches the caller is known by: [member.id] or [agent.id]. Read by the
   *  not_author / not_addressee / addressee-approval checks. NEVER taken from a write's principal arg. */
  callerIds: readonly string[];
  policy: PolicyEvaluator;
  /** Agents only: substituted for the `principal` argument of every write. */
  writePrincipal?: DocPrincipal;
  /** Member token calls only: who a sign-off or an import is recorded as. The token acting for the
   *  member, never the member: `recordApproval` and `importFiles` stamp their principal, and a
   *  sign-off in the member's own name must be one they made. */
  tokenPrincipal?: DocPrincipal;
  /** Agents only: forced onto author/principalKind/principalId of SaveDocBody, AddMarkerBody,
   *  PatchMarkerBody.addReply and DecideSuggestionInput, overriding whatever the request carried. */
  writeStamp?: { author: string; principalKind: "agent"; principalId: string };
  /** Phase 4: recorded as the commit author on rollback / rename / remove / restoreDeleted
   *  (members: memberPrincipal(member); agents: the agent write principal). */
  actingPrincipal?: DocPrincipal;
}
export type DecorateStoreWithPolicy = (store: DocStore, opts: PolicyStoreOptions) => DocStore;
