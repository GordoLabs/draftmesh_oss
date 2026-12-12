// The hosted door's tool surfaces, for the tests that pin what an agent is
// told at `initialize` and `tools/list` (#1407). The local daemon door these
// tests once pinned through the stdio shim's generated snapshot is gone; the
// hosted door (apps/daemon/src/cloud/agent-mcp.ts) is the only door left, and
// it builds one of three surfaces per credential.
//
// Each is represented with the same tool-affecting helpers
// compose-cloud-host.ts supplies today. Extraction and embedding-index helpers
// cannot affect tools/list or the instructions and are intentionally omitted.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ResourceTemplate, Tool } from "@modelcontextprotocol/sdk/types.js";
import { createDraftmeshMcpServer } from "../../src/server.js";
import type { McpServerOptions } from "../../src/server.js";
import type { DocResult, McpSurface } from "../../src/surface.js";
import { createFakeSurface, type FakeSurfaceOptions } from "../fake-surface.js";

const unavailable = async (): Promise<DocResult<never>> => ({
  ok: false,
  error: { code: "server_error" },
});

const semantic = { search: unavailable };
const diagnostics = { health: unavailable };
const durableWorkspaceMap = {
  durable: true,
  load: async () => null,
  save: async () => undefined,
};

/**
 * A registered agent's standing credential, at its WIDEST: a `'*'` edit grant
 * on a workspace (issue #707 D4: it lists, maps and searches that workspace,
 * so the four workspace-grained tools are listed) plus an edit grant with the
 * owner's decide flag on a document. Measured through the real hosted door
 * (round-3 review of read_inbox): that agent lists 26 tools; a fixture that
 * stated `servesWorkspaceMaps: false` modelled a document-grant-only agent
 * and under-counted the posture by about 2,160 B.
 */
export function standingAgentSurface(): McpSurface {
  return Object.assign(
    createFakeSurface({ supportsDecide: {} }),
    {
      decideSuggestionGrantedBy: "document-owner" as const,
      // A '*' grant in this workspace: the workspace-grained reads open here.
      servesWorkspaceMap: () => true,
      // Issue #440: both registered-agent postures serve `whoami`. No
      // `reachesDocOp` here — the budget is pinned at the WIDEST list a
      // standing credential can see.
      whoami: unavailable,
      listPeople: unavailable,
      diagnostics,
      semantic,
      workspaceMap: durableWorkspaceMap,
    },
  );
}

/**
 * A standing credential holding only DOCUMENT grants (an edit grant with the
 * owner's decide flag), the narrower real posture: no '*' rung, so no
 * workspace-grained tool is listed. Measured through the hosted door at the
 * same 11,998 B as this fixture (round-3 review of read_inbox).
 */
export function standingAgentDocumentGrantsSurface(): McpSurface {
  return Object.assign(standingAgentSurface(), { servesWorkspaceMap: undefined, servesWorkspaceMaps: false as const });
}

/**
 * A task-scoped callback credential, at its widest: a task at `edit` (an
 * agent holding an edit grant on the document), without the task-only
 * `complete_task` tool, which is gone.
 */
export function taskCallbackSurface(): McpSurface {
  // The inbox is not a task's: its credential is pinned to one document.
  const fakeOptions: FakeSurfaceOptions = { inbox: false };
  return Object.assign(
    createFakeSurface(fakeOptions),
    {
      servesWorkspaceMaps: false as const,
      whoami: unavailable,
      listPeople: unavailable,
      semantic,
      workspaceMap: durableWorkspaceMap,
    },
  );
}

/** The OAuth-on-behalf connector: the person's own authority, the widest hosted list. */
export function oauthConnectorSurface(): McpSurface {
  return Object.assign(
    createFakeSurface({ createWorkspace: {}, supportsDecide: {} }),
    {
      decideSuggestionGrantedBy: "user-opt-in" as const,
      whoami: unavailable,
      listPeople: unavailable,
      diagnostics,
      semantic,
      workspaceMap: durableWorkspaceMap,
    },
  );
}

/** The surfaces cloud/agent-mcp.ts builds, by posture (the standing agent at both of its real widths). */
export function hostedSurfaces(): Record<string, McpSurface> {
  return {
    "standing agent": standingAgentSurface(),
    "standing agent, document grants": standingAgentDocumentGrantsSurface(),
    "task callback": taskCallbackSurface(),
    "OAuth connector": oauthConnectorSurface(),
  };
}

export interface HostedSurfaceSnapshot {
  instructions: string | undefined;
  tools: Tool[];
  resourceTemplates: ResourceTemplate[];
}

/**
 * What a client is told at `initialize` and by `tools/list` /
 * `resources/templates/list`, asked of a real server over an in-memory pair.
 * `uiBaseUrl` defaults to a getter, as the hosted door passes its configured
 * public origin: its presence is what puts the `uiUrl` sentence in the
 * instructions.
 */
export async function hostedSurfaceSnapshot(
  surface: McpSurface = oauthConnectorSurface(),
  opts: McpServerOptions = { uiBaseUrl: () => undefined },
): Promise<HostedSurfaceSnapshot> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" }, opts);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "hosted-snapshot", version: "0.0.0" });
  client.onerror = () => {};
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    const { resourceTemplates } = await client.listResourceTemplates();
    return { instructions: client.getInstructions(), tools, resourceTemplates };
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
