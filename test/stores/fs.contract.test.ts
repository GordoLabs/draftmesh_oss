// The local folder store through the shared store contracts, with adoption of
// outside edits off (scanner null): every commit is mirrored into a real temp
// folder and history lives in its .draftmesh/versions. Once as `file:` (durable)
// and once as `temp:/<path>` under the OS temp dir (not durable).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import type { BackendCapability } from "@draftmesh/engine/version/backend-contract";
import type { OpenedStore } from "@draftmesh/store-kit";
import { openFsStoreForTest } from "@draftmesh/store-fs";
import { describeStoreContracts } from "../helpers/store-contracts.js";

const capabilities = new Set<BackendCapability>([
  "blob-address",
  "stage-blob",
  "ancestry",
  "version-index",
  "resolve-token",
  "tombstones",
]);

function target(name: string, durable: boolean, prefix: string) {
  const opened: Array<{ store: OpenedStore; dir: string }> = [];
  return {
    name,
    capabilities,
    async fresh() {
      const dir = await mkdtemp(join(tmpdir(), prefix));
      const workspaceId = ulid();
      const store = await openFsStoreForTest(
        {
          root: dir,
          durable,
          watch: false,
          ctx: { workspaceId, workspaceName: "contract", env: {}, log: () => {} },
        },
        { scanner: null }
      );
      opened.push({ store, dir });
      return { scope: dir, workspaceId, backend: store.backend };
    },
    async cleanup() {
      const all = opened.splice(0);
      for (const { store, dir } of all) {
        await store.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

describeStoreContracts(target("fs (no adoption)", true, "dm-fs-contract-"));
describeStoreContracts(target("fs temp:/path (no adoption)", false, "dm-fs-temp-contract-"));
