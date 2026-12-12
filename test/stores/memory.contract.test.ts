// The in-memory version store through the shared store contracts: every
// VersionBackend capability and the DocStore contract over createBackendDocStore.
import { ulid } from "ulid";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import { ALL_BACKEND_CAPABILITIES } from "@draftmesh/engine/version/backend-contract";
import { describeStoreContracts } from "../helpers/store-contracts.js";

const store = createMemoryVersionStore();

describeStoreContracts({
  name: "memory",
  capabilities: ALL_BACKEND_CAPABILITIES,
  async fresh() {
    const scope = ulid();
    const workspaceId = ulid();
    return { scope, workspaceId, backend: store.backendFor(scope, workspaceId) };
  },
  async workspaceIn(scope) {
    const workspaceId = ulid();
    return { workspaceId, backend: store.backendFor(scope, workspaceId) };
  },
  async addAlias(scope, workspaceId, legacyOid, commitId) {
    store.addAlias(scope, workspaceId, legacyOid, commitId);
  },
});
