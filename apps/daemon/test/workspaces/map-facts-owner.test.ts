// Issue #1086: the map's facts block names whose workspace a shared-in one is,
// so its agentGuides and summaries carry their owner's provenance.
import { describe, expect, it } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import { workspaceMapFacts } from "../../src/workspaces/map-facts.js";

function row(extra: Partial<WorkspaceSummary>): WorkspaceSummary {
  return {
    ws: "ws-1",
    path: "Team",
    kind: null,
    state: "synced",
    syncEnabled: true,
    availability: "available",
    preexistingGitDetected: false,
    writesNotice: "",
    ...extra,
  };
}

async function factsFor(summary: WorkspaceSummary) {
  // A non-skill, non-memory kind never touches the store.
  return workspaceMapFacts({
    workspaceId: "ws-1",
    visible: async () => [summary],
    store: {} as DocStore,
  })({});
}

describe("workspaceMapFacts owner provenance (#1086)", () => {
  it("lifts ownerTenantId and ownerPrincipalId off a shared row", async () => {
    const facts = await factsFor(
      row({ access: "shared", ownerTenantId: "tenant-owner", ownerPrincipalId: "principal-owner" })
    );
    expect(facts).toMatchObject({ ownerTenantId: "tenant-owner", ownerPrincipalId: "principal-owner" });
  });

  it("never stamps an owned row, even if a producer set the fields", async () => {
    const facts = await factsFor(row({ access: "owner", ownerTenantId: "t", ownerPrincipalId: "p" }));
    expect(facts).not.toHaveProperty("ownerTenantId");
    expect(facts).not.toHaveProperty("ownerPrincipalId");
  });

  it("answers a folder scope with the owner fields and skips the root-only lookups", async () => {
    // An empty store: any root-only skill lookup would throw on it.
    const facts = await workspaceMapFacts({
      workspaceId: "ws-1",
      visible: async () => [
        row({ kind: "skill", access: "shared", ownerTenantId: "tenant-owner", ownerPrincipalId: "principal-owner" }),
      ],
      store: {} as DocStore,
    })({}, "notes");
    expect(facts).toMatchObject({ kind: "skill", ownerTenantId: "tenant-owner", ownerPrincipalId: "principal-owner" });
    expect(facts).not.toHaveProperty("skill");
    expect(facts).not.toHaveProperty("skillInstall");
  });
});
