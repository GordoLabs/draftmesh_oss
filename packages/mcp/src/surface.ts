// ---------------------------------------------------------------------------
// McpSurface — the narrow host seam the MCP adapter binds to (AGENT-001).
//
// The adapter must serve BOTH the local daemon (FsDocStore over the working
// tree) and, unchanged, the cloud store in AGENT-004. So it depends on this
// three-method interface plus `DocStore` — never on fs, a workspace registry,
// or any engine internal that bypasses `DocStore`. Every import below is
// `import type`, which makes that reviewable at a glance.
//
// The daemon supplies the implementation at its `/v1/mcp` mount, where the
// existing host gate + `authorize` seam have already run.
// ---------------------------------------------------------------------------

import type {
  Capability,
  CoarseHealthSnapshot,
  HealthSnapshot,
  WorkspaceKind,
  WorkspaceMapFacts,
  WorkspaceSummary,
} from "@draftmesh/contracts";
import type {
  DocOp,
  DocPrincipal,
  DocResult,
  DocStore,
} from "@draftmesh/engine/docs/doc-store";
import type { SemanticSearcher } from "@draftmesh/engine/docs/search";
import type { MayReport } from "@draftmesh/engine/policy/may-report";
import type { Decision } from "@draftmesh/engine/policy/types";
import type { DocTextExtraction } from "@draftmesh/engine/docs/extract";
import type {
  StoredWorkspaceRoot,
  WorkspaceChangesSource,
  WorkspaceMapPassageSource,
  WorkspaceMapStore,
} from "@draftmesh/engine/docs/workspace-map";

export type {
  WorkspaceSummary,
  DocOp,
  DocPrincipal,
  DocResult,
  DocStore,
  SemanticSearcher,
  DocTextExtraction,
  WorkspaceMapPassageSource,
  WorkspaceMapStore,
};
export type { CoarseHealthSnapshot, HealthSnapshot };
export type { StoredWorkspaceRoot, WorkspaceKind, WorkspaceMapFacts };

/**
 * Which authority can open `decide_suggestion` on a door — one arm per door
 * shape that has ever been able to decide. See
 * {@link McpSurface.decideSuggestionGrantedBy}, which is the only consumer that
 * matters: it picks the WORDING, so every switch over this type must be
 * exhaustive.
 */
export type DecideSuggestionAuthority = "document-owner" | "workspace-switch" | "user-opt-in" | "role-policy";

/**
 * Phase 4 (p4-interfaces §7.3): what the caller may do at a path, as the host's
 * policy reports it — a report, never authority — tagged with the workspace it
 * was computed for.
 */
export type McpMayReport = MayReport & { workspaceId: string };

export interface McpSurface {
  /**
   * The workspaces the caller may see — the GET /v1/workspaces body verbatim
   * (a raw `WorkspaceSummary[]`). Result-wrapped rather than bare because the
   * cloud host answers this from an owner-scoped directory that can fail
   * (`unauthorized`/`forbidden`); the local daemon's registry list cannot, and
   * simply wraps `{ ok: true }`.
   */
  listWorkspaces(): Promise<DocResult<WorkspaceSummary[]>>;

  /**
   * Resolve one workspace's store through the host's `DocStoreResolver`.
   *
   * `docPath`/`docOp` are supplied ONLY for document-grained tools
   * (read_doc, read_doc_version, read_history). Workspace-grained tools
   * (list_docs, query_markers) pass neither — that absence is what keeps a
   * document-scoped share grant from reaching them (doc-store.ts, ADR-008 §3).
   * `read_asset` passes either shape, chosen by whether the caller named a
   * citing `docPath` (issue #167): the workspace-grained route rule without
   * one, the document's own grant plus its referenced-asset allow-list with.
   */
  resolveDocStore(
    workspaceId: string,
    ctx: {
      docPath?: string;
      docOp?: DocOp;
      /**
       * Issue #1529: set only by the workspace-map resolve, whose store
       * reaches a past version solely through the skill install facts'
       * strict approval walk. A host forwards it as
       * `DocAccessContext.approvedVersionsRead`, which exempts that store
       * from the owner's history read window.
       */
      approvedVersionsRead?: true;
    }
  ): Promise<DocResult<DocStore>>;

  /** The calling principal, for `query_markers`' `assignedTo: "me"` resolution. */
  principal(): DocPrincipal;

  /**
   * Issue #449: `query_markers`' "me" ALSO names the principal this door
   * stamps on the agent's own writes (`agentIdentity.principalId`, or the
   * declared `agent-<slug>`), as an alias of {@link principal}.
   *
   * Set by the LOCAL daemon door only, where `principal()` is the machine's
   * human (the route caller) while every write the agent makes is stamped
   * with its own agent id — so without the alias, an agent that self-mentions
   * via add_comment and then asks `mentions: "me"` got `[]`. The route
   * caller stays "me" too, so "what is assigned to me" keeps answering what
   * `GET /v1/…/markers?assignedTo=me` answers. The hosted standing and
   * task-scoped doors need nothing: their `principal()` already IS the id
   * they stamp. The OAuth connector door deliberately leaves it off — there
   * "me" is the acting person, not the connector's declared name.
   */
  meIncludesAgentWriteStamp?: boolean;

  /**
   * Create a NAMED, empty workspace — the POST /v1/workspaces create path,
   * answering the same WorkspaceSummary the route does (wire-parity NFR).
   *
   * OPTIONAL and structural, like `diagnostics`: the
   * `create_workspace` tool is registered only when the host supplies this, so
   * a door that cannot create (no cloud creator wired, no settings store to
   * resolve a workspaces directory against) never advertises it, and a
   * hand-crafted `tools/call` naming it is rejected by the protocol layer.
   *
   * The IMPLEMENTATION owns name validation (trim + length bounds, the same
   * authority the /v1 parser applies) — the adapter's schema stays min(1) so
   * the two doors cannot disagree about which names are valid.
   */
  createWorkspace?(input: {
    name: string;
    /** #257 D1: the kind the new workspace is created as; absent = never chosen. */
    kind?: WorkspaceKind;
    /** #257 D4: workspace ids the new one is part of. Every parent must be the caller's own. */
    partOf?: string[];
  }): Promise<DocResult<WorkspaceSummary>>;

  /**
   * The workspace-facts block on the map's ROOT scope (#257 D5): kind, part-of
   * links resolved against this caller's own visible set, and a skill
   * workspace's catalog + validity.
   *
   * A CALLBACK the engine invokes after the sweep — the catalog's name and
   * description are derived BY that sweep — handed the sweep's own root shape
   * and the caller's already-resolved store. Not a registration gate and not
   * structural: absent simply means this door serves a map with no facts
   * block, exactly as it did before #257.
   */
  mapFacts?(input: {
    workspaceId: string;
    root: StoredWorkspaceRoot;
    store: DocStore;
    /**
     * The map scope asked for ('' = root). Issue #1086: called at every
     * scope; below the root only the owner provenance is read.
     */
    scope?: string;
  }): Promise<WorkspaceMapFacts>;

  /**
   * Embedding search for `search_docs` mode "semantic" (SEARCH-001 Phase C).
   *
   * OPTIONAL, and its absence is honest rather than structural: unlike
   * `diagnostics`, the tool stays registered either way — the engine
   * answers mode "semantic" with its verbatim "semantic search is not
   * available" bad_request when this is absent, exactly as the `/v1` search
   * route does on a host that wired no searcher. Present, the tool passes it
   * through as `SearchDeps` with the CALL's workspace id, so a tool result and
   * the route's response body stay the same bytes (the AGENT-001 parity bar).
   */
  semantic?: SemanticSearcher;

  /**
   * Text extraction for binary-format docs (issue #142) — the host's
   * process-wide `{ registry, cache }`, wired by both mounts from the same
   * singleton the /v1 search route reads.
   *
   * OPTIONAL, and like `semantic` its absence is honest rather than
   * structural: `read_doc` on a binary doc then serves the bare #139 metadata
   * envelope, and `search_docs` mode "text" keeps the #139 skip. Present, the
   * tool passes it through `SearchDeps` and serves extracted text on the
   * read_doc envelope — one implementation, both hosts (D5).
   */
  extraction?: DocTextExtraction;

  /**
   * The workspace-map cache (issue #246) behind `read_workspace_map` — the
   * SAME store the host's `/v1` map route reads, so the tool and the route
   * answer from one map. OPTIONAL and honest rather than structural, like
   * `semantic`: the tool is registered either way (the map is computed from
   * the caller's own scoped store), and an absent cache only means every
   * call sweeps afresh.
   */
  workspaceMap?: WorkspaceMapStore;

  /**
   * The semantic index, LOAD-ONLY (issue #246, slice 3) — the same store the
   * host's `semantic` searcher writes, handed to `read_workspace_map` so a
   * weak summary becomes a representative passage wherever the index already
   * holds the document's vectors. OPTIONAL and honest like `workspaceMap`:
   * absent, the map's extraction floor stands. The load-only type is the
   * guarantee that nothing on this surface can save to or build the index.
   */
  embeddingIndex?: WorkspaceMapPassageSource;

  /**
   * Which documents changed since a version (issue #246, slice 6b) — what
   * `read_workspace_map`'s `changedSince` is answered from, the SAME source
   * the host's `/v1` map route reads. OPTIONAL and honest like `semantic`:
   * the parameter stays in the schema on every door (one wire shape), but
   * its description says whether THIS door can serve it, and absent, the
   * engine refuses it as bad_request rather than serving a full map dressed
   * as a delta.
   */
  workspaceChanges?: WorkspaceChangesSource;

  /**
   * `false` on a grant-only door whose resolved stores refuse workspace
   * enumeration (the cloud standing-agent and task-callback doors): the
   * listing tools then never read the host map cache, so `list_workspaces`
   * carries no `docCount`/`entryDoc` and `list_docs` no `title` there. The
   * cache is keyed by workspace id alone and is filled by the OWNER's map
   * reads, so decorating a row an agent sees only because it holds one
   * document grant would hand it workspace-wide facts its grant does not
   * cover (ADR-008 §3: a document-scoped grant never enumerates a
   * workspace). Per DOOR, deliberately — not inferred from a row's `access`,
   * which on the human cloud door means workspace membership whose `list`
   * is allowed. Absent means decorate, as every other door does.
   */
  decorateListings?: false;

  /**
   * `false` on a door that refuses EVERY workspace-grained resolve by
   * construction — the cloud standing-agent door (no agent grant lists a
   * workspace, at any capability: #115's ceiling) and the task-callback door
   * (pinned to one document before any lookup). `resources/list` then
   * advertises no map on that door without asking, because a listed URI
   * must read (issue #280) and asking would be worse than knowing: the
   * standing door's workspace-grained resolve is the AUDITED choke-point
   * gate, so probing it writes one `authz.denied` row per listed workspace
   * into the compliance log on a call that opens nothing. Absent means the
   * listing puts each workspace through the exact resolve the map read
   * applies and advertises it only when that admits — the single-predicate
   * rule, on doors whose resolve is side-effect free. Per DOOR, like
   * `decorateListings`, and for the same reason: it states what the door IS.
   */
  servesWorkspaceMaps?: false;

  /**
   * Issue #707 F15: the PER-WORKSPACE form of `servesWorkspaceMaps`, for a
   * door that serves the workspace-grained reads on some workspaces only —
   * the standing agent door, which opens them where the agent holds a '*'
   * grant and nowhere it holds only document grants. `resources/list` skips
   * a workspace this answers `false` for without probing it, and a
   * workspace-grained tool (list_docs, read_workspace_map, query_markers,
   * search_docs) is refused for it locally with `not_found`, never by the
   * audited resolve (which would write an `authz.denied` row). Absent means
   * every workspace (subject to `servesWorkspaceMaps`).
   */
  servesWorkspaceMap?: (workspaceId: string) => boolean;

  /**
   * Issue #232: tell the host an agent has just READ a pointer document —
   * a `.gdoc`/`.gsheet`/`.gslides` whose prose lives in Google — so the host
   * may refresh and warm the snapshot that `extraction` reads.
   *
   * The seam exists because the extractor is CACHE-ONLY by design (#228): a
   * query never exports, the warmer does, and until this hook the warmer had
   * one caller — the browser's reference view. A daemon no browser talks to
   * therefore never warmed anything, and `read_doc` answered the pointer with
   * `extractionUnavailable` forever. This hook is the agent-side equivalent of
   * a person opening the reference; the host decides what, if anything, to do
   * with it (the local daemon refreshes Drive metadata through its TTL'd cache
   * and enqueues a bounded background export; the cloud host wires nothing).
   *
   * Called by `read_doc` AFTER extraction has answered, whether it hit or
   * missed, and only for pointer formats — never from `search_docs`, whose
   * sweep must stay free of Drive calls. Synchronous, void, and it must not
   * throw: the tool's answer is already decided and is never delayed or
   * failed by it. OPTIONAL: absent, the read is exactly what it was.
   */
  warmExtraction?: (doc: { workspaceId: string; path: string; content: string }) => void;

  /**
   * The door can EVER decide suggestions (ADR-023, issue #309).
   *
   * OPTIONAL and structural, like `diagnostics`: `decide_suggestion`
   * is registered only when the host asserts this, so the OAuth connector and
   * task-scoped sessions never see it in `tools/list` and a hand-crafted
   * `tools/call` naming it is rejected by the protocol layer. THREE surfaces
   * assert it, one per authority in {@link DecideSuggestionAuthority}: the
   * hosted STANDING-agent surface (the one session shape whose own grant can
   * carry the owner-set `allow_decide` flag); since #309, the LOCAL daemon
   * door, whose authority is a per-workspace switch on the device instead of a
   * grant row; and since #310 the hosted OAuth-on-behalf CONNECTOR, whose
   * authority is the acting person's own account opt-in. The task-scoped
   * callback surface asserts nothing and never will.
   *
   * Registration is advertisement, not permission: the host's own seam still
   * refuses `decideSuggestion` where the authority is missing — the hosted
   * store seam (`scopeStoreToAgent`) unless THIS document's grant carries the
   * flag or the acting person's opt-in is on, the local `resolveDocStore`
   * unless THIS workspace's switch is on — so an agent without it gets an
   * honest `forbidden` from a tool it can see.
   */
  supportsDecideSuggestion?: boolean;

  /**
   * WHICH authority grants decide on this door — wording only (issue #309 D2).
   *
   * It picks nothing structural: registration is `supportsDecideSuggestion`
   * and permission is the host's own seam. All this selects is what the
   * instructions and the tool description TELL the agent about where the
   * authority comes from, so a model reading a `forbidden` knows which thing
   * to ask a person for.
   *
   *   - `"document-owner"` (the default, and the hosted standing-agent door):
   *     the owner of a document granted this agent decide on it.
   *   - `"workspace-switch"` (the local daemon door): the person switched on
   *     "Assistants may accept and reject suggestions" for a workspace on this
   *     DraftMesh.
   *   - `"user-opt-in"` (the hosted OAuth-on-behalf connector, issue #310): the
   *     person this session acts for switched on "Assistants connected to my
   *     account may accept and reject suggestions as me" in Settings. Their own
   *     `edit` on the document is still required, and is the choke-point's
   *     check rather than this door's.
   *   - `"role-policy"` (the OSS server door, Phase 4): the caller's role on
   *     this server, and the workspace's policy file, allow deciding — unless a
   *     person is required, which the store answers as `human_required`.
   *
   * Ignored entirely when `supportsDecideSuggestion` is not `true`.
   *
   * EVERY consumer must handle every arm EXHAUSTIVELY (a keyed record, not a
   * two-way ternary). A missed arm does not fail — it silently falls back to
   * the document-owner wording, and the door then lies about where its
   * authority comes from, which is the one thing this field exists to prevent.
   */
  decideSuggestionGrantedBy?: DecideSuggestionAuthority;

  /**
   * The daemon's own diagnostics, read-only (OBS-003).
   *
   * OPTIONAL and structural: a door that cannot serve diagnostics must not
   * merely refuse the tool, it must not ADVERTISE it — `get_health` is
   * registered only when this is present, so a session without it never sees
   * it in `tools/list` and a hand-crafted `tools/call` naming it is rejected
   * by the protocol layer.
   *
   * The implementation decides what the caller may see: the full snapshot, or
   * coarse status (issue #1080).
   */
  diagnostics?: McpDiagnosticsBinding;

  /**
   * Name-resolution roster, supplied by cloud hosts from the same authorized
   * lookup as listPeople. Pass the write's path so a document grant never
   * borrows a workspace roster. Absent locally: unresolved names remain on
   * the marker and are reported honestly. Lookup failure never fails a write.
   */
  mentionables?(workspaceId: string, path?: string): Promise<DocResult<McpMentionableRoster>>;

  /**
   * The people this door can name, authorized and narrowed by the host before
   * projection: the cloud roster, or (#1181) the local daemon's owner and
   * agents.
   */
  listPeople?(input: { workspaceId: string; path?: string; query?: string }): Promise<DocResult<McpPeople>>;

  /**
   * Issue #440: can this credential perform `op` on ANY document it can reach?
   *
   * A registration filter, not a permission: a tool whose descriptor names a
   * `docOp` this answers `false` for is left out of `tools/list` (and so out of
   * the instructions generated from the same list), because the credential
   * can never call it — an agent whose every grant is `suggest` used to be
   * handed `save_doc` and `decide_suggestion` only to be refused on every
   * call. The host's own resolve seam still decides each call.
   *
   * Computed by the HOST from the same rating its choke-point applies
   * (`requiredCapabilityFor`) over the credential's grants, per REQUEST — the
   * hosted door rebuilds its surface for every HTTP request, so a grant raised
   * mid-session is advertised on the next `tools/list` and callable on the
   * next `tools/call`. Synchronous: registration happens at construction.
   *
   * Absent means every op may be reachable (the local door, the OAuth
   * connector, whose authority is a person's), and nothing is filtered.
   */
  reachesDocOp?: (op: DocOp) => boolean;

  /**
   * #1407 Phase 3 (ADR-041 D3): a CLOSED allow-list of tool names this door
   * may ever register, for a posture whose reach is a fixed policy rather than
   * a capability the surface happens to supply. The hosted door's personal
   * API-token posture (d) sets it from a `Record<ToolName, "allow" | "deny">`
   * mirroring the `/v1` token route policy, so a denied tool is absent from
   * `tools/list` (and from the instructions generated from the same rule),
   * and a `tools/call` naming one is an unknown tool.
   *
   * A registration filter like `reachesDocOp`, applied BEFORE the gate checks,
   * and only ever narrowing: a tool it allows still needs its gate's seam.
   * Absent means no fixed policy (every other door).
   */
  allowedTools?: ReadonlySet<string>;

  /**
   * #1407 Phase 3: `true` resolves `read_asset` at WORKSPACE grain even when
   * the call names a `docPath`, as the `/v1` asset route does. The citation
   * check still applies on top. Set by the personal API-token posture, whose
   * reach must equal its `/v1` reach: without it, a token whose reach is one
   * document at `edit` could cite any image in that document and then read it
   * through the document-grain resolve, which `/v1` refuses.
   */
  assetReadsAtWorkspaceGrain?: true;

  /**
   * Issue #440: the seam behind `whoami` — who this credential acts as and
   * which grants it holds, so an agent can learn its scope, and the document
   * paths it may open, WITHOUT being refused first.
   *
   * OPTIONAL and structural: hosted standing/task credentials report their
   * grants; OAuth reports the person it acts for; the local daemon (#1181)
   * reports its owner and the workspaces this door reaches. A door without
   * the binding never lists the tool.
   *
   * Phase 4: a `workspaceId` (and optional `path`) asks the host to add what
   * the caller may do there (`may`). The adapter refuses a `path` without a
   * `workspaceId` before calling this.
   */
  whoami?(input?: { workspaceId?: string; path?: string }): Promise<DocResult<McpWhoami>>;

  /**
   * The seam behind `read_inbox` (specs/agent-inbox-on-mcp-design.md): the
   * scopes THIS credential's inbox sweeps, as the posture STATES them — never
   * probed — plus every other id the host knows the caller by.
   *
   * OPTIONAL and structural: the standing agent, the OAuth connector and the
   * personal API token supply it; a task callback never does (its credential
   * is pinned to one document and its task says what to do there), so it
   * never lists the tool. The tool adds no reach: each scope is still
   * resolved through `resolveDocStore` at the read rung, a refused scope
   * contributes nothing, and only markers tied to the caller are returned.
   */
  inboxScopes?(): Promise<DocResult<McpInboxScopes>>;
}

/**
 * One place `read_inbox` sweeps: a whole workspace (resolved workspace-grained,
 * like `query_markers`), or ONE document (resolved for `read` on that path,
 * like `read_doc`) for a credential that holds only a document grant there.
 */
export interface McpInboxScope {
  workspaceId: string;
  /** Present: read this one document. Absent: sweep the workspace. */
  docPath?: string;
  /**
   * Issue #1086: the owning tenant of a workspace someone else shared with
   * the caller, as the caller's own listing states it. Rows from it carry
   * the tag, so their text is read as the owner's data.
   */
  ownerTenantId?: string;
}

export interface McpInboxScopes {
  scopes: McpInboxScope[];
  /**
   * Every OTHER id the HOST knows the caller (`principal()`) by — a person's
   * principal row id beside the WorkOS id, an agent's registry id beside its
   * principal id. Host-vouched; it widens "addressed to me", never reach.
   */
  aliases?: readonly string[];
}

/** What `whoami` answers (issue #440). */
export interface McpWhoami {
  /** The registered or declared assistant identity stamped on this session's writes. */
  principal: { principalId: string; displayName: string; kind: "agent" };
  /**
   * Registered standing grant, OAuth acting-user authority, (#1181) a session
   * on the person's own local daemon, or a personal / agent API token.
   */
  credential: "standing" | "oauth" | "local" | "api_token";
  /**
   * OAuth's, the local daemon's and a personal API token's authority belongs
   * to this person, rather than to agent grants.
   */
  onBehalfOf?: { principalId: string; displayName: string; kind: "user" };
  /**
   * #1407 Phase 3: present on a personal API token (`credential: "api_token"`)
   * — the token's name, its workspace binding (null: every workspace the
   * person reaches), its capability ceiling, its expiry (ISO-8601) and, for a
   * token bound to a personal agent, that agent's name.
   */
  apiToken?: {
    name: string;
    workspaceId: string | null;
    capability: Capability;
    expiresAt: string;
    agentName?: string;
  };
  scope?: "acting-user";
  /**
   * Every grant this credential can use, most specific first. A `docPath` of
   * `"*"` is a workspace-level grant: it reaches every document in that
   * workspace BY PATH, but no agent grant lists or searches a workspace.
   *
   * Issue #1583: on a person credential (`oauth`, `api_token`) these are the
   * person's whole-workspace (`"*"`) reach in each workspace SHARED with them,
   * at the level a save or read there is actually decided at (a whole-workspace
   * grant's level, or `view` where a document grant elsewhere lets them read
   * the rest), after the token's ceiling and binding. Such a person may also
   * list and search those workspaces. Workspaces they own are not listed, and
   * neither are single shared documents.
   */
  grants: McpWhoamiGrant[];
  /** Attribution only: the member this agent works for. */
  worksFor?: { principalId: string; displayName: string };
  /** Present when the call named a workspace: what the caller may do there. */
  may?: McpMayReport;
  /** One-paragraph guidance for the calling model. */
  note: string;
}

export interface McpWhoamiGrant {
  workspaceId: string;
  docPath: string;
  /** The EFFECTIVE capability on that path, after the direct/group ladder. */
  capability: Capability;
  /** True when this document's owner let the agent accept and reject suggestions. */
  decide: boolean;
  /** The group the grant reaches the agent through, when it is not a direct grant. */
  viaGroup?: string;
}

export interface McpPeople {
  people: {
    name: string;
    kind: "user" | "agent" | "group";
    principalId?: string;
    groupId?: string;
    canDecide: boolean | null;
    signOff: "allowed" | "when_asked" | "denied" | "unknown";
    /** Phase 4: the person's role on this server, when the host knows it. */
    role?: string;
    /** Phase 4: their decisions at the asked path, from the workspace's policy. */
    may?: { decide: Decision; answer: Decision; approve: Decision };
  }[];
  /** Phase 4: what the CALLER may do at the asked path. */
  caller?: McpMayReport;
  partial?: true;
  /** Why the roster is partial, when the host can say (#1181: a cloud-bound local folder). */
  note?: string;
}

/**
 * The roster shape the adapter needs — people and workspace-reaching agents,
 * each a display name plus a principal id. Groups are deliberately absent: a
 * group ref carries its own groupId and is never name-resolved.
 *
 * There is no email FIELD here, and `mentionables` answers none. But note what
 * that does and does not promise: `provisionPrincipal` falls back name → email
 * → WorkOS id, so a person whose identity provider never supplied a name has
 * their ADDRESS as their display, and that address arrives here as `name` —
 * the same label already carried by their marker bylines. Resolution therefore
 * stamps it into the ref it writes. That is exactly what the desktop picker
 * does with the same roster; whoever wires this seam should decide, with the
 * gate, whether an agent may read those labels at all (see `mentionables`).
 */
export interface McpMentionableRoster {
  people: readonly { name: string; principalId: string }[];
  agents?: readonly { name: string; principalId: string }[];
}

/**
 * The read half of the diagnostics surface, as a tool session sees it. Shapes
 * come from `@draftmesh/contracts` — the same authority the `/v1` routes
 * answer with, so a tool result and a route body are the same bytes.
 */
export interface McpDiagnosticsBinding {
  /**
   * `HealthSnapshot` on a door that may see everything; `CoarseHealthSnapshot`
   * on the hosted door, where in-flight operations and memory figures belong to
   * no single tenant.
   */
  health(): Promise<DocResult<HealthSnapshot | CoarseHealthSnapshot>>;
}
