// The SCIM endpoint against a real MetaStore: the requests Entra ID and Okta document, and what each
// one does to the members behind it.
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import { openSqliteMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import { createInstanceAdmin } from "../../src/oss/instance-admin.js";
import { createScimDirectory, type ScimDirectory } from "../../src/oss/scim/directory.js";
import { createScimHandler, MAX_SCIM_BODY_BYTES } from "../../src/oss/scim/http.js";

const ORIGIN = "https://docs.example.com";
const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

let meta: MetaStore;
let directory: ScimDirectory;
let server: http.Server;
let base: string;
let token: string;
let clock: number;
let logs: string[];

beforeEach(async () => {
  clock = 1_800_000_000_000;
  logs = [];
  meta = await openSqliteMetaStore(":memory:");
  await meta.members.create({ email: "root@example.com", displayName: "Root", role: "owner", externalSubject: "oidc:x#root" });
  const admin = createInstanceAdmin({ meta, publicOrigin: () => ORIGIN, providerKind: "oidc" });
  directory = createScimDirectory({
    meta, log: (l) => logs.push(l), now: () => clock++,
    revokeCredentials: (id, at) => admin.revokeMemberCredentials(id, at),
  });
  token = await directory.issueToken();
  const handler = createScimHandler({ directory, publicOrigin: () => ORIGIN });
  server = http.createServer((req, res) => {
    handler(req, res).catch((err: unknown) => {
      res.writeHead(599);
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/scim/v2`;
});
afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await meta.close();
});

type Body = Record<string, unknown>;
async function call(method: string, path: string, body?: unknown, bearer: string | null = token) {
  const res = await fetch(base + path, {
    method,
    headers: { "content-type": "application/scim+json", ...(bearer !== null ? { authorization: `Bearer ${bearer}` } : {}) },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text === "" ? {} : JSON.parse(text)) as Body, text };
}

/** A create the way Entra ID sends it. */
const ada = (extra: Body = {}): Body => ({
  schemas: [USER, "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User"],
  externalId: "entra-ada",
  userName: "Ada@example.com",
  active: true,
  displayName: "Ada Lovelace",
  emails: [{ primary: true, type: "work", value: "ada@example.com" }],
  name: { formatted: "Ada Lovelace", givenName: "Ada", familyName: "Lovelace" },
  phoneNumbers: [{ type: "mobile", value: "555-0100" }],
  ...extra,
});
const patch = (...Operations: Body[]): Body => ({ schemas: [PATCH], Operations });
const member = (email = "ada@example.com"): Promise<MemberRecord | null> => meta.members.getByEmail(email);
async function add(extra: Body = {}): Promise<string> {
  const r = await call("POST", "/Users", ada(extra));
  expect(r.status, r.text).toBe(201);
  return r.body["id"] as string;
}
const setActive = (id: string, active: unknown) => call("PATCH", `/Users/${id}`, patch({ op: "replace", value: { active } }));
const session = (memberId: string) =>
  meta.sessions.create({ tokenHash: `h-${memberId}`, memberId, csrf: "c", expiresAt: clock + 1e9, userAgent: null });
const actions = async (): Promise<string[]> => (await meta.activity.list({ limit: 100 })).map((a) => a.action);

describe("the token", () => {
  it("is needed for everything, and stops working when replaced or when sync is turned off", async () => {
    for (const bearer of [null, "nope", `${token}x`]) {
      const r = await call("GET", "/Users", undefined, bearer);
      expect(r.status).toBe(401);
      expect(r.body).toMatchObject({ schemas: ["urn:ietf:params:scim:api:messages:2.0:Error"], status: "401" });
    }
    expect(token).toMatch(/^dm_scim_[\w-]{40,}$/);
    const next = await directory.issueToken();
    expect((await call("GET", "/Users")).status).toBe(401);
    expect((await call("GET", "/Users", undefined, next)).status).toBe(200);
    await directory.turnOff();
    expect((await call("GET", "/Users", undefined, next)).status).toBe(401);
  });

  it("is stored only as a hash, and a new one keeps the role people join with", async () => {
    await directory.setJoinRole("editor");
    const next = await directory.issueToken();
    expect((await meta.kv.get("scim", "connection"))!.value).not.toContain(next);
    expect(await directory.status()).toEqual({ enabled: true, joinRole: "editor", lastUsedAt: null, people: 0 });
    await call("GET", "/Users", undefined, next);
    expect((await directory.status()).lastUsedAt).toBeGreaterThan(0);
  });
});

describe("what the server says about itself", () => {
  it("answers the discovery endpoints", async () => {
    const config = await call("GET", "/ServiceProviderConfig");
    expect(config.headers.get("content-type")).toBe("application/scim+json");
    expect(config.body).toMatchObject({ patch: { supported: true }, bulk: { supported: false } });
    for (const path of ["/ResourceTypes", "/Schemas"]) {
      expect((await call("GET", path)).body).toMatchObject({ totalResults: 1, startIndex: 1, itemsPerPage: 1 });
    }
    expect((await call("GET", `/Schemas/${USER}`)).body["id"]).toBe(USER);
    expect((await call("GET", "/ResourceTypes/User")).body["endpoint"]).toBe("/Users");
  });

  it("says plainly that groups are not synced, and refuses what it does not have", async () => {
    const groups = await call("POST", "/Groups", { displayName: "Staff" });
    expect(groups.status).toBe(501);
    expect(groups.body["detail"]).toContain("not groups");
    for (const path of ["/Nope", "/Users/a/b", "/Users/%E0", "/"]) expect((await call("GET", path)).status, path).toBe(404);
    expect((await call("DELETE", "/Users")).status).toBe(405);
  });
});

describe("adding people", () => {
  it("makes a commenter who signs in later, and keeps only what it needs", async () => {
    const r = await call("POST", "/Users", ada());
    expect(r.status).toBe(201);
    const id = r.body["id"] as string;
    expect(r.headers.get("location")).toBe(`${ORIGIN}/scim/v2/Users/${id}`);
    expect(r.body).toMatchObject({ userName: "Ada@example.com", externalId: "entra-ada", active: true, name: { givenName: "Ada" } });
    expect(r.text).not.toContain("555-0100");
    expect((await call("GET", `/Users/${id}`)).body).toEqual(r.body);
    expect(await member()).toMatchObject({ displayName: "Ada Lovelace", role: "commenter", externalSubject: null, disabledAt: null });
    expect(await actions()).toEqual(["directory.member_added"]);
  });

  it("gives the chosen role, or the invited one and uses up the invite", async () => {
    await directory.setJoinRole("editor");
    await add();
    expect((await member())!.role).toBe("editor");
    const root = (await member("root@example.com"))!;
    await directory.setJoinRole("commenter");
    const invite = await meta.invites.create({ tokenHash: "i", email: "bo@example.com", role: "editor", createdBy: root.id, expiresAt: clock + 1e9 });
    await add({ userName: "bo@example.com", externalId: "bo", emails: [] });
    expect((await member("bo@example.com"))!.role).toBe("editor");
    expect((await meta.invites.list()).find((i) => i.id === invite.id)!.revokedAt).not.toBeNull();
  });

  it("takes on somebody who is a member already, role and name untouched", async () => {
    const id = await add({ userName: "root@example.com", emails: [{ value: "root@example.com" }], displayName: "R. Oot" });
    expect((await meta.directoryUsers.get(id))!.memberId).toBe((await member("root@example.com"))!.id);
    expect(await member("root@example.com")).toMatchObject({ role: "owner", displayName: "Root" });
    expect(await meta.members.list()).toHaveLength(1);
  });

  it("does not let the directory undo an owner's decision to disable somebody", async () => {
    const m = await meta.members.create({ email: "ada@example.com", displayName: "Ada", role: "editor" });
    await meta.members.update(m.id, { disabledAt: 5 });
    const id = await add();
    expect((await member())!.disabledAt).toBe(5);
    await setActive(id, false);
    await setActive(id, true);
    expect((await member())!.disabledAt).toBe(5);
  });

  it("makes no account for somebody who is turned off, until they are turned on", async () => {
    const id = await add({ active: "False" });
    expect(await member()).toBeNull();
    await setActive(id, "True");
    expect(await member()).toMatchObject({ role: "commenter", disabledAt: null });
  });

  it("picks the primary address, then work, then the first, then userName", async () => {
    const cases: [unknown, string][] = [
      [[{ value: "a1@example.com" }, { value: "a2@example.com", primary: "True" }], "a2@example.com"],
      [[{ value: "b1@example.com", type: "home" }, { value: "b2@example.com", type: "Work" }], "b2@example.com"],
      [[{ value: "c1@example.com" }, { value: "c2@example.com" }], "c1@example.com"],
      [undefined, "u3@example.com"],
    ];
    for (const [i, [emails, expected]] of cases.entries()) {
      await add({ userName: `u${i}@example.com`, externalId: `u${i}`, emails });
      expect(await member(expected), expected).not.toBeNull();
    }
  });

  it("refuses a second user with the same userName or address, and users it cannot use", async () => {
    await add();
    for (const same of [{ emails: [{ value: "other@example.com" }], userName: "ADA@example.com" }, { userName: "ada2" }]) {
      const r = await call("POST", "/Users", ada(same));
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ status: "409", scimType: "uniqueness" });
    }
    const bad: unknown[] = [
      ada({ userName: "" }), ada({ userName: "ada2", emails: [] }), ada({ userName: "x@example.com", active: "maybe" }),
      ada({ userName: "x@example.com", emails: [{ value: "\u212Aate@example.com" }] }), [], "{",
    ];
    for (const body of bad) expect((await call("POST", "/Users", body)).status, JSON.stringify(body)).toBe(400);
    expect((await call("POST", "/Users", { pad: "x".repeat(MAX_SCIM_BODY_BYTES) })).status).toBe(413);
    expect(await meta.members.list()).toHaveLength(2);
  });

  it("makes one account when the same person arrives twice at once", async () => {
    const answers = await Promise.all([call("POST", "/Users", ada()), call("POST", "/Users", ada())]);
    expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    expect(await meta.members.list()).toHaveLength(2);
  });
});

describe("finding people", () => {
  it("answers the lookups directories make, with an empty list for nobody", async () => {
    const id = await add();
    await add({ userName: "bo@example.com", externalId: "bo", emails: [] });
    const total = async (filter: string): Promise<unknown> => {
      const r = await call("GET", `/Users?filter=${encodeURIComponent(filter)}`);
      expect(r.status, filter).toBe(200);
      return r.body["totalResults"];
    };
    for (const f of [
      'userName eq "ada@EXAMPLE.com"', 'USERNAME Eq "ada@example.com"', 'externalId eq "entra-ada"', `id eq "${id}"`, `${USER}:userName eq "ada@example.com"`,
      'emails[type eq "work"].value eq "ada@example.com"', 'emails.value eq "ada@example.com"', 'externalId eq "entra-ada" and userName eq "ada@example.com"',
    ]) expect(await total(f), f).toBe(1);
    for (const f of ['userName eq "0f1e-random"', 'externalId eq "ENTRA-ADA"', 'externalId eq "bo" and userName eq "ada@example.com"', 'id eq "a" and id eq "b"']) {
      expect(await total(f), f).toBe(0);
    }
    for (const f of ['userName co "ada"', 'title eq "x"', "userName eq ada", 'userName eq "a" or userName eq "b"', 'userName eq "a" and ']) {
      const r = await call("GET", `/Users?filter=${encodeURIComponent(f)}`);
      expect(r.status, f).toBe(400);
      expect(r.body["scimType"]).toBe("invalidFilter");
    }
  });

  it("pages in a steady order", async () => {
    for (let i = 0; i < 5; i++) await add({ userName: `p${i}@example.com`, externalId: `p${i}`, emails: [] });
    const page = async (q: string) => {
      const { body } = await call("GET", `/Users?${q}`);
      return [body["totalResults"], body["startIndex"], body["itemsPerPage"], (body["Resources"] as Body[]).map((u) => u["externalId"])];
    };
    expect(await page("startIndex=1&count=2")).toEqual([5, 1, 2, ["p0", "p1"]]);
    expect(await page("startIndex=5&count=2")).toEqual([5, 5, 1, ["p4"]]);
    expect(await page("startIndex=0&count=0")).toEqual([5, 1, 0, []]);
    expect((await call("GET", "/Users?count=lots")).status).toBe(400);
  });
});

describe("taking access away", () => {
  it.each([
    ["Okta's PATCH", (id: string) => call("PATCH", `/Users/${id}`, patch({ op: "replace", value: { active: false } }))],
    ["Entra ID's PATCH", (id: string) => call("PATCH", `/Users/${id}`, patch({ op: "Replace", path: "active", value: "False" }))],
    ["a PUT", (id: string) => call("PUT", `/Users/${id}`, ada({ active: false }))],
    ["a DELETE", (id: string) => call("DELETE", `/Users/${id}`)],
  ])("disables the member and cuts what they hold, with %s", async (_name, act) => {
    const id = await add();
    const m = (await member())!;
    await session(m.id);
    const pat = await meta.tokens.create({ kind: "pat", tokenHash: "p", prefix: "dm_pat_x", name: "cli", memberId: m.id, agentId: null, createdBy: m.id, expiresAt: null });
    const r = await act(id);
    expect([200, 204]).toContain(r.status);
    expect((await member())!.disabledAt).not.toBeNull();
    expect((await meta.sessions.getByTokenHash(`h-${m.id}`))!.revokedAt).not.toBeNull();
    expect((await meta.tokens.getByHash(pat.tokenHash))!.revokedAt).not.toBeNull();
    expect((await actions()).at(-1)).toBe("directory.member_disabled");
  });

  it("gives access back when the directory does, but not over an owner's head", async () => {
    const id = await add();
    await setActive(id, false);
    expect((await setActive(id, true)).body["active"]).toBe(true);
    expect((await member())!.disabledAt).toBeNull();

    await setActive(id, false);
    const m = (await member())!;
    await meta.members.update(m.id, { disabledAt: null });
    // The owner let them back in; the directory repeating itself changes nothing.
    await setActive(id, false);
    await call("PUT", `/Users/${id}`, ada({ active: false }));
    expect((await member())!.disabledAt).toBeNull();
    // Disabled again by the owner this time: the directory cannot lift that.
    await meta.members.update(m.id, { disabledAt: 7 });
    await setActive(id, true);
    expect((await member())!.disabledAt).toBe(7);
  });

  it("forgets a deleted person, and gives the same account back when they return", async () => {
    const id = await add();
    const before = (await member())!;
    expect((await call("DELETE", `/Users/${id}`)).status).toBe(204);
    for (const method of ["GET", "DELETE"]) {
      const r = await call(method, `/Users/${id}`);
      expect(r.status).toBe(404);
      expect(r.body["status"]).toBe("404");
    }
    expect((await call("GET", "/Users")).body["totalResults"]).toBe(0);
    const again = await add();
    expect(again).not.toBe(id);
    expect(await member()).toMatchObject({ id: before.id, disabledAt: null });
  });

  it("never locks everybody out: the last owner stays, and the directory hears why", async () => {
    const id = await add({ userName: "root@example.com", emails: [] });
    const m = (await member("root@example.com"))!;
    await session(m.id);
    for (const r of [await setActive(id, false), await call("DELETE", `/Users/${id}`)]) {
      expect(r.status).toBe(409);
      expect(r.body["detail"]).toContain("last owner");
    }
    expect((await member("root@example.com"))!.disabledAt).toBeNull();
    expect((await meta.sessions.getByTokenHash(`h-${m.id}`))!.revokedAt).toBeNull();
    // With another owner there, the same request goes through.
    await meta.members.create({ email: "two@example.com", displayName: "Two", role: "owner" });
    expect((await setActive(id, false)).status).toBe(200);
    expect((await member("root@example.com"))!.disabledAt).not.toBeNull();
  });

  it("finishes a cut that failed half-way when the directory tries again", async () => {
    let broken = true;
    const flaky = createScimDirectory({
      meta, log: () => undefined, now: () => clock++,
      revokeCredentials: async () => {
        if (broken) throw new Error("disk full");
      },
    });
    const id = await add();
    const off = (on: boolean) => flaky.update(id, (u) => ({ ...u, active: on }));
    await expect(off(false)).rejects.toThrow("disk full");
    expect((await flaky.get(id)).active).toBe(true);
    broken = false;
    expect((await off(false)).active).toBe(false);
    await off(true);
    expect((await member())!.disabledAt).toBeNull();
  });

  it("turning sync off changes nobody's access", async () => {
    await add();
    await directory.turnOff();
    expect((await member())!.disabledAt).toBeNull();
    expect((await directory.status()).people).toBe(1);
  });
});

describe("changing people", () => {
  it("follows a new name and address, unless DraftMesh has its own", async () => {
    const id = await add();
    const r = await call("PATCH", `/Users/${id}`, patch(
      { op: "Replace", path: "displayName", value: "Ada King" },
      { op: "Replace", path: 'emails[type eq "work"].value', value: "ada.king@example.com" },
      { op: "Add", path: "name.familyName", value: "King" },
      { op: "Add", path: "title", value: "Countess" },
      { op: "Add", path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department", value: "Engines" },
    ));
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ displayName: "Ada King", name: { givenName: "Ada", familyName: "King" }, emails: [{ value: "ada.king@example.com", primary: true }] });
    expect(r.text).not.toMatch(/Countess|Engines/);
    const m = (await member("ada.king@example.com"))!;
    expect(m.displayName).toBe("Ada King");
    await meta.members.update(m.id, { displayName: "Lady Ada" });
    await call("PATCH", `/Users/${id}`, patch({ op: "replace", value: { "displayName": "Ada", "name.givenName": "A." } }));
    expect((await meta.members.get(m.id))!.displayName).toBe("Lady Ada");
  });

  it("adds, replaces and removes addresses", async () => {
    const id = await add({ emails: [] });
    const emails = async (...ops: Body[]): Promise<unknown> => (await call("PATCH", `/Users/${id}`, patch(...ops))).body["emails"];
    const work = { value: "w@example.com", type: "work" };
    const home = { value: "h@example.com", type: "home", primary: true };
    expect(await emails({ op: "replace", path: 'emails[type eq "work"].value', value: work.value })).toEqual([work]);
    expect(await emails({ op: "add", path: "emails", value: [home, work] })).toEqual([work, home]);
    expect(await member("h@example.com")).not.toBeNull();
    expect(await emails({ op: "remove", path: 'emails[type eq "home"]' })).toEqual([work]);
    expect(await emails({ op: "remove", path: "emails" })).toBeUndefined();
    expect(await member()).not.toBeNull();
  });

  it("refuses an address somebody else has, and keeps nothing of a refused change", async () => {
    const id = await add();
    const before = (await call("GET", `/Users/${id}`)).body;
    const taken = await call("PUT", `/Users/${id}`, ada({ emails: [{ value: "root@example.com" }] }));
    expect(taken.status).toBe(409);
    const ops: Body[][] = [
      [{ op: "replace", path: "displayName", value: "X" }, { op: "explode", path: "active" }],
      [{ op: "replace", path: "userName", value: "" }],
      [{ op: "remove", path: "active" }],
      [{ op: "remove" }],
      [{ op: "replace", path: "emails[", value: "x" }],
      [{ op: "replace", path: 'emails[type eq "work"].type', value: 5 }, { op: "replace", path: 'emails[type eq "work"].value', value: "x" }],
      [],
    ];
    for (const o of ops) expect((await call("PATCH", `/Users/${id}`, patch(...o))).status, JSON.stringify(o)).toBe(400);
    expect((await call("GET", `/Users/${id}`)).body).toEqual(before);
    expect((await call("PATCH", "/Users/nobody", patch({ op: "replace", value: { active: false } }))).status).toBe(404);
  });
});

it("never writes an address or a token to the log", async () => {
  const id = await add({ userName: "root@example.com", emails: [] });
  await setActive(id, false);
  expect(logs).not.toEqual([]);
  expect(logs.join("\n")).not.toMatch(/@|dm_scim_/);
});
