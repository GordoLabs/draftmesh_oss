// A fake McpSurface: the adapter is under test, not any DocStore
// implementation, so every method is a recorded stub over fixed values.

import type {
  AddMarkerBody,
  ApprovalBody,
  BinaryReadResult,
  DocError,
  RenameBody,
  DocPageQuery,
  DocPrincipal,
  DocResult,
  DocStore,
  MarkersQueryParams,
  PatchMarkerBody,
  ReadResult,
  SaveDocBody,
  VersionContentResult,
} from "@draftmesh/engine/docs/doc-store";
import type {
  Capability,
  DocListPage,
  ForbiddenReason,
  WorkspaceKind,
  WorkspaceMapFacts,
  WorkspaceSummary,
} from "@draftmesh/contracts";
import { isSafeStoredPath, isSyncableAssetPath } from "@draftmesh/contracts";
import type { SemanticSearcher } from "@draftmesh/engine/docs/search";
import type { DocTextExtraction } from "@draftmesh/engine/docs/extract";
import type {
  StoredWorkspaceRoot,
  WorkspaceChangesSource,
  WorkspaceMapPassageSource,
  WorkspaceMapStore,
} from "@draftmesh/engine/docs/workspace-map";
import { binaryContentHash } from "@draftmesh/engine/docs/content-hash";
import type { VersionHistoryPage } from "@draftmesh/engine/history/version-history";
import type { McpInboxScope, McpInboxScopes, McpMentionableRoster, McpSurface } from "../src/surface.js";

export const WS_ID = "01J0WORKSPACE0000000000000";

export const WORKSPACES: WorkspaceSummary[] = [
  {
    ws: WS_ID,
    path: "/Users/maya/notes",
    state: "local_only",
    syncEnabled: false,
    availability: "available",
    preexistingGitDetected: false,
    kind: null,
    writesNotice: "DraftMesh writes nothing into this folder except your documents.",
  },
];

export const DOC_LIST_PAGE: DocListPage = {
  docs: [{ path: "spec.md", byteSize: 42, modifiedAt: "2026-07-25T00:00:00.000Z" }],
  nextCursor: "cursor-2",
};

export const READ_RESULT: ReadResult = {
  encoding: "text",
  path: "spec.md",
  content: "# Spec\n",
  markers: [],
  degradedCount: 0,
  duplicateIdCount: 0,
  versionId: "v-1",
  contentHash: "hash-1",
};

export const VERSION_RESULT: VersionContentResult = { encoding: "text", content: "# Spec (old)\n" };

export const HISTORY_PAGE: VersionHistoryPage = {
  items: [
    { versionId: "v-1", when: "2 hours ago", whatChanged: "Edited", principal: "Maya" },
  ],
  hasMore: true,
  nextCursor: "cursor-h2",
};

export const PRINCIPAL: DocPrincipal = {
  principalId: "p-maya",
  displayName: "Maya",
  email: null,
  principalKind: "user",
};

/** What the surface answers a successful create_workspace with. */
export const CREATED_WORKSPACE: WorkspaceSummary = {
  ws: "01J0NEWWORKSPACE000000000",
  path: "/Users/maya/DraftMesh/Meeting Notes",
  state: "local_only",
  syncEnabled: false,
  availability: "available",
  preexistingGitDetected: false,
  kind: null,
  writesNotice: "DraftMesh writes nothing into this folder except your documents.",
};

export interface ResolveCall {
  workspaceId: string;
  ctx: { docPath?: string; docOp?: string; approvedVersionsRead?: true };
}

export interface FakeSurface extends McpSurface {
  readonly resolveCalls: ResolveCall[];
  readonly listQueries: DocPageQuery[];
  readonly historyQueries: { path: string; query: DocPageQuery }[];
  readonly markerQueries: { query: MarkersQueryParams; principal: DocPrincipal }[];
  readonly addMarkerCalls: { path: string; input: AddMarkerBody; principal: DocPrincipal }[];
  readonly patchMarkerCalls: {
    path: string;
    markerId: string;
    input: PatchMarkerBody;
    principal: DocPrincipal;
  }[];
  readonly saveCalls: { path: string; body: SaveDocBody; principal: DocPrincipal }[];
  /** ADR-023: every decide_suggestion call, when the door capability was supplied. */
  readonly decideCalls: {
    path: string;
    markerId: string;
    input: { baseVersionId: string; action: "accept" | "reject" };
    principal: DocPrincipal;
  }[];
  /** Every create_workspace call, when the capability was supplied. */
  readonly createWorkspaceCalls: { name: string; kind?: WorkspaceKind; partOf?: string[] }[];
  /** #257 D5: every root shape the map handed the facts builder, when one was supplied. */
  readonly mapFactsCalls: { workspaceId: string; root: StoredWorkspaceRoot; scope?: string }[];
  /** Issue #167: every readAssetBytes path the store was asked for, when it has the door. */
  readonly readAssetCalls: string[];
  /** Issue #106: every workspace id the roster seam was asked for, when wired. */
  readonly mentionablesCalls: string[];
  /**
   * Issue #232: every warmExtraction call, when the hook was requested. Always
   * present (an empty array is the honest answer for a host that has no hook),
   * so a "never warms" assertion reads the same either way.
   */
  readonly warmCalls: { workspaceId: string; path: string; content: string }[];
  /** Issue #246: every path the store's read() was asked for — the map sweep's read spy. */
  readonly reads: string[];
  /** Phase 4: the decision-tool store calls, when `decisions` was supplied. */
  readonly approvalCalls: { path: string; input: ApprovalBody; principal: DocPrincipal }[];
  readonly renameCalls: RenameBody[];
  readonly removeCalls: { path: string; baseVersionId: string }[];
  readonly rollbackCalls: { path: string; versionId: string }[];
}

/**
 * Phase 4: script the store behind approve_doc, rename_doc, delete_doc and
 * rollback_doc. Absent, those store methods throw (so a test that never
 * supplied it proves the tools never reach them).
 */
export interface FakeDecisionOptions {
  /** Every decision call fails with this (e.g. a `human_required` refusal). */
  error?: DocError;
  /** The `approvals` recordApproval answers with (the stamped decision marker included). */
  approvals?: import("@draftmesh/contracts").Annotation[];
  /** The markers a re-read answers with, when `approvals` lacks the stamp. */
  rereadMarkers?: import("@draftmesh/contracts").Annotation[];
  /** `false`: the store has no `remove` (feature_unavailable). */
  remove?: false;
}

export interface FakeSurfaceOptions {
  /** When set, every resolveDocStore fails with this error instead. */
  resolveError?: DocResult<DocStore> & { ok: false };
  /**
   * Issue #280: when set, every resolveDocStore THROWS instead of answering —
   * a misbehaving host (a DB error under the choke-point), which the adapter
   * must never forward as a raw message.
   */
  resolveThrows?: boolean;
  /**
   * Issue #280: declare the door serves no workspace map, as the hosted
   * standing-agent and task doors do — `resources/list` must then advertise
   * nothing WITHOUT probing `resolveDocStore` (the probe is what would write
   * an audit row per workspace on the real door).
   */
  servesWorkspaceMaps?: false;
  /** When set, the store's read() fails with this error. */
  readError?: { ok: false; error: { code: "payload_too_large"; limitMb?: number; detail?: string } };
  /**
   * Issue #139: when set, read()/readVersion() of THIS result's path answer
   * the binary arm of the union — how the adapter's bounded-metadata
   * envelopes are exercised without a real store.
   */
  binaryRead?: BinaryReadResult;
  /** When set, listWorkspaces fails with this error. */
  listWorkspacesError?: { ok: false; error: { code: "unauthorized" } };
  /**
   * When set, listWorkspaces THROWS this host-internal message instead of
   * answering — a cloud host whose database pool refuses a connection. The
   * adapter must answer the shared envelope and never forward the text.
   */
  listWorkspacesThrows?: string;
  /**
   * Issue #944 D2: names the store itself reports unresolved on every
   * addMarker/patchMarker result — a local store that stored the device's own
   * identity name-only in a cloud-bound workspace with no credential.
   */
  storeUnresolved?: { name: string }[];
  /** When set, the store's save() fails with this error (staleness scenarios). */
  saveError?: { ok: false; error: { code: "precondition_failed" } };
  /** Issue #1295: when set, the store's save() reports these markers re-anchored. */
  saveReanchored?: { markerId: string; type: "comment" | "question"; from: string; to: string }[];
  /** Issue #741 D12: when set, the store's save() reports these sign-offs out of date. */
  saveOutdated?: { name: string; decision: "approved" | "changes_requested" }[];
  /**
   * Issue #290: when set, the store's patchMarker() fails with this error —
   * how the close-right refusal (`forbidden` / `not_addressee`) the pinned
   * store raises is exercised through the adapter without a real store.
   */
  patchMarkerError?: {
    ok: false;
    error: {
      code: "forbidden";
      reason?: ForbiddenReason;
      capability?: Capability;
      required?: Capability;
    };
  };
  /**
   * The `read_inbox` seam (specs/agent-inbox-on-mcp-design.md) is PRESENT by
   * default: every real posture but a task callback states
   * its inbox scopes, and the base tool list (MCP_TOOL_NAMES) includes the
   * tool. `false` removes it, as a task-callback door does.
   */
  inbox?: false | { scopes?: McpInboxScope[]; aliases?: string[]; error?: DocResult<McpInboxScopes> & { ok: false } };
  /**
   * A path -> content corpus for `search_docs`, which drives the store's OWN
   * list()/read() across every page. The default DOC_LIST_PAGE carries a
   * non-null `nextCursor` FOREVER (it is a fixed value, and `list_docs`'
   * paging test asserts it), so a search sweep over the default fake would
   * never terminate. Supplying a corpus swaps in a terminating single page
   * whose reads are path-aware. A Uint8Array value reads as the BINARY arm of
   * the union (issue #142) — how the extraction-backed text sweep is exercised
   * without a real store.
   */
  searchCorpus?: Record<string, string | Uint8Array>;
  /**
   * SEARCH-001 Phase C: give the surface a semantic searcher, as a host that
   * wired one does. Its absence is what makes mode "semantic" serve the
   * engine's honest bad_request.
   */
  semantic?: SemanticSearcher;
  /**
   * Issue #142: give the surface the extraction seam, as a host that wired the
   * process singleton does. Its absence is what keeps read_doc on the bare
   * #139 metadata envelope.
   */
  extraction?: DocTextExtraction;
  /**
   * Issue #246: give the surface a workspace-map cache, as a host that wired
   * one does. Its absence is honest (the tool sweeps uncached), so a test
   * that asserts reuse must supply it.
   */
  workspaceMap?: WorkspaceMapStore;
  /**
   * Issue #246, slice 3: give the surface a load-only semantic index, as a
   * host that wired its searcher's store does. Absent, the map's extraction
   * floor stands, so a test that asserts a passage must supply it.
   */
  embeddingIndex?: WorkspaceMapPassageSource;
  /**
   * Issue #246, slice 6b: give the surface a change source, as the local
   * daemon does. Its absence is what makes `changedSince` serve the engine's
   * honest bad_request, and what the tool description reports.
   */
  workspaceChanges?: WorkspaceChangesSource;
  /**
   * Give the surface the workspace-creation capability, as a host that can
   * create workspaces does. Its presence is what registers `create_workspace`.
   */
  createWorkspace?: { error?: DocResult<WorkspaceSummary> & { ok: false } };
  /**
   * #257 D5: give the surface the map's facts builder, as both daemon doors
   * do. Absent, the map carries no facts block — exactly as it did before
   * #257 — which is what makes the presence assertions meaningful.
   */
  mapFacts?: WorkspaceMapFacts;
  /**
   * ADR-023: assert the door capability the hosted standing-agent surface
   * asserts. Its presence is what registers `decide_suggestion` — and gives
   * the store a working decideSuggestion, since the tool may now reach it.
   * `error` simulates the seam refusal an unflagged grant produces.
   */
  supportsDecide?: {
    error?: DocResult<{ versionId: string; content: string }> & { ok: false };
    /** Issue #741 D12: the sign-offs the store reports this Accept staled. */
    outdated?: { name: string; decision: "approved" | "changes_requested" }[];
  };
  /**
   * Issue #167: path -> bytes the store's `readAssetBytes` answers. Its
   * PRESENCE is what gives the store the asset door at all — when absent the
   * store has no `readAssetBytes`, which is the "store without the door" case
   * the adapter must answer `not_found` for. Paths outside the map are
   * `not_found`; non-asset / unsafe paths are refused the way every real
   * store refuses them, so a test can prove the adapter's own pre-gate ran
   * FIRST (no resolve call) rather than relying on this echo of it.
   */
  assetBytes?: Record<string, Uint8Array>;
  /** When set (with `assetBytes`), every readAssetBytes fails with this error. */
  assetReadError?: { ok: false; error: { code: "payload_too_large"; limitMb?: number } };
  /**
   * Issue #106: give the surface the mentionable roster seam, as a host that
   * wired one would. Its ABSENCE is the shipped posture (no host wires it
   * today), where a name-only ref is simply reported unresolved. `error`
   * simulates a failing roster, which must degrade to "no resolution" rather
   * than failing the write.
   */
  mentionables?: {
    roster?: McpMentionableRoster;
    error?: DocResult<McpMentionableRoster> & { ok: false };
    throws?: boolean;
  };
  /**
   * Issue #232: give the surface the snapshot-warm hook, as the local daemon
   * does when it has a Google snapshot warmer. Its PRESENCE is what puts
   * `warmExtraction` on the surface at all — so a "never warms" test must
   * supply it, or it would pass for the trivial reason that no hook exists.
   * `throws` simulates a misbehaving host: the contract says the hook must not
   * throw, and the adapter must survive one that does anyway.
   */
  warmExtraction?: { throws?: boolean; onCall?: () => void };
  /** Phase 4: script the decision tools' store calls. */
  decisions?: FakeDecisionOptions;
}

export function createFakeSurface(options: FakeSurfaceOptions = {}): FakeSurface {
  const resolveCalls: ResolveCall[] = [];
  const listQueries: DocPageQuery[] = [];
  const historyQueries: { path: string; query: DocPageQuery }[] = [];
  const markerQueries: { query: MarkersQueryParams; principal: DocPrincipal }[] = [];
  const addMarkerCalls: { path: string; input: AddMarkerBody; principal: DocPrincipal }[] = [];
  const patchMarkerCalls: {
    path: string;
    markerId: string;
    input: PatchMarkerBody;
    principal: DocPrincipal;
  }[] = [];
  const saveCalls: { path: string; body: SaveDocBody; principal: DocPrincipal }[] = [];
  const decideCalls: {
    path: string;
    markerId: string;
    input: { baseVersionId: string; action: "accept" | "reject" };
    principal: DocPrincipal;
  }[] = [];
  const createWorkspaceCalls: { name: string; kind?: WorkspaceKind; partOf?: string[] }[] = [];
  const mapFactsCalls: { workspaceId: string; root: StoredWorkspaceRoot; scope?: string }[] = [];
  const readAssetCalls: string[] = [];
  const mentionablesCalls: string[] = [];
  const warmCalls: { workspaceId: string; path: string; content: string }[] = [];
  const reads: string[] = [];
  const approvalCalls: { path: string; input: ApprovalBody; principal: DocPrincipal }[] = [];
  const renameCalls: RenameBody[] = [];
  const removeCalls: { path: string; baseVersionId: string }[] = [];
  const rollbackCalls: { path: string; versionId: string }[] = [];
  const decisions = options.decisions;

  // Store operations a test did not script stay unimplemented and throwing:
  // a loud throw here is how the suite would know a tool reached one. Phase 4's
  // decision tools reach recordApproval / rename / remove / rollback only when
  // `decisions` scripts them.
  const notImplemented = (): never => {
    throw new Error("unscripted store operation reached the MCP fake");
  };

  const readOnly: Pick<
    DocStore,
    "list" | "read" | "readVersion" | "history" | "queryMarkers"
  > = {
    list: async (query) => {
      listQueries.push(query);
      if (options.searchCorpus) {
        return {
          ok: true,
          value: {
            docs: Object.keys(options.searchCorpus).map((path) => ({
              path,
              byteSize: (options.searchCorpus as Record<string, string>)[path]!.length,
              modifiedAt: "2026-07-25T00:00:00.000Z",
            })),
            nextCursor: null,
          },
        };
      }
      // Paging TERMINATES: the fixed page advertises `cursor-2`, and asking for
      // that cursor is the last page. Returning a non-null nextCursor forever
      // would hang (and then OOM) any caller that pages to exhaustion, which
      // search_docs' sweep does.
      if (query.cursor === DOC_LIST_PAGE.nextCursor) {
        return { ok: true, value: { docs: DOC_LIST_PAGE.docs, nextCursor: null } };
      }
      return { ok: true, value: DOC_LIST_PAGE };
    },
    read: async (path) => {
      reads.push(path);
      if (options.readError) return options.readError as DocResult<ReadResult>;
      if (decisions?.rereadMarkers !== undefined) {
        return { ok: true, value: { ...READ_RESULT, path, markers: decisions.rereadMarkers } };
      }
      if (options.binaryRead !== undefined && path === options.binaryRead.path) {
        return { ok: true, value: options.binaryRead };
      }
      if (options.searchCorpus) {
        const content = options.searchCorpus[path];
        if (content === undefined) return { ok: false, error: { code: "not_found" } };
        if (content instanceof Uint8Array) {
          return {
            ok: true,
            value: {
              encoding: "binary",
              path,
              bytes: content,
              byteSize: content.byteLength,
              versionId: "v-bin",
              contentHash: binaryContentHash(content),
            },
          };
        }
        return { ok: true, value: { ...READ_RESULT, path, content } };
      }
      return { ok: true, value: READ_RESULT };
    },
    readVersion: async (path) => {
      if (options.binaryRead !== undefined && path === options.binaryRead.path) {
        return { ok: true, value: { encoding: "binary", bytes: options.binaryRead.bytes } };
      }
      return { ok: true, value: VERSION_RESULT };
    },
    history: async (path, query) => {
      historyQueries.push({ path, query });
      return { ok: true, value: HISTORY_PAGE };
    },
    queryMarkers: async (query, principal) => {
      markerQueries.push({ query, principal });
      return { ok: true, value: { items: [{ docPath: "spec.md", marker: MARKER }] } };
    },
  };

  const store: DocStore = {
    ...readOnly,
    save: async (path, body, principal) => {
      saveCalls.push({ path, body, principal });
      if (options.saveError) return options.saveError;
      return {
        ok: true,
        value: {
          versionId: "v-2",
          ...(options.saveReanchored !== undefined ? { reanchoredMarkers: options.saveReanchored } : {}),
          ...(options.saveOutdated !== undefined ? { outdated: options.saveOutdated } : {}),
        },
      };
    },
    addMarker: async (path, input, principal) => {
      addMarkerCalls.push({ path, input, principal });
      return {
        ok: true,
        value: {
          marker: MARKER,
          versionId: "v-2",
          ...(options.storeUnresolved !== undefined ? { unresolvedMentions: options.storeUnresolved } : {}),
        },
      };
    },
    patchMarker: async (path, markerId, input, principal) => {
      patchMarkerCalls.push({ path, markerId, input, principal });
      if (options.patchMarkerError) return options.patchMarkerError;
      return {
        ok: true,
        value: {
          marker: MARKER,
          versionId: "v-2",
          ...(options.storeUnresolved !== undefined ? { unresolvedMentions: options.storeUnresolved } : {}),
        },
      };
    },
    rollback:
      decisions === undefined
        ? notImplemented
        : async (path, versionId) => {
            rollbackCalls.push({ path, versionId });
            if (decisions.error !== undefined) return { ok: false, error: decisions.error };
            return { ok: true, value: { kind: "noop" } };
          },
    // Reachable ONLY on a door that asserts the decide capability (ADR-023);
    // everywhere else the loud throw keeps the human-only invariant testable.
    decideSuggestion:
      options.supportsDecide === undefined
        ? notImplemented
        : async (path, markerId, input, principal) => {
            decideCalls.push({ path, markerId, input, principal });
            return (
              options.supportsDecide!.error ?? {
                ok: true,
                value: {
                  versionId: "v-2",
                  content: "# Spec\n",
                  ...(options.supportsDecide!.outdated !== undefined ? { outdated: options.supportsDecide!.outdated } : {}),
                },
              }
            );
          },
    recordApproval:
      decisions === undefined
        ? notImplemented
        : async (path, input, principal) => {
            approvalCalls.push({ path, input, principal });
            if (decisions.error !== undefined) return { ok: false, error: decisions.error };
            return {
              ok: true,
              value: {
                versionId: "v-ap",
                approvals: decisions.approvals ?? [],
                markerId: "ap-1",
                markerPrincipalId: "",
                contentHash: "hash-ap",
                resolvedRequestIds: ["r-1"],
              },
            };
          },
    rename:
      decisions === undefined
        ? notImplemented
        : async (input) => {
            renameCalls.push(input);
            if (decisions.error !== undefined) return { ok: false, error: decisions.error };
            return { ok: true, value: { versionId: "v-rn", updated: ["index.md"], skipped: [] } };
          },
    ...(decisions === undefined || decisions.remove === false
      ? {}
      : {
          remove: async (path: string, baseVersionId: string) => {
            removeCalls.push({ path, baseVersionId });
            if (decisions.error !== undefined) return { ok: false as const, error: decisions.error };
            return { ok: true as const, value: { versionId: "v-del", lastVersionId: baseVersionId } };
          },
        }),
    // The asset door exists ONLY when fixture bytes were supplied — see
    // FakeSurfaceOptions.assetBytes. Spread rather than `readAssetBytes:
    // undefined`, because the adapter's honest-absence check is `=== undefined`
    // on an OPTIONAL method and a present-but-undefined key would pass that
    // check for the wrong reason.
    ...(options.assetBytes === undefined
      ? {}
      : {
          readAssetBytes: async (path: string) => {
            readAssetCalls.push(path);
            if (!isSyncableAssetPath(path) || !isSafeStoredPath(path)) {
              return { ok: false as const, error: { code: "not_found" as const } };
            }
            if (options.assetReadError) return options.assetReadError;
            const bytes = options.assetBytes![path];
            if (bytes === undefined) {
              return { ok: false as const, error: { code: "not_found" as const } };
            }
            return { ok: true as const, value: { bytes } };
          },
        }),
  };

  return {
    resolveCalls,
    listQueries,
    historyQueries,
    markerQueries,
    addMarkerCalls,
    patchMarkerCalls,
    saveCalls,
    decideCalls,
    listWorkspaces: async () => {
      if (options.listWorkspacesThrows !== undefined) throw new Error(options.listWorkspacesThrows);
      if (options.listWorkspacesError) {
        return options.listWorkspacesError as DocResult<WorkspaceSummary[]>;
      }
      return { ok: true, value: WORKSPACES };
    },
    resolveDocStore: async (workspaceId, ctx) => {
      resolveCalls.push({ workspaceId, ctx });
      if (options.resolveThrows === true) throw new Error("resolver exploded: secret detail");
      if (options.resolveError) return options.resolveError;
      if (workspaceId !== WS_ID) return { ok: false, error: { code: "not_found" } };
      return { ok: true, value: store };
    },
    principal: () => PRINCIPAL,
    createWorkspaceCalls,
    mapFactsCalls,
    readAssetCalls,
    mentionablesCalls,
    warmCalls,
    reads,
    approvalCalls,
    renameCalls,
    removeCalls,
    rollbackCalls,
    ...(options.inbox === false
      ? {}
      : {
          inboxScopes: async (): Promise<DocResult<McpInboxScopes>> => {
            const option = options.inbox;
            if (option !== undefined && option !== false && option.error !== undefined) return option.error;
            const scopes = option !== undefined && option !== false && option.scopes !== undefined ? option.scopes : [{ workspaceId: WS_ID }];
            const aliases = option !== undefined && option !== false ? option.aliases : undefined;
            return { ok: true, value: { scopes, ...(aliases !== undefined ? { aliases } : {}) } };
          },
        }),
    ...(options.createWorkspace === undefined
      ? {}
      : {
          createWorkspace: async (input: {
            name: string;
            kind?: WorkspaceKind;
            partOf?: string[];
          }) => {
            createWorkspaceCalls.push(input);
            return (
              options.createWorkspace!.error ?? {
                ok: true as const,
                value: {
                  ...CREATED_WORKSPACE,
                  ...(input.kind !== undefined ? { kind: input.kind } : {}),
                },
              }
            );
          },
        }),
    ...(options.mapFacts === undefined
      ? {}
      : {
          mapFacts: async (input: { workspaceId: string; root: StoredWorkspaceRoot; scope?: string }) => {
            mapFactsCalls.push({
              workspaceId: input.workspaceId,
              root: input.root,
              ...(input.scope !== undefined ? { scope: input.scope } : {}),
            });
            return options.mapFacts!;
          },
        }),
    ...(options.semantic !== undefined ? { semantic: options.semantic } : {}),
    ...(options.extraction !== undefined ? { extraction: options.extraction } : {}),
    ...(options.workspaceMap !== undefined ? { workspaceMap: options.workspaceMap } : {}),
    ...(options.embeddingIndex !== undefined ? { embeddingIndex: options.embeddingIndex } : {}),
    ...(options.workspaceChanges !== undefined ? { workspaceChanges: options.workspaceChanges } : {}),
    ...(options.supportsDecide !== undefined ? { supportsDecideSuggestion: true } : {}),
    ...(options.servesWorkspaceMaps === false ? { servesWorkspaceMaps: false as const } : {}),
    ...(options.warmExtraction === undefined
      ? {}
      : {
          warmExtraction: (doc: { workspaceId: string; path: string; content: string }): void => {
            warmCalls.push(doc);
            options.warmExtraction!.onCall?.();
            if (options.warmExtraction!.throws === true) throw new Error("warmer exploded");
          },
        }),
    ...(options.mentionables === undefined
      ? {}
      : {
          mentionables: async (workspaceId: string): Promise<DocResult<McpMentionableRoster>> => {
            mentionablesCalls.push(workspaceId);
            if (options.mentionables!.throws === true) throw new Error("roster exploded");
            return (
              options.mentionables!.error ?? {
                ok: true,
                value: options.mentionables!.roster ?? { people: [], agents: [] },
              }
            );
          },
        }),
  };
}

export const MARKER = {
  id: "m-1",
  type: "comment",
  status: "open",
  author: "Maya",
  createdAt: "2026-07-25T00:00:00.000Z",
  anchor: { quote: "Spec", spliceByteOffset: 2 },
  payload: { text: "why?" },
} as unknown as import("@draftmesh/contracts").Annotation;
