// Named datastores: GET / POST / DELETE /v1/instance/datastores (the wire contract), with the owner
// gate, the operator switch, and no store URL or credential in any body, error or activity row.
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import type { OssCaller } from "@draftmesh/server/oss/identity";

import { createDatastoreCatalog, DATASTORES_KV_KEY, DATASTORES_KV_NAMESPACE } from "../../src/oss/datastores.js";
import { createInstanceAdmin } from "../../src/oss/instance-admin.js";
import { createInstanceRoutes, DATASTORES_DISABLED_REFUSAL } from "../../src/oss/instance-routes.js";
import { createStoreRegistry, type StoreLoaders } from "../../src/oss/store-url.js";

const ORIGIN = "http://127.0.0.1:4400";
const SECRET = "s3cr3t-pw";
const SECRET_URL = `postgres://dsuser:${SECRET}@db.example.com/notes`;

type CallerKey = "owner" | "editor" | "commenter" | "agent";

interface Harness {
  meta: MetaStore;
  base: string;
  server: http.Server;
  dir: string;
  owner: MemberRecord;
}

const harnesses: Harness[] = [];
let h: Harness;

/** Adapter loaders that never touch a real adapter package: s3 is "not installed". */
const loaders: Partial<StoreLoaders> = {
  fs: async () => ({}) as Awaited<ReturnType<StoreLoaders["fs"]>>,
  postgres: async () => ({}) as Awaited<ReturnType<StoreLoaders["postgres"]>>,
  github: async () => ({}) as Awaited<ReturnType<StoreLoaders["github"]>>,
  s3: async () => {
    throw new Error("Cannot find package '@draftmesh/store-s3'");
  },
};

async function boot(opts: { manageable?: boolean; defaultStore?: string } = {}): Promise<Harness> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "dm-ds-routes-")));
  const meta = await openSqliteMetaStore(":memory:");
  const owner = await meta.members.create({ email: "owner@example.com", displayName: "Owner", role: "owner", passwordHash: "h-o" });
  const editor = await meta.members.create({ email: "editor@example.com", displayName: "Editor", role: "editor", passwordHash: "h-e" });
  const commenter = await meta.members.create({ email: "c@example.com", displayName: "Commenter", role: "commenter", passwordHash: "h-c" });
  const admin = createInstanceAdmin({ meta, publicOrigin: () => ORIGIN, providerKind: "builtin" });
  const seeded = await admin.createAgent({ name: "bot", role: "collaborator", worksFor: owner.id, createdBy: owner.id });
  const registry = createStoreRegistry({ baseDir: dir, installId: "install-1", env: {}, loaders });
  let clock = 1_000;
  const routes = createInstanceRoutes({
    admin,
    meta,
    providerKind: "builtin",
    now: () => clock++,
    datastores: {
      catalog: createDatastoreCatalog({ meta, now: () => clock++ }),
      registry,
      defaultStore: opts.defaultStore ?? "file:./.draftmesh/workspaces/{id}",
      manageable: opts.manageable ?? true,
    },
  });

  const callerFor = async (key: string | undefined): Promise<OssCaller> => {
    if (key === "agent") {
      return { kind: "agent", agent: (await meta.agents.get(seeded.agent.id))!, token: seeded.token };
    }
    const ids: Record<string, string> = { owner: owner.id, editor: editor.id, commenter: commenter.id };
    const member = await meta.members.get(ids[key ?? "owner"] ?? owner.id);
    return { kind: "member", via: "session", member: member!, sessionId: "s-test" };
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const caller = await callerFor(req.headers["x-test-caller"] as string | undefined);
      if (!(await routes(req, res, caller))) {
        req.resume();
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: "not_found", front: true }));
      }
    })().catch((err: unknown) => {
      res.writeHead(599);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const out: Harness = { meta, base: `http://127.0.0.1:${port}`, server, dir, owner };
  harnesses.push(out);
  return out;
}

afterEach(async () => {
  for (const x of harnesses.splice(0)) {
    await new Promise<void>((resolve) => x.server.close(() => resolve()));
    await x.meta.close();
    fs.rmSync(x.dir, { recursive: true, force: true });
  }
});

interface Reply {
  status: number;
  text: string;
  body: Record<string, unknown>;
}

async function call(as: CallerKey, method: string, urlPath: string, body?: unknown): Promise<Reply> {
  const init: RequestInit = { method, headers: { "x-test-caller": as, "content-type": "application/json" } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(`${h.base}${urlPath}`, init);
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }
  return { status: res.status, text, body: parsed };
}

const ROUTE = "/v1/instance/datastores";

async function activityText(): Promise<string> {
  return JSON.stringify(await h.meta.activity.list({ limit: 1000 }));
}

describe("/v1/instance/datastores", () => {
  it("GET lists the built-in default first, then added ones in createdAt order, for any member", async () => {
    h = await boot();
    const empty = await call("commenter", "GET", ROUTE);
    expect(empty.status, empty.text).toBe(200);
    expect(empty.body).toEqual({
      datastores: [
        { id: "default", name: "Default", kind: "file", durable: true, label: expect.any(String), builtin: true, createdAt: null },
      ],
      manageable: true,
    });

    const a = await call("owner", "POST", ROUTE, { name: "Archive", store: "file:./archive" });
    expect(a.status, a.text).toBe(201);
    const b = await call("owner", "POST", ROUTE, { name: "Scratch", store: "temp:" });
    expect(b.status, b.text).toBe(201);
    expect(b.body["datastore"]).toEqual({
      id: expect.stringMatching(/^ds-/),
      name: "Scratch",
      kind: "temp",
      durable: false,
      label: "temporary memory store",
      builtin: false,
      createdAt: expect.any(Number),
    });

    const listed = await call("editor", "GET", ROUTE);
    expect(listed.status).toBe(200);
    const rows = listed.body["datastores"] as Array<Record<string, unknown>>;
    expect(rows.map((r) => r["name"])).toEqual(["Default", "Archive", "Scratch"]);
    expect(rows[1]).toMatchObject({ kind: "file", durable: true, label: 'local folder "archive"', builtin: false });
    // Field by field: no store URL, ever.
    for (const r of rows) expect(Object.keys(r).sort()).toEqual(["builtin", "createdAt", "durable", "id", "kind", "label", "name"]);
    expect(listed.text).not.toContain(h.dir);
  });

  it("POST is owner-only; editors, commenters and agents are refused and nothing is stored", async () => {
    h = await boot();
    for (const who of ["editor", "commenter"] as const) {
      const r = await call(who, "POST", ROUTE, { name: "X", store: "temp:" });
      expect(r.status, who).toBe(403);
      expect(r.body).toMatchObject({ code: "forbidden", reason: "capability_too_low" });
    }
    const agent = await call("agent", "POST", ROUTE, { name: "X", store: "temp:" });
    expect(agent.status).toBe(403);
    expect(agent.body).toMatchObject({ reason: "api_token_not_permitted" });
    const agentGet = await call("agent", "GET", ROUTE);
    expect(agentGet.status).toBe(403);
    expect(await h.meta.kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY)).toBeNull();
  });

  it("DELETE is owner-only", async () => {
    h = await boot();
    const created = await call("owner", "POST", ROUTE, { name: "X", store: "temp:" });
    const id = (created.body["datastore"] as { id: string }).id;
    for (const who of ["editor", "commenter"] as const) {
      const r = await call(who, "DELETE", `${ROUTE}/${id}`);
      expect(r.status, who).toBe(403);
      expect(r.body).toMatchObject({ reason: "capability_too_low" });
    }
    expect((await call("agent", "DELETE", `${ROUTE}/${id}`)).status).toBe(403);
    expect(((await call("owner", "GET", ROUTE)).body["datastores"] as unknown[]).length).toBe(2);
  });

  it("validates the name: trimmed, 1 to 80 characters, no control characters, not default", async () => {
    h = await boot();
    for (const name of ["", "   ", "x".repeat(81), "a\nb", "default", " DEFAULT ", 7]) {
      const r = await call("owner", "POST", ROUTE, { name, store: "temp:" });
      expect(r.status, JSON.stringify(name)).toBe(400);
      expect(r.body).toMatchObject({ code: "bad_request", detail: expect.any(String) });
    }
    const ok = await call("owner", "POST", ROUTE, { name: "  Trimmed  ", store: "temp:" });
    expect((ok.body["datastore"] as { name: string }).name).toBe("Trimmed");
  });

  it("refuses unknown body fields and a missing store", async () => {
    h = await boot();
    expect((await call("owner", "POST", ROUTE, { name: "X", store: "temp:", extra: 1 })).status).toBe(400);
    expect((await call("owner", "POST", ROUTE, { name: "X" })).status).toBe(400);
    expect((await call("owner", "POST", ROUTE, { name: "X", store: 3 })).status).toBe(400);
  });

  it("a taken name (case-insensitive) is already_exists", async () => {
    h = await boot();
    expect((await call("owner", "POST", ROUTE, { name: "Prod", store: "temp:" })).status).toBe(201);
    const r = await call("owner", "POST", ROUTE, { name: "pROD", store: "temp:other" });
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "already_exists" });
  });

  it("refuses the options that would send the server's secrets where the caller says, and the {id} template", async () => {
    h = await boot();
    const refused = [
      "github:acme/docs?tokenEnv=DRAFTMESH_POSTGRES_URL",
      "github:acme/docs?apiUrl=https://git.example.com/api/v3",
      "github:acme/docs?apiUrl=https://git.example.com&tokenEnv=AWS_SECRET_ACCESS_KEY",
      "file:/srv/{id}/..",
      "file:{id}/..",
      "s3://team-docs/{id}",
      "s3://team-docs/a#b",
      // No password of its own: the driver would fall back to the server's PGPASSWORD.
      "postgres://db.example.com/notes",
      "postgres://app@db.example.com/notes",
      "postgres://app:@db.example.com/notes",
    ];
    for (const store of refused) {
      const r = await call("owner", "POST", ROUTE, { name: "Nope", store });
      expect(r.status, store).toBe(400);
      expect(r.body["code"]).toBe("bad_request");
    }
    expect(await h.meta.kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY)).toBeNull();
    // The plain forms stay allowed.
    expect((await call("owner", "POST", ROUTE, { name: "Gh", store: "github:acme/docs/handbook#main" })).status).toBe(201);
    // An S3 endpoint is allowed (409 here only when the optional S3 package is not installed).
    const s3 = await call("owner", "POST", ROUTE, { name: "S3", store: "s3://team-docs/drafts?endpoint=https://s3.example.com&region=eu-west-1" });
    expect([201, 409]).toContain(s3.status);
  });

  it("an invalid store URL is bad_request with the masked StoreUrlError message, and is not stored", async () => {
    h = await boot();
    const r = await call("owner", "POST", ROUTE, { name: "Bad", store: `postgres://dsuser:${SECRET}@/notes?password=${SECRET}x` });
    expect(r.status, r.text).toBe(400);
    expect(r.body["code"]).toBe("bad_request");
    expect(String(r.body["detail"])).toMatch(/^That store is not valid/);
    expect(r.text).not.toContain(SECRET);
    // A keyword DSN or JDBC URL is not URL-shaped, so masking would miss it: the detail never quotes the input.
    for (const pasted of [`host=db.internal user=app password=${SECRET}`, `jdbc:postgresql://db.internal/app?user=app&password=${SECRET}`]) {
      const dsn = await call("owner", "POST", ROUTE, { name: "Dsn", store: pasted });
      expect(dsn.status).toBe(400);
      expect(dsn.text).not.toContain(SECRET);
      expect(dsn.text).not.toContain("db.internal");
    }
    const junk = await call("owner", "POST", ROUTE, { name: "Junk", store: "ftp://example.com/x" });
    expect(junk.status).toBe(400);
    expect(await h.meta.kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY)).toBeNull();
    expect(await activityText()).not.toContain("datastore.created");
  });

  it("a store whose adapter package will not load is feature_unavailable 409, naming the package", async () => {
    h = await boot();
    const r = await call("owner", "POST", ROUTE, { name: "Bucket", store: "s3://team-docs/drafts" });
    expect(r.status, r.text).toBe(409);
    expect(r.body).toMatchObject({ code: "feature_unavailable" });
    expect(String(r.body["detail"])).toContain("@draftmesh/store-s3");
    expect(await h.meta.kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY)).toBeNull();
  });

  it("never returns or records the store URL or its credential (postgres://user:secret@host/db)", async () => {
    h = await boot();
    const created = await call("owner", "POST", ROUTE, { name: "Team DB", store: SECRET_URL });
    expect(created.status, created.text).toBe(201);
    expect(created.body["datastore"]).toMatchObject({ kind: "postgres", durable: true, label: "Postgres db.example.com/notes" });
    const id = (created.body["datastore"] as { id: string }).id;
    const listed = await call("owner", "GET", ROUTE);
    const removed = await call("owner", "DELETE", `${ROUTE}/${id}`);
    expect(removed.status).toBe(200);
    for (const text of [created.text, listed.text, removed.text, await activityText()]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(SECRET_URL);
      expect(text).not.toContain("dsuser");
    }
    const rows = await h.meta.activity.list({ limit: 100 });
    const createdRow = rows.find((r) => r.action === "datastore.created");
    const removedRow = rows.find((r) => r.action === "datastore.removed");
    expect(createdRow).toMatchObject({ actorId: h.owner.id, actorKind: "member", detail: { datastoreId: id, name: "Team DB", kind: "postgres" } });
    expect(removedRow).toMatchObject({ actorId: h.owner.id, detail: { datastoreId: id, name: "Team DB", kind: "postgres" } });
    expect(Object.keys(createdRow!.detail!).sort()).toEqual(["datastoreId", "kind", "name"]);
  });

  it("DELETE: default is bad_request, an unknown id not_found, an added one 200 { ok: true }", async () => {
    h = await boot();
    const d = await call("owner", "DELETE", `${ROUTE}/default`);
    expect(d.status).toBe(400);
    expect(d.body["code"]).toBe("bad_request");
    const unknown = await call("owner", "DELETE", `${ROUTE}/ds-nope`);
    expect(unknown.status).toBe(404);
    expect(unknown.body["code"]).toBe("not_found");
    expect(unknown.body["front"]).toBeUndefined();
    const created = await call("owner", "POST", ROUTE, { name: "X", store: "temp:" });
    const id = (created.body["datastore"] as { id: string }).id;
    const removed = await call("owner", "DELETE", `${ROUTE}/${id}`);
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ ok: true });
    expect(((await call("owner", "GET", ROUTE)).body["datastores"] as unknown[]).length).toBe(1);
  });

  it("the operator switch off: POST and DELETE are feature_unavailable 409; GET lists with manageable false", async () => {
    h = await boot();
    const created = await call("owner", "POST", ROUTE, { name: "Kept", store: "temp:" });
    const id = (created.body["datastore"] as { id: string }).id;
    // Same MetaStore, a server restarted with the switch off.
    const meta = h.meta;
    const off = createInstanceRoutes({
      admin: createInstanceAdmin({ meta, publicOrigin: () => ORIGIN, providerKind: "builtin" }),
      meta,
      providerKind: "builtin",
      datastores: {
        catalog: createDatastoreCatalog({ meta }),
        registry: createStoreRegistry({ baseDir: h.dir, installId: "install-1", env: {}, loaders }),
        defaultStore: "temp:",
        manageable: false,
      },
    });
    h.server.removeAllListeners("request");
    h.server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      void (async () => {
        const member = (await meta.members.get(h.owner.id))!;
        if (!(await off(req, res, { kind: "member", via: "session", member, sessionId: "s" }))) {
          res.writeHead(404);
          res.end();
        }
      })();
    });

    const post = await call("owner", "POST", ROUTE, { name: "New", store: "temp:" });
    expect(post.status).toBe(409);
    expect(post.body).toMatchObject({ code: "feature_unavailable", detail: DATASTORES_DISABLED_REFUSAL });
    const del = await call("owner", "DELETE", `${ROUTE}/${id}`);
    expect(del.status).toBe(409);
    expect(del.body).toMatchObject({ code: "feature_unavailable" });
    const get = await call("owner", "GET", ROUTE);
    expect(get.status).toBe(200);
    expect(get.body["manageable"]).toBe(false);
    expect((get.body["datastores"] as Array<{ name: string }>).map((r) => r.name)).toEqual(["Default", "Kept"]);
  });

  it("a non-owner hits the owner gate before the switch (capability_too_low even when off)", async () => {
    h = await boot({ manageable: false });
    const r = await call("editor", "POST", ROUTE, { name: "X", store: "temp:" });
    expect(r.status).toBe(403);
    expect(r.body).toMatchObject({ reason: "capability_too_low" });
  });

  it("is not served when the host wires no datastores", async () => {
    h = await boot();
    const meta = h.meta;
    const bare = createInstanceRoutes({
      admin: createInstanceAdmin({ meta, publicOrigin: () => ORIGIN, providerKind: "builtin" }),
      meta,
      providerKind: "builtin",
    });
    h.server.removeAllListeners("request");
    h.server.on("request", (req: http.IncomingMessage, res: http.ServerResponse) => {
      void (async () => {
        const member = (await meta.members.get(h.owner.id))!;
        if (!(await bare(req, res, { kind: "member", via: "session", member, sessionId: "s" }))) {
          req.resume();
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ front: true }));
        }
      })();
    });
    const r = await call("owner", "GET", ROUTE);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ front: true });
  });

  it("a corrupt catalog row lists only the default, and a create is refused without overwriting it", async () => {
    h = await boot();
    const bad = `{"v":1,"datastores":[{"store":"${SECRET_URL}"`;
    await h.meta.kv.put(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY, bad, null);
    const get = await call("owner", "GET", ROUTE);
    expect(get.status).toBe(200);
    expect((get.body["datastores"] as unknown[]).length).toBe(1);
    const post = await call("owner", "POST", ROUTE, { name: "New", store: "temp:" });
    expect(post.status).toBe(500);
    expect(post.text).not.toContain(SECRET);
    expect((await h.meta.kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY))!.value).toBe(bad);
  });
});
