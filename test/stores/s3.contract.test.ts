// The S3 store over the in-memory fake S3 client through the shared store
// contracts. Every workspace is a new random prefix in ONE fake bucket, so
// isolation between prefixes is exercised as well; a sibling workspace is
// another prefix of the same bucket.
import { ulid } from "ulid";
import type { BackendCapability } from "@draftmesh/engine/version/backend-contract";
import type { StoreOpenContext } from "@draftmesh/store-kit/adapter";
import { createFakeS3ObjectClient, openS3StoreWithClient } from "@draftmesh/store-s3";
import { describeStoreContracts } from "../helpers/store-contracts.js";

const BUCKET = "contract-bucket";
const client = createFakeS3ObjectClient();
const opened: Array<{ close(): Promise<void> }> = [];

const ctx = (workspaceId: string): StoreOpenContext => ({
  workspaceId,
  workspaceName: workspaceId,
  env: {},
  log: () => {},
});

async function workspace(): Promise<{ workspaceId: string; backend: Awaited<ReturnType<typeof openS3StoreWithClient>>["backend"] }> {
  const workspaceId = ulid();
  const store = await openS3StoreWithClient({
    location: { bucket: BUCKET, prefix: `ws/${ulid().toLowerCase()}`, mirror: false, endpoint: null, region: null, forcePathStyle: null },
    ctx: ctx(workspaceId),
    client,
  });
  opened.push(store);
  return { workspaceId, backend: store.backend };
}

describeStoreContracts({
  name: "s3 (fake client)",
  capabilities: new Set<BackendCapability>([
    "blob-address",
    "stage-blob",
    "ancestry",
    "version-index",
    "resolve-token",
    "tombstones",
  ]),
  async fresh() {
    return { scope: BUCKET, ...(await workspace()) };
  },
  async workspaceIn() {
    return workspace();
  },
  async cleanup() {
    for (const s of opened.splice(0)) await s.close();
  },
});
