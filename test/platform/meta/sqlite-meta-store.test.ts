// SQLite-specific MetaStore behaviour: node:sqlite loads under vitest, durability, WAL,
// schema versioning, append-only activity, multi-handle visibility, and openMetaStore URLs.
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KV_INSTALL, type MetaStore } from "@draftmesh/platform/meta/meta-store";
import {
  MetaUnavailableError,
  MetaUrlError,
  openMetaStore,
} from "@draftmesh/platform/meta/open-meta-store";
import { SCHEMA_VERSION } from "@draftmesh/platform/meta/schema";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/sqlite-meta-store";

let dir: string;
const open: MetaStore[] = [];

async function track(p: Promise<MetaStore>): Promise<MetaStore> {
  const s = await p;
  open.push(s);
  return s;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dm-meta-sqlite-"));
});

afterEach(async () => {
  for (const s of open.splice(0)) await s.close().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
});

function raw(file: string): DatabaseSync {
  return new DatabaseSync(file);
}

describe("node:sqlite under vitest", () => {
  it("loads through the module and opens a store (smoke)", async () => {
    const store = await track(openSqliteMetaStore(":memory:"));
    expect(store.kind).toBe("sqlite");
    expect(typeof (await store.install.id())).toBe("string");
  });
});

describe("SQLite MetaStore", () => {
  it("a file store is durable, :memory: is not", async () => {
    const f = await track(openSqliteMetaStore(join(dir, "meta.db")));
    const m = await track(openSqliteMetaStore(":memory:"));
    expect(f.durable).toBe(true);
    expect(m.durable).toBe(false);
  });

  it("a file store runs in WAL mode with the baseline user_version", async () => {
    const file = join(dir, "meta.db");
    await track(openSqliteMetaStore(file));
    const db = raw(file);
    try {
      expect((db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).toBe("wal");
      expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    } finally {
      db.close();
    }
  });

  it("reopen persists every table, and the install id", async () => {
    const file = join(dir, "meta.db");
    const s1 = await openSqliteMetaStore(file);
    const installId = await s1.install.id();
    const o = await s1.members.create({ email: "o@example.com", displayName: "O", role: "owner", passwordHash: "h" });
    const inv = await s1.invites.create({ tokenHash: "inv", email: null, role: "editor", createdBy: o.id, expiresAt: Date.now() + 1000 });
    const sess = await s1.sessions.create({ tokenHash: "sess", memberId: o.id, csrf: "c", expiresAt: Date.now() + 1000, userAgent: null });
    const { agent, token } = await s1.createAgentWithToken({
      agent: { name: "A", role: "reader", worksFor: o.id, createdBy: o.id },
      token: { tokenHash: "tok", prefix: "dm_agt_aaaaa", name: "t", createdBy: o.id, expiresAt: null },
    });
    const ws = await s1.workspaces.create({ name: "W", store: "temp:", source: "created", createdBy: o.id });
    const act = await s1.activity.append({ actorId: o.id, actorKind: "member", action: "a.b", detail: { k: 1 } });
    const kv = await s1.kv.put("ns", "k", "v", null);
    await s1.close();

    const s2 = await track(openSqliteMetaStore(file));
    expect(await s2.install.id()).toBe(installId);
    expect(await s2.members.get(o.id)).toEqual(o);
    expect(await s2.invites.getByTokenHash("inv")).toEqual(inv);
    expect(await s2.sessions.getByTokenHash("sess")).toEqual(sess);
    expect(await s2.agents.get(agent.id)).toEqual(agent);
    expect(await s2.tokens.getByHash("tok")).toEqual(token);
    expect(await s2.workspaces.get(ws.id)).toEqual(ws);
    expect(await s2.activity.list({ limit: 10 })).toEqual([act]);
    expect(await s2.kv.get("ns", "k")).toEqual(kv);
    expect(await s2.kv.get(KV_INSTALL, "id")).not.toBeNull();
  });

  it("upgrades a version 1 file in place, keeping its rows", async () => {
    const file = join(dir, "meta.db");
    const s1 = await openSqliteMetaStore(file);
    const o = await s1.members.create({ email: "o@example.com", displayName: "O", role: "owner", passwordHash: "h" });
    await s1.close();
    // Version 1 is this schema without the tables added since.
    const db = raw(file);
    db.exec("DROP TABLE password_reset; DROP TABLE directory_user; DROP TABLE oauth_token; DROP TABLE oauth_grant; DROP TABLE registration; PRAGMA user_version = 1");
    db.close();

    const [a, b] = await Promise.all([track(openSqliteMetaStore(file)), track(openSqliteMetaStore(file))]);
    expect(await a!.members.list()).toEqual([o]);
    const asked = await b!.requestRegistration({
      now: 1, code: "C", member: { email: "a@example.com", displayName: "A", passwordHash: "x" }, emailVerified: false, maxPending: 5, expireBefore: 0,
    });
    expect(asked.ok).toBe(true);
    const check = raw(file);
    try {
      expect((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(SCHEMA_VERSION);
    } finally {
      check.close();
    }
  });

  it("refuses another application's version 1 file and leaves it untouched", async () => {
    const file = join(dir, "foreign-v1.db");
    const db = raw(file);
    db.exec("CREATE TABLE other (x INTEGER); PRAGMA user_version = 1");
    db.close();
    await expect(openSqliteMetaStore(file)).rejects.toThrow("not a DraftMesh meta store");
    const check = raw(file);
    try {
      expect((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(1);
      expect((check.prepare("SELECT name FROM sqlite_master").all() as { name: string }[]).map((t) => t.name)).toEqual(["other"]);
    } finally {
      check.close();
    }
  });

  it("refuses a file created by a newer schema", async () => {
    const file = join(dir, "meta.db");
    const s = await openSqliteMetaStore(file);
    await s.close();
    const db = raw(file);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    await expect(openSqliteMetaStore(file)).rejects.toThrow(
      `meta store was created by a newer DraftMesh (schema ${SCHEMA_VERSION + 1})`,
    );
  });

  it("refuses a foreign sqlite file (tables present, user_version 0) and leaves it untouched", async () => {
    const file = join(dir, "foreign.db");
    const db = raw(file);
    db.exec("CREATE TABLE other (x INTEGER)");
    db.close();
    await expect(openSqliteMetaStore(file)).rejects.toThrow();
    const check = raw(file);
    try {
      expect((check.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode).not.toBe("wal");
      const tables = check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
      expect(tables.map((t) => t.name)).toEqual(["other"]);
    } finally {
      check.close();
    }
  });

  it("activity is append-only: raw UPDATE and DELETE abort", async () => {
    const file = join(dir, "meta.db");
    const s = await track(openSqliteMetaStore(file));
    await s.activity.append({ actorId: null, actorKind: "system", action: "x" });
    const db = raw(file);
    try {
      expect(() => db.exec("UPDATE activity SET action = 'y'")).toThrow(/activity is append-only/);
      expect(() => db.exec("DELETE FROM activity")).toThrow(/activity is append-only/);
    } finally {
      db.close();
    }
    expect((await s.activity.list({ limit: 10 }))[0]?.action).toBe("x");
  });

  it("two handles on one file see each other's writes", async () => {
    const file = join(dir, "meta.db");
    const a = await track(openSqliteMetaStore(file));
    const b = await track(openSqliteMetaStore(file));
    const m = await a.members.create({ email: "x@example.com", displayName: "X", role: "editor" });
    expect(await b.members.get(m.id)).toEqual(m);
    await b.kv.put("ns", "k", "from-b", null);
    expect((await a.kv.get("ns", "k"))?.value).toBe("from-b");
    expect(await a.install.id()).toBe(await b.install.id());
  });
});

describe("openMetaStore", () => {
  it("sqlite:<relative> resolves against baseDir and creates parent dirs", async () => {
    const s = await track(openMetaStore("sqlite:./x/meta.db", { baseDir: dir }));
    expect(s.durable).toBe(true);
    expect(existsSync(join(dir, "x", "meta.db"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("meta.db and its -wal/-shm are 0600 in a 0700 directory DraftMesh created", async () => {
    const s = await track(openMetaStore("sqlite:./private/nested/meta.db", { baseDir: dir }));
    await s.kv.put(KV_INSTALL, "probe", "x", null);
    const mode = (p: string): number => statSync(p).mode & 0o777;
    expect(mode(join(dir, "private"))).toBe(0o700);
    expect(mode(join(dir, "private", "nested"))).toBe(0o700);
    const file = join(dir, "private", "nested", "meta.db");
    expect(mode(file)).toBe(0o600);
    for (const side of [`${file}-wal`, `${file}-shm`]) {
      if (existsSync(side)) expect(mode(side), side).toBe(0o600);
    }
  });

  it.skipIf(process.platform === "win32")("an existing world-readable meta.db is tightened to 0600 on open", async () => {
    const file = join(dir, "meta.db");
    writeFileSync(file, "");
    chmodSync(file, 0o644);
    await track(openMetaStore("sqlite:./meta.db", { baseDir: dir }));
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("sqlite::memory: opens a non-durable store", async () => {
    const s = await track(openMetaStore("sqlite::memory:", { baseDir: dir }));
    expect(s.durable).toBe(false);
  });

  it("postgres URLs → MetaUnavailableError", async () => {
    for (const url of ["postgres://u@h/db", "postgresql://u@h/db"]) {
      const err = await openMetaStore(url, { baseDir: dir }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MetaUnavailableError);
      expect((err as MetaUnavailableError).code).toBe("meta_unavailable");
      expect((err as Error).message).toBe("MetaStore postgres: is not available yet; use sqlite:");
    }
  });

  it("other schemes and malformed URLs → MetaUrlError", async () => {
    for (const url of ["mysql://u@h/db", "meta.db", "sqlite:"]) {
      const err = await openMetaStore(url, { baseDir: dir }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MetaUrlError);
      expect((err as MetaUrlError).code).toBe("meta_url_invalid");
    }
  });
});
