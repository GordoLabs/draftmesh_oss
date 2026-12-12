// The self-hosted Postgres store package (@draftmesh/store-postgres) through the
// shared store contracts, on a fresh Postgres with NO platform migrations: only
// the package's own DDL. Two targets: encryption none and encryption local.
// Skips cleanly when Docker is absent.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe } from "vitest";
import pg from "pg";
import { ulid } from "ulid";
import { ALL_BACKEND_CAPABILITIES } from "@draftmesh/engine/version/backend-contract";
import type { OpenedStore, PostgresEncryption } from "@draftmesh/store-kit/adapter";
import { openPostgresStore } from "@draftmesh/store-postgres";
import { dockerAvailable } from "../helpers/docker.js";
import { startPostgres } from "../helpers/pg.js";
import { describeStoreContracts } from "../helpers/store-contracts.js";

const docker = await dockerAvailable();

describe.skipIf(!docker)("@draftmesh/store-postgres contracts (Docker)", () => {
  let connectionString = "";
  let stop: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const started = await startPostgres();
    connectionString = started.connectionString;
    stop = started.stop;
  }, 180_000);

  afterAll(async () => {
    await stop?.();
  });

  const target = (name: string, encryption: PostgresEncryption) => {
    const installId = ulid();
    const env = { DRAFTMESH_STORE_KEY: randomBytes(32).toString("base64") };
    const opened: OpenedStore[] = [];
    const open = async (workspaceId: string) => {
      const store = await openPostgresStore({
        location: { connectionString, encryption, kmsKeyArn: null },
        installId,
        ctx: { workspaceId, workspaceName: "contract", env, log: () => {} },
      });
      opened.push(store);
      return store.backend;
    };
    describeStoreContracts({
      name,
      capabilities: ALL_BACKEND_CAPABILITIES,
      async fresh() {
        const workspaceId = ulid();
        return { scope: installId, workspaceId, backend: await open(workspaceId) };
      },
      async workspaceIn() {
        const workspaceId = ulid();
        return { workspaceId, backend: await open(workspaceId) };
      },
      async addAlias(scope, workspaceId, legacyOid, commitId) {
        const pool = new pg.Pool({ connectionString, max: 1 });
        try {
          await pool.query(
            `INSERT INTO draftmesh_store.version_alias (tenant_id, workspace_id, legacy_oid, commit_id)
             VALUES ($1, $2, $3, $4)`,
            [scope, workspaceId, legacyOid, commitId],
          );
        } finally {
          await pool.end();
        }
      },
      async cleanup() {
        const all = opened.splice(0);
        for (const s of all) await s.close();
      },
    });
  };

  target("postgres (store package, encryption none)", "none");
  target("postgres (store package, encryption local)", "local");
});
