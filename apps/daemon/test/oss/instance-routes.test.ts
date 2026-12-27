import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  MetaConflictError,
  type AgentRecord,
  type MemberRecord,
  type MetaStore,
  type TokenRecord,
} from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import type { OssCaller } from "@draftmesh/server/oss/identity";
import { hashSessionToken, mintSessionToken } from "@draftmesh/server/auth/session-token";
import type { AuthProviderKind } from "@draftmesh/server/auth/provider";

import { createInstanceAdmin } from "../../src/oss/instance-admin.js";
import { createInstanceRoutes, MAX_INSTANCE_BODY_BYTES, SIGN_IN_TO_CHANGE_PEOPLE } from "../../src/oss/instance-routes.js";
import { createScimDirectory } from "../../src/oss/scim/directory.js";

const ORIGIN = "http://127.0.0.1:4400";

type CallerKey = "owner" | "owner-pat" | "owner2" | "editor" | "commenter" | "agent";

interface Harness {
  meta: MetaStore;
  base: string;
  server: http.Server;
  members: Record<Exclude<CallerKey, "agent" | "owner-pat">, MemberRecord>;
  agent: AgentRecord;
  agentToken: TokenRecord;
  agentRaw: string;
}

let h: Harness;

async function boot(providerKind: AuthProviderKind = "builtin", withSecondOwner = false, allowRegistration = false): Promise<Harness> {
  const meta = await openSqliteMetaStore(":memory:");
  const owner = await meta.members.create({ email: "owner@example.com", displayName: "Owner", role: "owner", passwordHash: "secret-hash-owner" });
  const owner2 = withSecondOwner
    ? await meta.members.create({ email: "owner2@example.com", displayName: "Owner Two", role: "owner", passwordHash: "secret-hash-2" })
    : await meta.members.create({ email: "spare@example.com", displayName: "Spare", role: "commenter", passwordHash: "secret-hash-s" });
  const editor = await meta.members.create({ email: "editor@example.com", displayName: "Editor", role: "editor", passwordHash: "secret-hash-e" });
  const commenter = await meta.members.create({ email: "commenter@example.com", displayName: "Commenter", role: "commenter", passwordHash: "secret-hash-c" });
  const admin = createInstanceAdmin({ meta, publicOrigin: () => ORIGIN, providerKind });
  const seeded = await admin.createAgent({ name: "seed-bot", worksFor: owner.id, createdBy: owner.id });
  const scim = createScimDirectory({ meta, revokeCredentials: async () => undefined, log: () => undefined });
  const routes = createInstanceRoutes({
    admin, meta, providerKind, allowRegistration,
    ...(providerKind === "oidc" ? { directory: { url: () => `${ORIGIN}/scim/v2`, scim } } : {}),
  });

  const callerFor = async (key: string | undefined): Promise<OssCaller> => {
    if (key === "agent") {
      const agent = await meta.agents.get(seeded.agent.id);
      return { kind: "agent", agent: agent!, token: seeded.token };
    }
    if (key === "owner-pat") {
      const { token } = await admin.mintPat({ member: owner, name: "laptop", ttlDays: null });
      return { kind: "member", via: "pat", member: (await meta.members.get(owner.id))!, token };
    }
    const ids: Record<string, string> = { owner: owner.id, owner2: owner2.id, editor: editor.id, commenter: commenter.id };
    const member = await meta.members.get(ids[key ?? "owner"] ?? owner.id);
    return { kind: "member", via: "session", member: member!, sessionId: "s-test" };
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      const caller = await callerFor(req.headers["x-test-caller"] as string | undefined);
      const handled = await routes(req, res, caller);
      if (!handled) {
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
  return {
    meta,
    base: `http://127.0.0.1:${port}`,
    server,
    members: { owner, owner2, editor, commenter },
    agent: seeded.agent,
    agentToken: seeded.token,
    agentRaw: seeded.rawToken,
  };
}

async function shutdown(x: Harness): Promise<void> {
  await new Promise<void>((resolve) => x.server.close(() => resolve()));
  await x.meta.close();
}

interface Reply {
  status: number;
  text: string;
  body: Record<string, unknown>;
  headers: Headers;
}

async function call(as: CallerKey, method: string, path: string, body?: unknown, rawBody?: string): Promise<Reply> {
  const init: RequestInit = { method, headers: { "x-test-caller": as, "content-type": "application/json" } };
  if (rawBody !== undefined) init.body = rawBody;
  else if (body !== undefined) init.body = JSON.stringify(body);
  const res = await fetch(`${h.base}${path}`, init);
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    parsed = {};
  }
  return { status: res.status, text, body: parsed, headers: res.headers };
}

describe("instance routes", () => {
  beforeEach(async () => {
    h = await boot();
  });
  afterEach(async () => {
    await shutdown(h);
  });

  describe("agents can never call them", () => {
    const table: Array<[string, string, unknown?]> = [
      ["GET", "/v1/instance/members"],
      ["PATCH", "/v1/instance/members/01XXXXXXXXXXXXXXXXXXXXXXXX", { role: "editor" }],
      ["POST", "/v1/instance/invites", { role: "editor" }],
      ["GET", "/v1/instance/invites"],
      ["GET", "/v1/instance/registrations"],
      ["POST", "/v1/instance/registrations/01XXXXXXXXXXXXXXXXXXXXXXXX", { role: "editor" }],
      ["DELETE", "/v1/instance/registrations/01XXXXXXXXXXXXXXXXXXXXXXXX"],
      ["DELETE", "/v1/instance/invites/01XXXXXXXXXXXXXXXXXXXXXXXX"],
      ["POST", "/v1/instance/agents", { name: "evil" }],
      ["GET", "/v1/instance/agents"],
      ["PATCH", "/v1/instance/agents/agent-xxx", { disabled: true }],
      ["POST", "/v1/instance/tokens", { name: "mine" }],
      ["GET", "/v1/instance/tokens"],
      ["GET", "/v1/instance/tokens?all=1"],
      ["DELETE", "/v1/instance/tokens/01XXXXXXXXXXXXXXXXXXXXXXXX"],
      ["GET", "/v1/instance/foo"],
      ["POST", "/v1/instance/members"],
    ];
    for (const [method, path, body] of table) {
      it(`${method} ${path} → 403 api_token_not_permitted`, async () => {
        const r = await call("agent", method, path, body);
        expect(r.status).toBe(403);
        expect(r.body["code"]).toBe("forbidden");
        expect(r.body["reason"]).toBe("api_token_not_permitted");
        expect(r.headers.get("cache-control")).toBe("no-store");
      });
    }

    it("creates nothing for an agent", async () => {
      await call("agent", "POST", "/v1/instance/agents", { name: "evil" });
      await call("agent", "POST", "/v1/instance/tokens", { name: "evil" });
      expect((await h.meta.agents.list()).map((a) => a.name)).toEqual(["seed-bot"]);
      expect((await h.meta.tokens.list()).filter((t) => t.kind === "pat")).toEqual([]);
    });
  });

  describe("an owner's personal token cannot change who the people are", () => {
    it("refuses every member, invite and request-to-join change, and changes nothing", async () => {
      const editorId = h.members.editor.id;
      const invite = await call("owner", "POST", "/v1/instance/invites", { role: "editor" });
      const inviteId = (invite.body["invite"] as { id: string }).id;
      const people = async () => [await h.meta.members.list(), await h.meta.invites.list()];
      const before = await people();
      for (const [method, path, body] of [
        ["POST", "/v1/instance/invites", { role: "editor" }],
        ["DELETE", `/v1/instance/invites/${inviteId}`],
        ["PATCH", `/v1/instance/members/${editorId}`, { role: "owner" }],
        ["PATCH", `/v1/instance/members/${editorId}`, { disabled: true }],
        ["POST", "/v1/instance/registrations/01XXXXXXXXXXXXXXXXXXXXXXXX", { role: "editor" }],
        ["DELETE", "/v1/instance/registrations/01XXXXXXXXXXXXXXXXXXXXXXXX"],
      ] as const) {
        const r = await call("owner-pat", method, path, body);
        expect(r.status, `${method} ${path}`).toBe(403);
        expect(r.body).toMatchObject({ code: "forbidden", reason: "api_token_not_permitted", detail: SIGN_IN_TO_CHANGE_PEOPLE });
      }
      expect(await people()).toEqual(before);
    });

    it("still reads them, and still manages agents and its own tokens", async () => {
      for (const path of ["members", "invites", "registrations", "agents", "tokens"]) {
        expect((await call("owner-pat", "GET", `/v1/instance/${path}`)).status, path).toBe(200);
      }
      expect((await call("owner-pat", "POST", "/v1/instance/agents", { name: "helper" })).status).toBe(201);
    });
  });

  describe("routing", () => {
    for (const [method, path] of [
      ["GET", "/v1/instance/foo"],
      ["GET", "/v1/instance/members/"],
      ["GET", "/v1/instance/members/a/b"],
      ["DELETE", "/v1/instance/members/x"],
      ["PUT", "/v1/instance/agents"],
      ["GET", "/v1/instance"],
    ] as const) {
      it(`${method} ${path} for a member → false (front 404)`, async () => {
        const r = await call("owner", method, path);
        expect(r.status).toBe(404);
        expect(r.body["front"]).toBe(true);
      });
    }
  });

  describe("members", () => {
    it("lists members without any password hash and with the house headers", async () => {
      const r = await call("owner", "GET", "/v1/instance/members");
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toContain("application/json");
      expect(r.headers.get("cache-control")).toBe("no-store");
      const members = r.body["members"] as Array<Record<string, unknown>>;
      expect(members.map((m) => m["email"])).toContain("commenter@example.com");
      expect(members[0]).toMatchObject({ role: "owner", disabled: false });
      expect(r.text).not.toContain("passwordHash");
      expect(r.text).not.toContain("secret-hash");
    });

    it("owner promotes a commenter to editor", async () => {
      const id = h.members.commenter.id;
      const r = await call("owner", "PATCH", `/v1/instance/members/${id}`, { role: "editor" });
      expect(r.status).toBe(200);
      expect(r.body["member"]).toMatchObject({ id, role: "editor" });
      expect((await h.meta.members.get(id))?.role).toBe("editor");
      const rows = await h.meta.activity.list({ limit: 100 });
      expect(rows.at(-1)).toMatchObject({ action: "member.updated", actorId: h.members.owner.id, actorKind: "member" });
    });

    it("refuses an owner changing themself, role or disable, before anything else", async () => {
      const id = h.members.owner.id;
      for (const body of [{ role: "editor" }, { disabled: true }, { role: "owner" }]) {
        const r = await call("owner", "PATCH", `/v1/instance/members/${id}`, body);
        expect(r.status).toBe(403);
        expect(r.body["code"]).toBe("forbidden");
        expect(r.body["detail"]).toBe("You cannot change your own role or disable yourself.");
      }
      expect(await h.meta.members.get(id)).toMatchObject({ role: "owner", disabledAt: null });
    });

    it("maps a MetaStore last_owner conflict to 409 already_exists", async () => {
      const spy = vi.spyOn(h.meta.members, "update").mockRejectedValueOnce(new MetaConflictError("last_owner"));
      const r = await call("owner", "PATCH", `/v1/instance/members/${h.members.editor.id}`, { role: "commenter" });
      expect(spy).toHaveBeenCalled();
      expect(r.status).toBe(409);
      expect(r.body["code"]).toBe("already_exists");
      expect(String(r.body["detail"])).toContain("last owner");
      spy.mockRestore();
    });

    it("disabling a member revokes their sessions and PATs and records it", async () => {
      const id = h.members.commenter.id;
      const sessionRaw = mintSessionToken();
      await h.meta.sessions.create({ tokenHash: hashSessionToken(sessionRaw), memberId: id, csrf: "c", expiresAt: Date.now() + 1e9, userAgent: null });
      const minted = await call("commenter", "POST", "/v1/instance/tokens", { name: "laptop" });
      expect(minted.status).toBe(201);
      const patId = (minted.body["token"] as Record<string, unknown>)["id"] as string;

      const r = await call("owner", "PATCH", `/v1/instance/members/${id}`, { disabled: true });
      expect(r.status).toBe(200);
      expect(r.body["member"]).toMatchObject({ id, disabled: true });
      expect((await h.meta.members.get(id))?.disabledAt).not.toBeNull();
      expect((await h.meta.sessions.getByTokenHash(hashSessionToken(sessionRaw)))?.revokedAt).not.toBeNull();
      const pat = (await h.meta.tokens.list({ memberId: id })).find((t) => t.id === patId);
      expect(pat?.revokedAt).not.toBeNull();

      const back = await call("owner", "PATCH", `/v1/instance/members/${id}`, { disabled: false });
      expect(back.status).toBe(200);
      expect((await h.meta.members.get(id))?.disabledAt).toBeNull();
    });

    it("disabling a member also disables the agents that work for them and revokes their tokens", async () => {
      const id = h.members.commenter.id;
      const raw = mintSessionToken();
      const theirs = await h.meta.createAgentWithToken({
        agent: { name: "commenter-bot", role: "reviewer", worksFor: id, createdBy: h.members.owner.id },
        token: { tokenHash: hashSessionToken(raw), prefix: raw.slice(0, 12), name: "agent:commenter-bot", createdBy: h.members.owner.id, expiresAt: Date.now() + 1e9 },
      });

      const r = await call("owner", "PATCH", `/v1/instance/members/${id}`, { disabled: true });
      expect(r.status).toBe(200);
      expect((await h.meta.agents.get(theirs.agent.id))?.disabledAt).not.toBeNull();
      expect((await h.meta.tokens.list({ agentId: theirs.agent.id }))[0]?.revokedAt).not.toBeNull();
      // The owner's agent is untouched.
      expect((await h.meta.agents.get(h.agent.id))?.disabledAt).toBeNull();
      expect((await h.meta.tokens.list({ agentId: h.agent.id })).every((t) => t.revokedAt === null)).toBe(true);

      const rows = await h.meta.activity.list({ limit: 100 });
      const updated = rows.filter((row) => row.action === "member.updated").at(-1);
      expect(updated?.detail).toMatchObject({ memberId: id, disabled: true, disabledAgents: [theirs.agent.id], revokedAgentTokens: 1 });
    });

    it("answers 404 for an unknown member and 400 for a bad role", async () => {
      expect((await call("owner", "PATCH", "/v1/instance/members/01NOPE", { role: "editor" })).status).toBe(404);
      const bad = await call("owner", "PATCH", `/v1/instance/members/${h.members.editor.id}`, { role: "collaborator" });
      expect(bad.status).toBe(400);
      expect(bad.body["code"]).toBe("bad_request");
      expect((await call("owner", "PATCH", `/v1/instance/members/${h.members.editor.id}`, {})).status).toBe(400);
    });
  });

  describe("editors and commenters", () => {
    for (const who of ["editor", "commenter"] as const) {
      it(`${who}: member and credential management is refused with capability_too_low`, async () => {
        const target = who === "editor" ? h.members.commenter.id : h.members.editor.id;
        for (const [method, path, body] of [
          ["PATCH", `/v1/instance/members/${target}`, { role: "owner" }],
          ["POST", "/v1/instance/agents", { name: "sneaky" }],
          ["POST", "/v1/instance/invites", { role: "editor" }],
          ["GET", "/v1/instance/invites", undefined],
          ["PATCH", `/v1/instance/agents/${h.agent.id}`, { disabled: true }],
        ] as const) {
          const r = await call(who, method, path, body);
          expect(r.status, `${method} ${path}`).toBe(403);
          expect(r.body["reason"]).toBe("capability_too_low");
        }
        expect((await h.meta.members.get(target))?.role).not.toBe("owner");
        expect((await h.meta.agents.list()).map((a) => a.name)).toEqual(["seed-bot"]);
        expect(await h.meta.invites.list()).toEqual([]);
      });

      it(`${who}: lists members and agents, mints and lists only their own PATs`, async () => {
        expect((await call(who, "GET", "/v1/instance/members")).status).toBe(200);
        expect((await call(who, "GET", "/v1/instance/agents")).status).toBe(200);

        await call("owner", "POST", "/v1/instance/tokens", { name: "owner-pat" });
        const mine = await call(who, "POST", "/v1/instance/tokens", { name: "my-pat", ttlDays: 30 });
        expect(mine.status).toBe(201);
        expect(String(mine.body["rawToken"]).startsWith("dm_pat_")).toBe(true);
        expect(mine.body["token"]).toMatchObject({ kind: "pat", memberId: h.members[who].id, name: "my-pat" });
        expect(mine.text).not.toContain("tokenHash");

        for (const path of ["/v1/instance/tokens", "/v1/instance/tokens?all=1"]) {
          const list = await call(who, "GET", path);
          expect(list.status).toBe(200);
          const tokens = list.body["tokens"] as Array<Record<string, unknown>>;
          expect(tokens.map((t) => t["name"])).toEqual(["my-pat"]);
          expect(list.text).not.toContain("tokenHash");
          expect(list.text).not.toContain(String(mine.body["rawToken"]));
        }
      });
    }
  });

  describe("tokens", () => {
    it("hides someone else's PAT from a commenter (404) and lets the owner revoke it", async () => {
      const editorPat = await call("editor", "POST", "/v1/instance/tokens", { name: "editor-pat" });
      const id = (editorPat.body["token"] as Record<string, unknown>)["id"] as string;

      const denied = await call("commenter", "DELETE", `/v1/instance/tokens/${id}`);
      expect(denied.status).toBe(404);
      expect((await h.meta.tokens.list({ memberId: h.members.editor.id }))[0]?.revokedAt).toBeNull();

      const ok = await call("owner", "DELETE", `/v1/instance/tokens/${id}`);
      expect([200, 204]).toContain(ok.status);
      expect((await h.meta.tokens.list({ memberId: h.members.editor.id }))[0]?.revokedAt).not.toBeNull();
      const rows = await h.meta.activity.list({ limit: 100 });
      expect(rows.at(-1)).toMatchObject({ action: "token.revoked", actorId: h.members.owner.id });
    });

    it("lets a member revoke their own PAT, and the owner list every token with ?all=1", async () => {
      const own = await call("commenter", "POST", "/v1/instance/tokens", { name: "c-pat" });
      const id = (own.body["token"] as Record<string, unknown>)["id"] as string;
      expect((await call("commenter", "DELETE", `/v1/instance/tokens/${id}`)).status).toBe(200);

      const all = await call("owner", "GET", "/v1/instance/tokens?all=1");
      const tokens = all.body["tokens"] as Array<Record<string, unknown>>;
      expect(tokens.map((t) => t["kind"]).sort()).toEqual(["agent", "pat"]);
      expect(all.text).not.toContain("tokenHash");
      const ownOnly = await call("owner", "GET", "/v1/instance/tokens");
      expect(ownOnly.body["tokens"]).toEqual([]);
    });

    it("refuses a bad PAT name or ttl with 400", async () => {
      expect((await call("owner", "POST", "/v1/instance/tokens", { name: "" })).status).toBe(400);
      expect((await call("owner", "POST", "/v1/instance/tokens", { name: "x", ttlDays: 400 })).status).toBe(400);
      expect((await call("owner", "POST", "/v1/instance/tokens", { name: "x", ttlDays: "9" })).status).toBe(400);
    });
  });

  describe("agents", () => {
    it("owner creates an agent: 201 with the token shown once; listing never includes a token", async () => {
      const r = await call("owner", "POST", "/v1/instance/agents", { name: "Doc Bot", role: "reviewer" });
      expect(r.status).toBe(201);
      const raw = r.body["token"] as string;
      expect(raw.startsWith("dm_agt_")).toBe(true);
      expect(r.body["agent"]).toMatchObject({ name: "Doc Bot", role: "reviewer", disabled: false });
      expect(String(r.body["mcpCommand"])).toContain("/mcp");
      expect(String(r.body["mcpCommand"])).toContain(raw);
      expect(r.text).not.toContain("tokenHash");

      const list = await call("owner", "GET", "/v1/instance/agents");
      expect(list.status).toBe(200);
      expect((list.body["agents"] as Array<Record<string, unknown>>).map((a) => a["name"])).toEqual(["seed-bot", "Doc Bot"]);
      expect(list.text).not.toContain(raw);
      expect(list.text).not.toContain(h.agentRaw);
      expect(list.text).not.toContain("dm_agt_");
      expect(list.text).not.toContain("tokenHash");

      const rows = await h.meta.activity.list({ limit: 100 });
      expect(JSON.stringify(rows)).not.toContain(raw);
    });

    it("refuses a duplicate name with 409 and a bad name with 400", async () => {
      const dup = await call("owner", "POST", "/v1/instance/agents", { name: "seed-bot" });
      expect(dup.status).toBe(409);
      expect(dup.body["code"]).toBe("already_exists");
      expect((await call("owner", "POST", "/v1/instance/agents", { name: "bad/name" })).status).toBe(400);
      expect((await call("owner", "POST", "/v1/instance/agents", { name: "ok", role: "owner" })).status).toBe(400);
    });

    it("disabling an agent revokes all of its tokens", async () => {
      const r = await call("owner", "PATCH", `/v1/instance/agents/${h.agent.id}`, { disabled: true });
      expect(r.status).toBe(200);
      expect(r.body["agent"]).toMatchObject({ id: h.agent.id, disabled: true });
      const tokens = await h.meta.tokens.list({ agentId: h.agent.id });
      expect(tokens.length).toBeGreaterThan(0);
      for (const t of tokens) expect(t.revokedAt).not.toBeNull();
      const rows = await h.meta.activity.list({ limit: 100 });
      expect(rows.at(-1)).toMatchObject({ action: "agent.updated", actorId: h.members.owner.id });
    });

    it("renames and re-roles an agent, 404 for an unknown one", async () => {
      const r = await call("owner", "PATCH", `/v1/instance/agents/${h.agent.id}`, { name: "renamed", role: "reader" });
      expect(r.status).toBe(200);
      expect(await h.meta.agents.get(h.agent.id)).toMatchObject({ name: "renamed", role: "reader" });
      expect((await call("owner", "PATCH", "/v1/instance/agents/agent-nope", { role: "reader" })).status).toBe(404);
    });
  });

  describe("invites", () => {
    it("owner creates, lists and revokes an invite; no token hash on the wire", async () => {
      const r = await call("owner", "POST", "/v1/instance/invites", { email: "New@Example.com", role: "editor" });
      expect(r.status).toBe(201);
      expect(String(r.body["url"])).toContain("/auth/invite?token=");
      const invite = r.body["invite"] as Record<string, unknown>;
      expect(invite).toMatchObject({ email: "new@example.com", role: "editor" });
      expect(r.text).not.toContain("tokenHash");

      const list = await call("owner", "GET", "/v1/instance/invites");
      expect(list.status).toBe(200);
      expect((list.body["invites"] as unknown[]).length).toBe(1);
      expect(list.text).not.toContain("tokenHash");

      const del = await call("owner", "DELETE", `/v1/instance/invites/${String(invite["id"])}`);
      expect(del.status).toBe(200);
      expect((await h.meta.invites.list())[0]?.revokedAt).not.toBeNull();
      expect((await call("owner", "DELETE", `/v1/instance/invites/${String(invite["id"])}`)).status).toBe(404);
    });

    it("refuses an owner-role invite with 400", async () => {
      expect((await call("owner", "POST", "/v1/instance/invites", { role: "owner" })).status).toBe(400);
    });
  });

  describe("body limits", () => {
    it("answers 413 for a body over 16 KiB", async () => {
      const big = JSON.stringify({ name: "x".repeat(17 * 1024) });
      expect(big.length).toBeGreaterThan(MAX_INSTANCE_BODY_BYTES);
      const r = await call("owner", "POST", "/v1/instance/tokens", undefined, big);
      expect(r.status).toBe(413);
      expect(r.body["code"]).toBe("payload_too_large");
    });

    it("answers 413 for a chunked body over 16 KiB (no content-length)", async () => {
      const url = new URL(`${h.base}/v1/instance/tokens`);
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: url.hostname, port: url.port, path: url.pathname, method: "POST", headers: { "x-test-caller": "owner", "transfer-encoding": "chunked" } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        for (let i = 0; i < 20; i++) req.write("x".repeat(1024));
        req.end();
      });
      expect(status).toBe(413);
      expect((await h.meta.tokens.list()).filter((t) => t.kind === "pat")).toEqual([]);
    });

    it("answers 400 for a non-object or unparseable body, and for an unknown field", async () => {
      for (const raw of ["[]", "null", "42", "{nope", ""]) {
        const r = await call("owner", "POST", "/v1/instance/tokens", undefined, raw);
        expect(r.status, raw).toBe(400);
        expect(r.body["code"]).toBe("invalid_json");
      }
      const unknown = await call("owner", "POST", "/v1/instance/tokens", { name: "x", scope: "all" });
      expect(unknown.status).toBe(400);
      expect(unknown.body["code"]).toBe("bad_request");
      expect(String(unknown.body["detail"])).toContain("scope");
    });
  });
});

describe("instance routes: two owners", () => {
  beforeEach(async () => {
    h = await boot("builtin", true);
  });
  afterEach(async () => {
    await shutdown(h);
  });

  it("owner A demotes owner B", async () => {
    const r = await call("owner", "PATCH", `/v1/instance/members/${h.members.owner2.id}`, { role: "editor" });
    expect(r.status).toBe(200);
    expect((await h.meta.members.get(h.members.owner2.id))?.role).toBe("editor");
    // B, now an editor, can no longer manage members.
    const back = await call("owner2", "PATCH", `/v1/instance/members/${h.members.owner.id}`, { role: "editor" });
    expect(back.status).toBe(403);
    expect(back.body["reason"]).toBe("capability_too_low");
  });
});

describe("instance routes: provider none", () => {
  beforeEach(async () => {
    h = await boot("none");
  });
  afterEach(async () => {
    await shutdown(h);
  });

  it("POST invites → 409 feature_unavailable", async () => {
    const r = await call("owner", "POST", "/v1/instance/invites", { role: "editor" });
    expect(r.status).toBe(409);
    expect(r.body["code"]).toBe("feature_unavailable");
    expect(r.body["detail"]).toBe("Invites need sign-in; this server uses auth.provider none.");
    expect(await h.meta.invites.list()).toEqual([]);
  });
});

describe("instance routes: provider oidc (Phase 6)", () => {
  beforeEach(async () => {
    h = await boot("oidc");
  });
  afterEach(async () => {
    await shutdown(h);
  });

  it("POST invites → 201 with an /auth/invite url (invites admit people under external sign-in)", async () => {
    const r = await call("owner", "POST", "/v1/instance/invites", { email: "sso@example.com", role: "editor" });
    expect(r.status).toBe(201);
    expect(String(r.body["url"])).toContain(`${ORIGIN}/auth/invite?token=`);
    expect(await h.meta.invites.list()).toHaveLength(1);
  });
});

describe("instance routes: registrations", () => {
  const seed = async (email: string): Promise<string> => {
    const r = await h.meta.requestRegistration({
      now: Date.now(),
      code: "K7QF-3MXD",
      member: { email, displayName: "Ada", passwordHash: "secret-hash-ada" },
      emailVerified: false,
      maxPending: 10,
      expireBefore: 0,
    });
    if (!r.ok) throw new Error(r.error);
    return r.registration.id;
  };
  const url = (id: string): string => `/v1/instance/registrations/${id}`;

  beforeEach(async () => {
    h = await boot("builtin", false, true);
  });
  afterEach(async () => {
    await shutdown(h);
  });

  it("lists requests for an owner without the credential; editors and commenters are refused everything", async () => {
    const id = await seed("ada@example.com");
    const r = await call("owner", "GET", "/v1/instance/registrations");
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      enabled: true,
      registrations: [{ id, code: "K7QF-3MXD", email: "ada@example.com", emailVerified: false, displayName: "Ada", createdAt: expect.any(Number) }],
    });
    for (const who of ["editor", "commenter"] as const) {
      for (const [method, path, body] of [["GET", "/v1/instance/registrations"], ["POST", url(id), { role: "editor" }], ["DELETE", url(id)]] as const) {
        const refused = await call(who, method, path, body);
        expect(refused.status, `${who} ${method}`).toBe(403);
        expect(refused.body["reason"]).toBe("capability_too_low");
      }
    }
    expect(await h.meta.registrations.list()).toHaveLength(1);
  });

  it("approve makes a member with the chosen role, once, and is audited without the credential", async () => {
    const id = await seed("ada@example.com");
    const r = await call("owner", "POST", url(id), { role: "commenter" });
    expect(r.status).toBe(200);
    expect(r.body["member"]).toMatchObject({ email: "ada@example.com", role: "commenter", disabled: false });
    expect(r.text).not.toContain("secret-hash");
    expect((await call("owner", "POST", url(id), { role: "editor" })).status).toBe(404);
    expect((await h.meta.members.getByEmail("ada@example.com"))?.role).toBe("commenter");
    const row = (await h.meta.activity.list({ limit: 100 })).find((a) => a.action === "registration.approved");
    expect(row).toMatchObject({ actorId: h.members.owner.id, detail: { registrationId: id, role: "commenter" } });
    expect(JSON.stringify(row)).not.toContain("secret-hash");
  });

  it("refuses owner, a missing role and unknown fields, leaving the request waiting", async () => {
    const id = await seed("ada@example.com");
    for (const body of [{ role: "owner" }, {}, { role: "editor", email: "x@example.com" }]) {
      expect((await call("owner", "POST", url(id), body)).status).toBe(400);
    }
    expect(await h.meta.registrations.list()).toHaveLength(1);
  });

  it("decline deletes the request; a second decline is 404", async () => {
    const id = await seed("ada@example.com");
    expect((await call("owner", "DELETE", url(id))).body).toEqual({ ok: true });
    expect((await call("owner", "DELETE", url(id))).status).toBe(404);
    expect(await h.meta.registrations.list()).toEqual([]);
    expect(await h.meta.members.getByEmail("ada@example.com")).toBeNull();
  });

  it("409 when an existing member took the address meanwhile", async () => {
    const id = await seed("ada@example.com");
    await h.meta.members.update(h.members.editor.id, { email: "ada@example.com" });
    const r = await call("owner", "POST", url(id), { role: "editor" });
    expect(r.status).toBe(409);
    expect(r.body["code"]).toBe("already_exists");
  });

  it("listing drops requests older than 30 days", async () => {
    const r = await h.meta.requestRegistration({
      now: Date.now() - 31 * 86_400_000, code: "OLD", member: { email: "old@example.com", displayName: "Old", passwordHash: "x" },
      emailVerified: false, maxPending: 10, expireBefore: 0,
    });
    expect(r.ok).toBe(true);
    expect((await call("owner", "GET", "/v1/instance/registrations")).body["registrations"]).toEqual([]);
    expect(await h.meta.registrations.list()).toEqual([]);
  });

  it("with the setting off, requests already waiting are still listed and decidable", async () => {
    await shutdown(h);
    h = await boot("builtin");
    const id = await seed("ada@example.com");
    expect((await call("owner", "GET", "/v1/instance/registrations")).body["enabled"]).toBe(false);
    expect((await call("owner", "POST", url(id), { role: "editor" })).status).toBe(200);
  });
});

describe("/v1/instance/directory", () => {
  const PATH = "/v1/instance/directory";
  afterEach(() => shutdown(h));

  it("says when this server's sign-in has no use for it", async () => {
    h = await boot("builtin");
    expect((await call("owner", "GET", PATH)).body).toEqual({ directory: { available: false } });
    expect((await call("owner", "POST", PATH, {})).status).toBe(404);
  });

  it("turns on, changes the role, replaces the token and turns off", async () => {
    h = await boot("oidc");
    const off = { available: true, enabled: false, url: `${ORIGIN}/scim/v2`, joinRole: "commenter", lastUsedAt: null, people: 0 };
    expect((await call("owner", "GET", PATH)).body).toEqual({ directory: off });
    expect((await call("owner", "PATCH", PATH, { role: "editor" })).status).toBe(404);

    const on = await call("owner", "POST", PATH, { role: "editor" });
    expect(on.status).toBe(201);
    expect(on.body["token"]).toMatch(/^dm_scim_[\w-]+$/);
    expect(on.body["directory"]).toEqual({ ...off, enabled: true, joinRole: "editor" });
    const again = await call("owner", "POST", PATH, {});
    expect(again.body["token"]).not.toBe(on.body["token"]);
    expect(again.body["directory"]).toMatchObject({ joinRole: "editor" });

    expect((await call("owner", "PATCH", PATH, { role: "commenter" })).body["directory"]).toMatchObject({ joinRole: "commenter" });
    for (const body of [{}, { role: "owner" }, { role: "editor", x: 1 }]) expect((await call("owner", "PATCH", PATH, body)).status).toBe(400);
    expect((await call("owner", "GET", PATH)).text).not.toContain("dm_scim_");
    expect((await call("owner", "DELETE", PATH)).body["directory"]).toMatchObject({ enabled: false });

    const rows = (await h.meta.activity.list({ limit: 50 })).filter((r) => r.action.startsWith("directory."));
    expect(rows.map((r) => r.action)).toEqual(["directory.turned_on", "directory.token_replaced", "directory.role_changed", "directory.turned_off"]);
    expect(JSON.stringify(rows)).not.toContain("dm_scim_");
  });

  it("is for owners, signed in as themselves", async () => {
    h = await boot("oidc");
    for (const who of ["editor", "commenter", "agent"] as const) {
      expect((await call(who, "GET", PATH)).status, who).toBe(403);
      expect((await call(who, "POST", PATH, {})).status, who).toBe(403);
    }
    expect((await call("owner-pat", "GET", PATH)).status).toBe(200);
    const refused = await call("owner-pat", "POST", PATH, {});
    expect(refused.status).toBe(403);
    expect(refused.body["detail"]).toBe(SIGN_IN_TO_CHANGE_PEOPLE);
  });
});
