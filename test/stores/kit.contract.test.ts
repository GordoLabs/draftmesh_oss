// The store kit's commit-graph backend over its in-memory layer, through the
// shared store contracts: the VersionBackend contract for every capability the
// kit has, and the DocStore contract over createBackendDocStore. The second run
// checkpoints every other commit and keeps no tree cache beyond the tip, so old
// versions are read by replaying deltas from a checkpoint.
import { ulid } from "ulid";
import type { BackendCapability } from "@draftmesh/engine/version/backend-contract";
import { createCommitGraphBackend, createMemoryLayer } from "@draftmesh/store-kit";
import { describeStoreContracts } from "../helpers/store-contracts.js";

const capabilities = new Set<BackendCapability>([
  "blob-address",
  "stage-blob",
  "ancestry",
  "version-index",
  "resolve-token",
  "tombstones",
]);

describeStoreContracts({
  name: "kit (memory layer)",
  capabilities,
  async fresh() {
    return {
      scope: ulid(),
      workspaceId: ulid(),
      backend: createCommitGraphBackend({ layer: createMemoryLayer(), lockKey: ulid() }),
    };
  },
});

describeStoreContracts({
  name: "kit (memory layer, checkpointEvery 2, no tree cache)",
  capabilities,
  async fresh() {
    return {
      scope: ulid(),
      workspaceId: ulid(),
      backend: createCommitGraphBackend({
        layer: createMemoryLayer(),
        lockKey: ulid(),
        checkpointEvery: 2,
        treeCacheSize: 0,
      }),
    };
  },
});
