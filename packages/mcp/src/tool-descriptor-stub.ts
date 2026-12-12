// The capability stub the CLI renders its verb descriptors (and help) from,
// in a module with no runtime imports (#1011): the CLI must not evaluate the
// MCP SDK client and server just to print a verb's arguments. It was the
// local door's stub until #1407 deleted that door; the local-only tools it
// once gated (register_workspace, connect_cloud and watch_reviews) went
// with it.

import type { DocResult, McpSurface } from "./surface.js";

/** Never reached: the CLI reads registrations, it does not run tools. */
const unavailable = async (): Promise<DocResult<never>> => ({
  ok: false,
  error: { code: "server_error" },
});

/**
 * Exported for the CLI's help (#657): `draftmesh <verb> --help` renders tool
 * descriptions without a connection. Rendering them over an empty surface told
 * every user semantic search was "not available on this server".
 */
export function toolDescriptorStub(): McpSurface {
  return {
    listWorkspaces: unavailable,
    resolveDocStore: unavailable,
    principal: () => ({
      principalId: "stub",
      displayName: "stub",
      email: "stub@draftmesh.agent",
      principalKind: "user",
    }),
    // Each of these gates a tool's REGISTRATION, so the CLI's descriptor set
    // is exactly this list. The values only select description wording; the
    // input schemas the CLI parses with do not vary with the surface.
    createWorkspace: unavailable,
    // Phase 4: the OSS server's authority — the caller's role and the
    // workspace's policy — is the wording the CLI's help carries.
    supportsDecideSuggestion: true,
    decideSuggestionGrantedBy: "role-policy",
    whoami: unavailable,
    listPeople: unavailable,
    // Not registration gates: they select the descriptions of search_docs
    // (semantic mode), read_workspace_map (`changedSince`, #246 slice 6b) and
    // describe_doc (a durable map, #246 slice 5). Never called.
    semantic: { search: unavailable },
    workspaceChanges: unavailable,
    workspaceMap: { durable: true, load: async () => null, save: async () => undefined },
    diagnostics: { health: unavailable },
  };
}
