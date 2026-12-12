// ---------------------------------------------------------------------------
// The drizzle table definitions OSS code queries through drizzle: only
// `tenant_key`, which the Postgres store's key sealing reads and writes
// (`apps/server/src/store/tenant-keys.ts`). The tables themselves are created
// by `@draftmesh/store-postgres` (`packages/stores/postgres/src/schema.ts`),
// with no foreign keys; the `tenant` row the key mint checks is read through
// raw SQL, so it has no definition here.
// ---------------------------------------------------------------------------

import { check, customType, primaryKey, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const tsTz = (name: string) => timestamp(name, { withTimezone: true });

/** Raw `bytea`, which drizzle has no built-in column type for. */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/**
 * A tenant's data-encryption keys, WRAPPED by the key-wrapping key: the
 * plaintext DEK exists only in the wrapper's response and a short-lived
 * process cache. At most one row per tenant is active (`retired_at IS NULL`);
 * a retired key still opens the blobs it sealed.
 */
export const tenantKey = pgTable(
  "tenant_key",
  {
    tenant_id: text("tenant_id").notNull(),
    dek_id: text("dek_id").notNull(),
    wrapped_dek: bytea("wrapped_dek").notNull(),
    kms_key_arn: text("kms_key_arn").notNull(),
    created_at: tsTz("created_at").notNull().defaultNow(),
    retired_at: tsTz("retired_at"),
  },
  (t) => [
    primaryKey({ name: "tenant_key_pkey", columns: [t.tenant_id, t.dek_id] }),
    uniqueIndex("tenant_key_active_idx").on(t.tenant_id).where(sql`${t.retired_at} IS NULL`),
    check("tenant_key_kms_key_arn_check", sql`${t.kms_key_arn} <> ''`),
  ]
);
