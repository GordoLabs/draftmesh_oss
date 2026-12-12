// ---------------------------------------------------------------------------
// One runner for every version-store adapter: the VersionBackend contract
// (`@draftmesh/engine/version/backend-contract`, core + the adapter's declared
// capabilities) and the shared DocStore contract (`docStoreContractCases()` +
// `docStoreAssetContractCases()`) over `createBackendDocStore`, a fresh
// workspace per case.
//
//   describeStoreContracts({ name: "memory", capabilities: ALL_BACKEND_CAPABILITIES, fresh, ... });
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, it } from "vitest";
import { backendContractCases } from "@draftmesh/engine/version/backend-contract";
import type {
  BackendCapability,
  BackendContractHarness,
  BackendContractTraits,
} from "@draftmesh/engine/version/backend-contract";
import type { VersionBackend } from "@draftmesh/engine/version/backend";
import { docStoreAssetContractCases, docStoreContractCases } from "@draftmesh/engine/docs/doc-store-contract";
import type {
  DocStoreAssetContractContext,
  DocStoreContractContext,
  ObservedCommit,
} from "@draftmesh/engine/docs/doc-store-contract";
import type { DocPrincipal } from "@draftmesh/engine/docs/doc-store";
import { createBackendDocStore } from "@draftmesh/server/docs/backend-doc-store";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";

export interface StoreContractTarget {
  /** Suite label, e.g. "fs", "s3 (fake client)", "github (fake API)". */
  name: string;
  capabilities: ReadonlySet<BackendCapability>;
  traits?: BackendContractTraits;
  fresh(): Promise<{ scope: string; workspaceId: string; backend: VersionBackend }>;
  workspaceIn?(scope: string): Promise<{ workspaceId: string; backend: VersionBackend }>;
  addAlias?(scope: string, workspaceId: string, legacyOid: string, commitId: string): Promise<void>;
  /** Runs after each test (close watchers/pools, rm tmp dirs). */
  cleanup?(): Promise<void>;
  /** DocStore contract knobs. `skipDocStoreCases` lists exact case names with a reason; it exists only for
   *  cases that need a backend capability the target lacks (e.g. restore-after-delete without tombstones). */
  docStore?: { maxDocumentBytes?: number; skipDocStoreCases?: Record<string, string> };
}

const PRINCIPAL: DocPrincipal = {
  principalId: "p-contract",
  displayName: "Contract Tester",
  email: null,
  principalKind: "user",
};

const DEFAULT_MAX_DOCUMENT_BYTES = 1_000_000;

/** Registers: "<name> — VersionBackend contract" (backendContractCases(capabilities)),
 *  "<name> — DocStore contract" (docStoreContractCases() + docStoreAssetContractCases() over
 *  createBackendDocStore with a fresh workspace per case, resetTipSnapshotCache() in beforeEach,
 *  documentDeletedReason on iff capabilities has "tombstones"). */
export function describeStoreContracts(target: StoreContractTarget): void {
  const harness: BackendContractHarness = {
    fresh: () => target.fresh(),
    ...(target.workspaceIn !== undefined ? { workspaceIn: (scope: string) => target.workspaceIn!(scope) } : {}),
    ...(target.addAlias !== undefined
      ? {
          addAlias: (scope: string, workspaceId: string, legacyOid: string, commitId: string) =>
            target.addAlias!(scope, workspaceId, legacyOid, commitId),
        }
      : {}),
    capabilities: target.capabilities,
    ...(target.traits !== undefined ? { traits: target.traits } : {}),
  };
  const cleanup = async (): Promise<void> => {
    await target.cleanup?.();
  };

  describe(`${target.name} — VersionBackend contract`, () => {
    afterEach(cleanup);
    for (const c of backendContractCases(target.capabilities)) it(c.name, () => c.run(harness));
  });

  describe(`${target.name} — DocStore contract`, () => {
    beforeEach(() => resetTipSnapshotCache());
    afterEach(cleanup);

    const maxDocumentBytes = target.docStore?.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
    const skip = target.docStore?.skipDocStoreCases ?? {};
    const documentDeletedReason = target.capabilities.has("tombstones");

    const build = async (observed?: ObservedCommit[]) => {
      const { backend, workspaceId } = await target.fresh();
      const store = createBackendDocStore({
        backend,
        maxDocumentBytes,
        workspaceId,
        audit: { record: async () => {}, recordRollback: async () => {} },
        fallbackCommitAuthor: { name: "Contract Tester", email: "contract@draftmesh.internal" },
        onCommit: (commit) => {
          observed?.push({ paths: commit.paths, mintedMarkers: commit.mintedMarkers });
        },
        documentDeletedReason,
      });
      return { backend, store };
    };

    const make = async (): Promise<DocStoreContractContext> => {
      const observed: ObservedCommit[] = [];
      const { store } = await build(observed);
      return {
        store,
        principal: PRINCIPAL,
        observedCommits: () => observed,
        unlistablePath: "legacy.markdown",
        maxDocumentBytes,
        documentDeletedReason,
      };
    };

    const makeAsset = async (): Promise<DocStoreAssetContractContext> => {
      const { backend, store } = await build();
      return {
        store,
        seedAsset: async (path, bytes) => {
          await backend.commit({
            files: { [path]: bytes },
            message: `seed ${path}`,
            author: { name: "Seed", email: "seed@draftmesh.internal" },
          });
        },
        maxDocumentBytes,
      };
    };

    for (const c of docStoreContractCases()) {
      const reason = skip[c.name];
      if (reason !== undefined) it.skip(`${c.name} — ${reason}`, () => {});
      else it(c.name, () => c.run(make));
    }
    for (const c of docStoreAssetContractCases()) {
      const reason = skip[c.name];
      if (reason !== undefined) it.skip(`${c.name} — ${reason}`, () => {});
      else it(c.name, () => c.run(makeAsset));
    }
  });
}
