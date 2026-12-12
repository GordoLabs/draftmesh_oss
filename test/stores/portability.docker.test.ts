// Phase 3 done-when (p3-interfaces §13), the Postgres half: the self-hosted
// Postgres store (@draftmesh/store-postgres, encryption none, its own DDL on a
// bare Postgres) as the SOURCE of a round trip into each of memory, fs, s3
// (fake) and github (fake), and as the TARGET of a round trip from each — 8
// ordered pairs, every one byte-identical with markers and the tip version.
// Skips cleanly when Docker is absent.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { resetTipSnapshotCache } from "@draftmesh/server/docs/tip-snapshot-cache";
import { openPostgresStore } from "@draftmesh/store-postgres";
import { dockerAvailable } from "../helpers/docker.js";
import { startPostgres } from "../helpers/pg.js";
import { assertRoundTrip, createDockerFreeFactories, storeCtx, type StoreFactory } from "./portability-fixtures.js";

const docker = await dockerAvailable();

describe.skipIf(!docker)("portability: postgres ↔ memory × fs × s3 × github (Docker)", () => {
  let connectionString = "";
  let stop: (() => Promise<void>) | undefined;
  const stores = createDockerFreeFactories();
  const installId = ulid();

  const postgres: StoreFactory = {
    name: "postgres (encryption none)",
    tombstones: true,
    async open() {
      const workspaceId = ulid();
      const store = await openPostgresStore({
        location: { connectionString, encryption: "none", kmsKeyArn: null },
        installId,
        ctx: storeCtx(workspaceId),
      });
      stores.track(store);
      return { workspaceId, backend: store.backend };
    },
  };

  beforeAll(async () => {
    const started = await startPostgres();
    connectionString = started.connectionString;
    stop = started.stop;
  }, 180_000);
  afterAll(async () => {
    await stop?.();
  });
  beforeEach(() => resetTipSnapshotCache());
  afterEach(() => stores.cleanup());

  const pairs = stores.all.flatMap((other) => [
    [postgres, other] as const,
    [other, postgres] as const,
  ]);

  it("the matrix is all 8 ordered pairs with postgres on one side", () => {
    expect(pairs).toHaveLength(8);
  });

  for (const [source, target] of pairs) {
    it(`${source.name} → ${target.name}`, () => assertRoundTrip(source, target), 120_000);
  }
});
