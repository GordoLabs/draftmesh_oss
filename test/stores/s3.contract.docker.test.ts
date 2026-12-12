// The S3 store against a real MinIO (Docker, or DM_TEST_S3_ENDPOINT): the
// shared store contracts over openS3Store, the open-time conditional-write
// probe (which must PASS — a MinIO that ignores If-Match / If-None-Match fails
// this file, it is not skipped), and a real two-handle race on one prefix.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import type { BackendCapability } from "@draftmesh/engine/version/backend-contract";
import type { OpenedStore, S3Location, StoreOpenContext } from "@draftmesh/store-kit/adapter";
import { createKeyedMutex } from "@draftmesh/store-kit/mutex";
import { openS3Store } from "@draftmesh/store-s3";
import { dockerAvailable } from "../helpers/docker.js";
import { describeStoreContracts } from "../helpers/store-contracts.js";
import { startMinio } from "../../packages/stores/s3/test/minio.js";
import type { TestMinio } from "../../packages/stores/s3/test/minio.js";

const external = (process.env["DM_TEST_S3_ENDPOINT"] ?? "") !== "";
const enabled = external || (await dockerAvailable());

describe.skipIf(!enabled)("s3 (MinIO)", () => {
  let minio: TestMinio;
  const opened: OpenedStore[] = [];

  beforeAll(async () => {
    minio = await startMinio();
  }, 180_000);
  afterAll(async () => {
    for (const s of opened.splice(0)) await s.close();
    await minio?.stop();
  });

  const location = (prefix: string): S3Location => ({
    bucket: minio.bucket,
    prefix,
    mirror: false,
    endpoint: minio.endpoint,
    region: null,
    forcePathStyle: null,
  });
  const ctx = (workspaceId: string): StoreOpenContext => ({
    workspaceId,
    workspaceName: workspaceId,
    env: { AWS_ACCESS_KEY_ID: minio.accessKeyId, AWS_SECRET_ACCESS_KEY: minio.secretAccessKey },
    log: () => {},
  });
  /** A contract workspace: a fresh prefix opened through openS3Store (the probe runs on every open). */
  async function workspace() {
    const workspaceId = ulid();
    const store = await openS3Store({ location: location(`ws/${ulid().toLowerCase()}`), ctx: ctx(workspaceId) });
    opened.push(store);
    return { workspaceId, backend: store.backend };
  }

  it("openS3Store: the open-time conditional-write probe passes against this endpoint", async () => {
    const store = await openS3Store({ location: location(`probe/${ulid().toLowerCase()}`), ctx: ctx("probe") });
    opened.push(store);
    const author = { name: "Probe", email: "probe@draftmesh.local" };
    const id = await store.backend.commit({ files: { "a.md": "alpha" }, message: "m", author });
    expect(await store.backend.head()).toBe(id);
  });

  it("two handles on one prefix with separate mutexes: 10 parallel commits each, nothing lost", async () => {
    const prefix = `race/${ulid().toLowerCase()}`;
    const author = { name: "Racer", email: "racer@draftmesh.local" };
    const one = await openS3Store({ location: location(prefix), ctx: ctx("one"), mutex: createKeyedMutex() });
    const two = await openS3Store({ location: location(prefix), ctx: ctx("two"), mutex: createKeyedMutex() });
    opened.push(one, two);
    const ids = await Promise.all([
      ...Array.from({ length: 10 }, (_, i) =>
        one.backend.commit({ files: { [`one/${i}.md`]: `one ${i}` }, message: `one ${i}`, author })
      ),
      ...Array.from({ length: 10 }, (_, i) =>
        two.backend.commit({ files: { [`two/${i}.md`]: `two ${i}` }, message: `two ${i}`, author })
      ),
    ]);
    expect(new Set(ids).size).toBe(20);
    const reader = await openS3Store({ location: location(prefix), ctx: ctx("reader") });
    opened.push(reader);
    const log = await reader.backend.log({ limit: 100 });
    expect(new Set(log.entries.map((e) => e.id))).toEqual(new Set(ids));
    expect(Object.keys(await reader.backend.snapshot("main"))).toHaveLength(20);
  }, 120_000);

  describeStoreContracts({
    name: "s3 (MinIO)",
    capabilities: new Set<BackendCapability>([
      "blob-address",
      "stage-blob",
      "ancestry",
      "version-index",
      "resolve-token",
      "tombstones",
    ]),
    async fresh() {
      return { scope: minio.bucket, ...(await workspace()) };
    },
    async workspaceIn() {
      return workspace();
    },
    async cleanup() {
      // Destroy each case's SDK client rather than holding hundreds of idle keep-alive pools.
      for (const s of opened.splice(0)) await s.close();
    },
  });
});
