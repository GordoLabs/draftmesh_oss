// Phase 2 (instance-admin unit): the policy gate on composeHost's `workspaceFacts` seam.
//
// The OSS host's `authorize` is allow-all (authority lives in the front and doc-access), so the
// facts store is otherwise ungated: any signed-in commenter could retype a workspace or draw
// part-of/related links. This wrapper puts every mutation behind `organize_workspace` (at the
// workspace-grained null path). Reads stay ungated, as in every host: they answer facts about
// workspaces the asking surface has already authorized.
//
// The result is a FRESH object built from FACTS_GATE_MEMBERS only, so a member added to
// WorkspaceFactsStore later fails to compile here until it is classified, and nothing ungated can
// ride along on a spread of the inner store.

import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";
import type { Action, Decision } from "@draftmesh/engine/policy/types";
import { WorkspaceFactsError, type WorkspaceFactsStore } from "../workspaces/facts-store.js";

export type FactsGateRule = "read" | "organize" | "omit";

/** Every WorkspaceFactsStore member and how the gate treats it. */
export const FACTS_GATE_MEMBERS: Readonly<Record<keyof WorkspaceFactsStore, FactsGateRule>> = {
  get: "read",
  getMany: "read",
  children: "read",
  setKind: "organize",
  link: "organize",
  unlink: "organize",
  relate: "organize",
  restoreRelated: "organize",
  unrelate: "organize",
  // Memory-policy and skill-install facts belong to features cut from the OSS host: absent, so
  // the PATCH route answers feature_unavailable instead of writing an unenforced fact.
  setAgentMemoryPolicy: "omit",
  setSkillInstallGate: "omit",
};

export type FactsMay = (ctx: DocAccessContext, action: Action, path: string | null) => Promise<Decision>;

export const FACTS_GATE_REFUSAL = "This workspace's organization is not yours to change.";

export function gateWorkspaceFacts(inner: WorkspaceFactsStore, may: FactsMay): WorkspaceFactsStore {
  const requireOrganize = async (ctx: DocAccessContext): Promise<void> => {
    // Only an explicit "allow" passes; "deny" and "human_required" both refuse.
    if ((await may(ctx, "organize_workspace", null)) !== "allow") {
      throw new WorkspaceFactsError("link_not_owner", FACTS_GATE_REFUSAL);
    }
  };

  const restoreRelated = inner.restoreRelated;
  const gated: WorkspaceFactsStore = {
    get: (ws) => inner.get(ws),
    getMany: (ws) => inner.getMany(ws),
    children: (ws, ctx) => inner.children(ws, ctx),
    async setKind(ws, kind, ctx) {
      await requireOrganize(ctx);
      return inner.setKind(ws, kind, ctx);
    },
    async link(childWs, parentWs, ctx) {
      await requireOrganize(ctx);
      return inner.link(childWs, parentWs, ctx);
    },
    async unlink(childWs, parentWs, ctx) {
      await requireOrganize(ctx);
      return inner.unlink(childWs, parentWs, ctx);
    },
    async relate(leftWs, rightWs, ctx) {
      await requireOrganize(ctx);
      return inner.relate(leftWs, rightWs, ctx);
    },
    async unrelate(leftWs, rightWs, ctx) {
      await requireOrganize(ctx);
      return inner.unrelate(leftWs, rightWs, ctx);
    },
    ...(restoreRelated !== undefined
      ? {
          async restoreRelated(leftWs: string, rightWs: string, ctx: DocAccessContext): Promise<void> {
            await requireOrganize(ctx);
            return restoreRelated.call(inner, leftWs, rightWs, ctx);
          },
        }
      : {}),
  };
  return gated;
}
