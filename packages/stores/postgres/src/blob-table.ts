// ---------------------------------------------------------------------------
// The engine `BlobStore` over `draftmesh_store.dm_store_blob`: one row per
// (tenant, sha256), bytes in a plain bytea. The sealed blob store above it
// only ever addresses `blobObjectKey(tenant, sha256)` =
// `tenants/<tenant>/blobs/<sha256>`; any other key is refused (this is not a
// general object store).
// ---------------------------------------------------------------------------

import type { Pool } from "pg";
import type { BlobStore } from "@draftmesh/engine/store/blob-store";
import { blobObjectKey } from "@draftmesh/engine/store/blob-store";
import { STORE_SCHEMA } from "./schema.js";

const KEY_PATTERN = /^tenants\/([^/]+)\/blobs\/([^/]+)$/u;

const TABLE = `${STORE_SCHEMA}.dm_store_blob`;

export function parseBlobKey(key: string): { tenantId: string; sha256: string } {
  const m = KEY_PATTERN.exec(key);
  if (m === null) throw new TypeError("postgres blob table: key is not tenants/<tenant>/blobs/<sha256>");
  return { tenantId: m[1]!, sha256: m[2]! };
}

export function createPgBlobTable(pool: Pick<Pool, "query">): BlobStore {
  return {
    async put(key, bytes) {
      const { tenantId, sha256 } = parseBlobKey(key);
      await pool.query(
        `INSERT INTO ${TABLE} (tenant_id, sha256, bytes) VALUES ($1, $2, $3)
         ON CONFLICT (tenant_id, sha256) DO UPDATE SET bytes = EXCLUDED.bytes`,
        [tenantId, sha256, Buffer.from(bytes)],
      );
    },
    async get(key) {
      const { tenantId, sha256 } = parseBlobKey(key);
      const res = await pool.query<{ bytes: Buffer }>(
        `SELECT bytes FROM ${TABLE} WHERE tenant_id = $1 AND sha256 = $2`,
        [tenantId, sha256],
      );
      const row = res.rows[0];
      return row === undefined ? null : Buffer.from(row.bytes);
    },
    async has(key) {
      const { tenantId, sha256 } = parseBlobKey(key);
      const res = await pool.query(`SELECT 1 FROM ${TABLE} WHERE tenant_id = $1 AND sha256 = $2`, [tenantId, sha256]);
      return res.rows.length > 0;
    },
    async delete(key) {
      const { tenantId, sha256 } = parseBlobKey(key);
      await pool.query(`DELETE FROM ${TABLE} WHERE tenant_id = $1 AND sha256 = $2`, [tenantId, sha256]);
    },
    async *list(prefix) {
      const res = await pool.query<{ tenant_id: string; sha256: string }>(
        `SELECT tenant_id, sha256 FROM ${TABLE} ORDER BY tenant_id, sha256`,
      );
      for (const row of res.rows) {
        const key = blobObjectKey(row.tenant_id, row.sha256);
        if (key.startsWith(prefix)) yield key;
      }
    },
  };
}
