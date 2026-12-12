// @draftmesh/store-postgres against a real Postgres (no platform migrations):
// schema namespace, sealing at rest, workspace isolation, reopen, and the
// open-time refusals. Skips cleanly when Docker is absent.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { ulid } from "ulid";
import type { OpenedStore, PostgresEncryption, StoreOpenContext } from "@draftmesh/store-kit/adapter";
import { StoreOpenError } from "@draftmesh/store-kit/adapter";
import { ensureVersionStoreSchema, openPostgresStore } from "@draftmesh/store-postgres";
import { storePoolConfig } from "@draftmesh/store-postgres/pools";
import { dockerAvailable } from "../helpers/docker.js";
import { startPostgres } from "../helpers/pg.js";

const docker = await dockerAvailable();

const AUTHOR = { name: "Store Test", email: "store-test@draftmesh.internal" };

describe.skipIf(!docker)("@draftmesh/store-postgres (Docker)", () => {
  let connectionString = "";
  let stop: (() => Promise<void>) | undefined;
  let admin: pg.Pool;

  beforeAll(async () => {
    const started = await startPostgres();
    connectionString = started.connectionString;
    stop = started.stop;
    admin = new pg.Pool({ connectionString, max: 2 });
  }, 180_000);

  afterAll(async () => {
    await admin?.end();
    await stop?.();
  });

  const ctx = (workspaceId: string, env: Record<string, string> = {}): StoreOpenContext => ({
    workspaceId,
    workspaceName: "w",
    env,
    log: () => {},
  });

  const open = (
    installId: string,
    workspaceId: string,
    encryption: PostgresEncryption = "none",
    env: Record<string, string> = {},
  ): Promise<OpenedStore> =>
    openPostgresStore({
      location: { connectionString, encryption, kmsKeyArn: null },
      installId,
      ctx: ctx(workspaceId, env),
    });

  it("schema: concurrent ensures are safe, tables live only in draftmesh_store, public is untouched", async () => {
    await admin.query(`CREATE TABLE public.document (id integer PRIMARY KEY, title text NOT NULL)`);
    await admin.query(`INSERT INTO public.document (id, title) VALUES (1, 'keep me')`);
    const a = new pg.Pool(storePoolConfig(connectionString));
    const b = new pg.Pool(storePoolConfig(connectionString));
    try {
      await Promise.all([ensureVersionStoreSchema(a), ensureVersionStoreSchema(b), ensureVersionStoreSchema(a)]);
    } finally {
      await a.end();
      await b.end();
    }
    const tables = await admin.query<{ table_schema: string; table_name: string }>(
      `SELECT table_schema, table_name FROM information_schema.tables
        WHERE table_schema IN ('public', 'draftmesh_store') ORDER BY table_schema, table_name`,
    );
    const pub = tables.rows.filter((r) => r.table_schema === "public").map((r) => r.table_name);
    const mine = tables.rows.filter((r) => r.table_schema === "draftmesh_store").map((r) => r.table_name);
    expect(pub).toEqual(["document"]);
    for (const t of ["workspace_commit", "document", "document_version", "version_alias", "tenant", "tenant_key", "dm_store_blob"]) {
      expect(mine).toContain(t);
    }
    const cols = await admin.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'document' ORDER BY column_name`,
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual(["id", "title"]);
    const fks = await admin.query(
      `SELECT 1 FROM information_schema.table_constraints
        WHERE table_schema = 'draftmesh_store' AND constraint_type = 'FOREIGN KEY'`,
    );
    expect(fks.rows).toEqual([]);

    // A store open on top still works and writes nothing to public.
    const store = await open(ulid(), ulid());
    try {
      await store.backend.commit({ files: { "a.md": "A\n" }, message: "a", author: AUTHOR });
    } finally {
      await store.close();
    }
    const still = await admin.query(`SELECT id, title FROM public.document`);
    expect(still.rows).toEqual([{ id: 1, title: "keep me" }]);
  });

  it("encryption local: stored bytes are sealed; a wrong key on reopen fails typed, never garbage", async () => {
    const installId = ulid();
    const workspaceId = ulid();
    const plaintext = `# Secret\n\nneedle-${randomBytes(8).toString("hex")}\n`;
    const key = { DRAFTMESH_STORE_KEY: randomBytes(32).toString("base64") };
    const store = await open(installId, workspaceId, "local", key);
    try {
      await store.backend.commit({ files: { "s.md": plaintext }, message: "s", author: AUTHOR });
      expect(String(await store.backend.readFile!("main", "s.md"))).toBe(plaintext);
    } finally {
      await store.close();
    }
    const rows = await admin.query<{ bytes: Buffer }>(
      `SELECT b.bytes FROM draftmesh_store.dm_store_blob b
         JOIN draftmesh_store.document_version v ON v.blob_sha256 = b.sha256
        WHERE v.tenant_id = $1 AND v.workspace_id = $2`,
      [installId, workspaceId],
    );
    expect(rows.rows.length).toBe(1);
    expect(rows.rows[0]!.bytes.includes(Buffer.from("needle-"))).toBe(false);

    // The right key still reads after reopen.
    const again = await open(installId, workspaceId, "local", key);
    try {
      expect(String(await again.backend.readFile!("main", "s.md"))).toBe(plaintext);
    } finally {
      await again.close();
    }

    const wrong = await open(installId, workspaceId, "local", { DRAFTMESH_STORE_KEY: randomBytes(32).toString("base64") });
    try {
      const err = await wrong.backend.readFile!("main", "s.md").then(
        (v) => ({ value: v }),
        (e: unknown) => e,
      );
      expect(err).toMatchObject({ name: "SealedBlobError", code: "corrupt" });
      expect(String((err as Error).message)).not.toContain("needle-");
    } finally {
      await wrong.close();
    }
  });

  it("encryption none stores the plaintext (the local case above is not vacuous)", async () => {
    const installId = ulid();
    const workspaceId = ulid();
    const store = await open(installId, workspaceId);
    try {
      await store.backend.commit({ files: { "p.md": "plain-needle\n" }, message: "p", author: AUTHOR });
    } finally {
      await store.close();
    }
    const rows = await admin.query<{ bytes: Buffer }>(
      `SELECT b.bytes FROM draftmesh_store.dm_store_blob b
         JOIN draftmesh_store.document_version v ON v.blob_sha256 = b.sha256
        WHERE v.tenant_id = $1 AND v.workspace_id = $2`,
      [installId, workspaceId],
    );
    expect(rows.rows.map((r) => r.bytes.toString("utf8"))).toEqual(["plain-needle\n"]);
  });

  it("two workspaces in one database are isolated; closing one keeps the other working", async () => {
    const installId = ulid();
    const a = await open(installId, ulid());
    const b = await open(installId, ulid());
    try {
      await a.backend.commit({ files: { "a.md": "only in A\n" }, message: "a", author: AUTHOR });
      expect(await b.backend.head()).toBeNull();
      expect((await b.backend.log({ limit: 10 })).entries).toEqual([]);

      // B cannot commit A's bytes by address (the per-workspace blob scope).
      const oid = await a.backend.pathOidAt!("main", "a.md");
      expect(oid).not.toBeNull();
      await expect(
        b.backend.commit({
          files: {},
          staged: { "x.md": { oid: oid!, bytes: 10, encoding: "text" } },
          message: "steal",
          author: AUTHOR,
        }),
      ).rejects.toThrow();
      expect(await b.backend.head()).toBeNull();

      await a.close();
      await b.backend.commit({ files: { "b.md": "B\n" }, message: "b", author: AUTHOR });
      expect(String(await b.backend.readFile!("main", "b.md"))).toBe("B\n");
      expect((await b.backend.log({ limit: 10 })).entries.length).toBe(1);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("reopen on a new pool sees the same head and history", async () => {
    const installId = ulid();
    const workspaceId = ulid();
    const first = await open(installId, workspaceId);
    let head: string | null;
    let log: unknown;
    try {
      await first.backend.commit({ files: { "a.md": "1\n" }, message: "one", author: AUTHOR });
      await first.backend.commit({ files: { "a.md": "2\n" }, message: "two", author: AUTHOR });
      head = await first.backend.head();
      log = await first.backend.log({ limit: 10 });
    } finally {
      await first.close();
      await first.close(); // idempotent
    }
    const second = await open(installId, workspaceId);
    try {
      expect(await second.backend.head()).toBe(head);
      expect(await second.backend.log({ limit: 10 })).toEqual(log);
      expect(String(await second.backend.readFile!("main", "a.md"))).toBe("2\n");
    } finally {
      await second.close();
    }
  });

  it("a wrong password is unauthorized and the message never carries it", async () => {
    const url = new URL(connectionString);
    url.password = "hunter2-wrong";
    const err = await openPostgresStore({
      location: { connectionString: url.toString(), encryption: "none", kmsKeyArn: null },
      installId: ulid(),
      ctx: ctx(ulid()),
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(StoreOpenError);
    expect((err as StoreOpenError).reason).toBe("unauthorized");
    expect((err as Error).message).not.toContain("hunter2");
    expect((err as Error).message).not.toContain(`${url.username}:`);
    expect((err as Error).message).not.toContain("@");
    expect((err as Error).message).toContain(`${url.hostname}/`);
  });
});
