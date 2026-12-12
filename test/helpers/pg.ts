import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { randomBytes } from "node:crypto";

/**
 * A Postgres for one test file.
 *
 * Default: a fresh Postgres 16 testcontainer with pgvector installed — Docker
 * required, and with Docker down these suites hard-fail rather than skip
 * (CLAUDE.md). Keep the image versioned: migration 0069 enables `vector`, so a
 * plain Postgres image makes every integration suite fail during schema apply.
 *
 * Opt-in: `DM_TEST_PG_URL=postgres://user:pw@host:port/postgres` points at an
 * already-running server (a CI service container, a local install where
 * Docker is unavailable). That server must have pgvector's extension files
 * installed. Each call then CREATEs its own throwaway database on that server
 * and DROPs it on stop, so files running in parallel workers never share a
 * schema — `resetDb` drops `public`, which would otherwise race across files.
 * The URL's own database is used only as the maintenance connection.
 */
export async function startPostgres(): Promise<{
  connectionString: string;
  stop: () => Promise<void>;
}> {
  const external = process.env["DM_TEST_PG_URL"];
  if (external !== undefined && external !== "") {
    const admin = new Pool({ connectionString: external, max: 1 });
    const dbName = `dm_test_${randomBytes(6).toString("hex")}`;
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(external);
    url.pathname = `/${dbName}`;
    return {
      connectionString: url.toString(),
      stop: async () => {
        await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
        await admin.end();
      },
    };
  }
  const container = await new PostgreSqlContainer(
    "pgvector/pgvector:0.8.6-pg16-bookworm"
  ).start();
  return {
    connectionString: container.getConnectionUri(),
    stop: async () => {
      await container.stop();
    },
  };
}

/**
 * Wipes and recreates the public schema for per-test isolation.
 * The _migrations ledger (if outside public) survives, but since it lives in
 * public it is also dropped — ensureLedger() must be called after this.
 */
export async function resetDb(pool: Pool): Promise<void> {
  await pool.query("DROP SCHEMA public CASCADE");
  await pool.query("CREATE SCHEMA public");
}
