// ---------------------------------------------------------------------------
// Re-export shim. The VersionBackend contract moved to the engine
// (`@draftmesh/engine/version/backend-contract`), split into a core suite and
// opt-in capability suites, with no test-runner dependency; adapters run it
// through `test/helpers/store-contracts.ts` (`describeStoreContracts`).
//
// This path keeps the legacy names its importers use:
//   - `ContractBackend` — the surface the memory and Postgres backends expose
//     (`test/helpers/version-store-fixture.ts`);
//   - `versionBackendContractCases()` / `VersionBackendHarness` — every case
//     (`ALL_BACKEND_CAPABILITIES`) over a harness that names its scope
//     `tenantId`.
// ---------------------------------------------------------------------------

import {
  ALL_BACKEND_CAPABILITIES,
  backendContractCases,
} from "@draftmesh/engine/version/backend-contract";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import type { DocVersionIndex } from "@draftmesh/engine/history/version-index";

export * from "@draftmesh/engine/version/backend-contract";

/** The surface both backends expose: the seam, the index, and the optional methods they both install. */
export type ContractBackend = VersionBackend &
  DocVersionIndex &
  Required<
    Pick<
      VersionBackend,
      | "stageBlob"
      | "ancestorWithin"
      | "resolveVersionToken"
      | "pathOidAt"
      | "readFile"
      | "blobOids"
      | "readBlob"
      | "blobEntries"
      | "tombstones"
      | "unreadableVersions"
      | "unreadablePathsAt"
      | "pathWall"
      | "renamedFrom"
      | "purgeCandidate"
    >
  >;

export interface VersionBackendHarness {
  /** A fresh tenant holding one fresh, empty workspace. */
  fresh(): Promise<{ tenantId: string; workspaceId: string; backend: ContractBackend }>;
  /** Another fresh, empty workspace in `tenantId` (same blob space). */
  workspaceIn(tenantId: string): Promise<{ workspaceId: string; backend: ContractBackend }>;
  /** Record `legacyOid` as an alias of `commitId`. */
  addAlias(tenantId: string, workspaceId: string, legacyOid: string, commitId: string): Promise<void>;
}

export interface VersionBackendContractCase {
  name: string;
  run(h: VersionBackendHarness): Promise<void>;
}

/** Every contract case (`ALL_BACKEND_CAPABILITIES`), over the legacy harness shape. */
export function versionBackendContractCases(): VersionBackendContractCase[] {
  return backendContractCases(ALL_BACKEND_CAPABILITIES).map((c) => ({
    name: c.name,
    run: (h: VersionBackendHarness) =>
      c.run({
        capabilities: ALL_BACKEND_CAPABILITIES,
        fresh: async () => {
          const { tenantId, workspaceId, backend } = await h.fresh();
          return { scope: tenantId, workspaceId, backend };
        },
        workspaceIn: (scope) => h.workspaceIn(scope),
        addAlias: (scope, workspaceId, legacyOid, commitId) => h.addAlias(scope, workspaceId, legacyOid, commitId),
      }),
  }));
}
