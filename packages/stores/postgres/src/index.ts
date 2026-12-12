// ---------------------------------------------------------------------------
// @draftmesh/store-postgres — the self-hosted Postgres version store.
//
// Wraps the hosted `createPostgresVersionBackend` (imported, never copied)
// over this package's own schema (`./schema.ts`, Postgres schema
// `draftmesh_store`), a plain bytea blob table (`./blob-table.ts`) and one of
// three blob sealings (`./sealing.ts`). `tenantId` for the backend is the
// install id; workspaces are isolated by `workspace_id`, and blobs by a
// per-workspace blob scope (`scopeBlobStore`). One pool per
// (connectionString, encryption), shared by every workspace that opens it
// (`./pools.ts`).
//
// Errors never carry the connection string, the user or the password: only
// `<host>/<db>` from the URL.
// ---------------------------------------------------------------------------

import { drizzle } from "drizzle-orm/node-postgres";
import { createPostgresVersionBackend } from "@draftmesh/server/store/postgres-version-backend";
import { StoreOpenError } from "@draftmesh/store-kit/adapter";
import type { OpenedStore, PostgresLocation, StoreOpenContext } from "@draftmesh/store-kit/adapter";
import { createPgBlobTable } from "./blob-table.js";
import { createPoolCache } from "./pools.js";
import type { PoolCache, PoolLease } from "./pools.js";
import { buildSealedBlobStore, resolveEncryption, scopeBlobStore, workspaceBlobScope } from "./sealing.js";
import { ensureInstallTenant, ensureVersionStoreSchema } from "./schema.js";

export { VERSION_STORE_DDL, ensureVersionStoreSchema, STORE_SCHEMA } from "./schema.js";
export type { PostgresLocation, PostgresEncryption } from "@draftmesh/store-kit/adapter";

/** The process-wide pool cache every open shares. */
const sharedPools: PoolCache = createPoolCache({ init: ensureVersionStoreSchema });

/** `<host>/<db>` of a libpq URL, never its user or password. */
export function describePostgresTarget(connectionString: string): string {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    return "the configured database";
  }
  const host = url.hostname !== "" ? url.hostname : (url.searchParams.get("host") ?? "local socket");
  let db = url.pathname.replace(/^\//u, "");
  try {
    db = decodeURIComponent(db);
  } catch {
    // keep the raw path
  }
  return `${host}/${db === "" ? "postgres" : db}`;
}

const UNREACHABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ECONNRESET",
  "EPIPE",
]);

function errorCode(err: unknown): string | undefined {
  let cursor: unknown = err;
  for (let depth = 0; depth < 5 && typeof cursor === "object" && cursor !== null; depth++) {
    const code = (cursor as { code?: unknown }).code;
    if (typeof code === "string") return code;
    cursor = (cursor as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * An open-time failure as a StoreOpenError. The message is built here from
 * `<host>/<db>` and a SQLSTATE at most — never pg's own message (which can
 * name the user) and never chained as `cause`.
 */
export function classifyOpenError(err: unknown, connectionString: string): StoreOpenError {
  if (err instanceof StoreOpenError) return err;
  const target = describePostgresTarget(connectionString);
  const code = errorCode(err);
  if (code === "28P01" || code === "28000") {
    return new StoreOpenError(`Postgres at ${target} refused the credentials.`, "unauthorized");
  }
  if (code === "42501") {
    return new StoreOpenError(
      `Postgres at ${target} refused the store's schema setup (permission denied); the role needs CREATE on the database.`,
      "unauthorized",
    );
  }
  if (code === "3D000") return new StoreOpenError(`Postgres at ${target}: the database does not exist.`, "not_found");
  if (code !== undefined && /^[0-9A-Z]{5}$/u.test(code) && !UNREACHABLE_CODES.has(code) && !code.startsWith("08")) {
    return new StoreOpenError(`Postgres at ${target} could not be opened as a version store (SQLSTATE ${code}).`, "unreachable");
  }
  return new StoreOpenError(`Postgres at ${target} is unreachable.`, "unreachable");
}

function checkInstallId(installId: string): void {
  if (!/^[A-Za-z0-9_-]+$/u.test(installId)) {
    throw new StoreOpenError("the Postgres store needs an install id of letters, digits, '-' or '_'.", "misconfigured");
  }
}

/** Implements PostgresAdapterModule. */
export async function openPostgresStore(input: {
  location: PostgresLocation;
  installId: string;
  ctx: StoreOpenContext;
  /** Test seam: the pool cache (default: the process-wide one). */
  pools?: PoolCache;
}): Promise<OpenedStore> {
  const { location, installId, ctx } = input;
  const pools = input.pools ?? sharedPools;
  checkInstallId(installId);
  // Validated before any pool exists: a misconfigured open costs no connection.
  const encryption = resolveEncryption(location, ctx.env);
  const cs = location.connectionString;

  let lease: PoolLease;
  try {
    lease = await pools.acquire(cs, location.encryption);
  } catch (err) {
    throw classifyOpenError(err, cs);
  }
  try {
    await ensureInstallTenant(lease.pool, installId);
    const db = drizzle(lease.pool);
    const sealed = await buildSealedBlobStore({ encryption, blobs: createPgBlobTable(lease.pool), db });
    const blobs = scopeBlobStore(sealed, workspaceBlobScope(installId, ctx.workspaceId));
    const backend = createPostgresVersionBackend({ db, tenantId: installId, workspaceId: ctx.workspaceId, blobs });
    const held = lease;
    return { backend, close: () => held.release() };
  } catch (err) {
    await lease.release();
    throw classifyOpenError(err, cs);
  }
}
