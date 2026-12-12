// ---------------------------------------------------------------------------
// Phase 4 (p4-interfaces §7.2): the decision and lifecycle tools — approve_doc,
// rename_doc, delete_doc and rollback_doc.
//
// Agents are peers: each tool makes the store call `/v1` makes. The authority
// is the store the host resolved (on the OSS door, the policy decorator),
// which answers a person-only act with `human_required`. That refusal travels
// through `runWriteTool`'s error envelope untouched — its `humanRequired`
// facts and the detail naming who can act reach the client exactly as the
// store said them. Nothing here catches or rewords it.
//
// server.ts only wires these handlers into its dispatch table.
// ---------------------------------------------------------------------------

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { z } from "zod";
import { decisionByline } from "@draftmesh/contracts";
import type { Annotation, DecisionActor } from "@draftmesh/contracts";
import type { DocResult } from "@draftmesh/engine/docs/doc-store";
import type { WriteErrorContext } from "./errors.js";
import type { createToolDefinitions } from "./registry.js";
import type { McpSurface } from "./surface.js";

type ToolDefinitions = ReturnType<typeof createToolDefinitions>;
export type DecisionToolName = "approve_doc" | "rename_doc" | "delete_doc" | "rollback_doc";
type Args<Name extends DecisionToolName> = z.output<ToolDefinitions[Name]["inputSchema"]>;

export interface DecisionToolDeps {
  surface: McpSurface;
  definitions: Pick<ToolDefinitions, DecisionToolName>;
  /** server.ts's `runWriteTool`, bound to this session's metric context. */
  runWriteTool(
    name: DecisionToolName,
    fn: () => Promise<DocResult<unknown>>,
    context?: WriteErrorContext
  ): Promise<CallToolResult>;
}

export type DecisionToolHandlers = Record<DecisionToolName, (args: unknown) => Promise<CallToolResult>>;

const FEATURE_UNAVAILABLE = { ok: false as const, error: { code: "feature_unavailable" as const } };

/** Who the byline names: the approval marker's own stamp, as the store wrote it. */
function bylineActor(marker: Annotation | undefined, fallbackName: string): DecisionActor {
  if (marker === undefined || typeof marker.author !== "string" || marker.author.trim() === "") {
    return { name: fallbackName };
  }
  return {
    name: marker.author,
    ...(marker.principalKind !== undefined ? { principalKind: marker.principalKind } : {}),
    ...(marker.onBehalfOf !== undefined ? { onBehalfOf: { name: marker.onBehalfOf.name } } : {}),
  };
}

export function createDecisionToolHandlers(deps: DecisionToolDeps): DecisionToolHandlers {
  const { surface, definitions, runWriteTool } = deps;

  const approve_doc = async (raw: unknown): Promise<CallToolResult> => {
    const args = raw as Args<"approve_doc">;
    return runWriteTool(
      "approve_doc",
      async () => {
        // Read-rated (`approval_answer`), exactly as `/v1`'s approvals route
        // tries it first (doc-sub.ts): the store's recordApproval decides.
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: definitions.approve_doc.docOp,
        });
        if (!resolved.ok) return resolved;
        const store = resolved.value;
        const decision = args.decision ?? "approved";
        const principal = surface.principal();
        const recorded = await store.recordApproval(
          args.path,
          {
            decision,
            baseVersionId: args.baseVersionId,
            ...(args.note !== undefined ? { note: args.note } : {}),
          },
          principal
        );
        if (!recorded.ok) return recorded;
        const { versionId, markerId, markerPrincipalId, resolvedRequestIds } = recorded.value;
        const matches = (m: Annotation): boolean =>
          m.id === markerId &&
          (typeof markerPrincipalId !== "string" || markerPrincipalId === "" || m.principalId === markerPrincipalId);
        let marker = (recorded.value.approvals ?? []).find(matches);
        if (marker === undefined) {
          // The result lacked the stamp: re-read and find the marker by id.
          try {
            const reread = await store.read(args.path);
            if (reread.ok && reread.value.encoding === "text") marker = reread.value.markers.find(matches);
          } catch {
            // The decision is recorded; a failed re-read only costs the byline its stamp.
          }
        }
        return {
          ok: true,
          value: {
            versionId,
            markerId,
            decision,
            resolvedRequestIds,
            byline: decisionByline(decision, bylineActor(marker, principal.displayName)),
          },
        };
      },
      { baseVersionId: args.baseVersionId }
    );
  };

  const rename_doc = async (raw: unknown): Promise<CallToolResult> => {
    const args = raw as Args<"rename_doc">;
    return runWriteTool(
      "rename_doc",
      async () => {
        // Workspace-grained, like `/v1`'s rename route: a rename rewrites the
        // documents that link to the old path as well.
        const resolved = await surface.resolveDocStore(args.workspaceId, {});
        if (!resolved.ok) return resolved;
        return resolved.value.rename({ from: args.from, to: args.to, baseVersionId: args.baseVersionId });
      },
      { baseVersionId: args.baseVersionId }
    );
  };

  const delete_doc = async (raw: unknown): Promise<CallToolResult> => {
    const args = raw as Args<"delete_doc">;
    return runWriteTool(
      "delete_doc",
      async () => {
        const resolved = await surface.resolveDocStore(args.workspaceId, {
          docPath: args.path,
          docOp: definitions.delete_doc.docOp,
        });
        if (!resolved.ok) return resolved;
        const store = resolved.value;
        if (store.remove === undefined) return FEATURE_UNAVAILABLE;
        const removed = await store.remove(args.path, args.baseVersionId);
        if (!removed.ok) return removed;
        return {
          ok: true,
          value: {
            path: args.path,
            versionId: removed.value.versionId,
            ...(removed.value.lastVersionId !== undefined ? { lastVersionId: removed.value.lastVersionId } : {}),
          },
        };
      },
      { baseVersionId: args.baseVersionId }
    );
  };

  const rollback_doc = async (raw: unknown): Promise<CallToolResult> => {
    const args = raw as Args<"rollback_doc">;
    return runWriteTool("rollback_doc", async () => {
      const resolved = await surface.resolveDocStore(args.workspaceId, {
        docPath: args.path,
        docOp: definitions.rollback_doc.docOp,
      });
      if (!resolved.ok) return resolved;
      return resolved.value.rollback(args.path, args.versionId);
    });
  };

  return { approve_doc, rename_doc, delete_doc, rollback_doc };
}
