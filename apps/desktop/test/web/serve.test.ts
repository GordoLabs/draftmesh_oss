import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeApi, fakeView } from "../../src/renderer/fake-api";
import type { Manager } from "../../src/main/manager";
import type { DeploymentView } from "../../src/shared/contract";
import type { Me, People, ServerEvent } from "../../src/shared/server-contract";
import { readConfig } from "../../src/web/config";
import { startFakeOidcIssuer } from "../../../../test/helpers/fake-oidc-issuer";
import { serve, type ManagerParts, type Running } from "../../src/web/serve";

const PASSWORD = "a long enough example";
let dir: string;
let lines: string[];
let running: Running | null;
let parts: ManagerParts;
let calls: [string, unknown[]][];
let views: DeploymentView[];

/** A manager that only remembers what it was asked. */
function fakeManager(given: ManagerParts): Manager {
  parts = given;
  const own: Partial<Manager> = {
    list: async () => views,
    openSetupLink: async () => {
      await given.openExternal("https://docs.example.com/auth/setup?token=example");
      return { ok: true, value: null };
    },
    critical: () => false,
    shutdown: async () => undefined,
  };
  const rest = createFakeApi() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  return new Proxy(own, {
    get: (target, name: string) => async (...args: unknown[]) => {
      calls.push([name, args]);
      return ((target as typeof rest)[name] ?? (async () => ({ ok: true, value: null })))(...args);
    },
  }) as Manager;
}

async function start(env: Record<string, string> = {}): Promise<string> {
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<title>pages</title>");
  running = await serve(readConfig({ DRAFTMESH_PORT: "0", DRAFTMESH_DEPLOYER_DATA: join(dir, "data"), ...env }, dir), {
    buildManager: fakeManager, assetsDir: join(dir, "web"), log: (line) => lines.push(line),
  });
  return running.origin;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deployer-serve-"));
  [lines, running, calls, views] = [[], null, [], [fakeView({ id: "d1", settings: { ...fakeView().settings, domain: "docs.example.com" } })]];
});
afterEach(async () => {
  await running?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A browser, as far as cookies and forms go. */
class Person {
  readonly jar = new Map<string, string>();
  constructor(private origin: string) {}
  async fetch(path: string, init: RequestInit = {}): Promise<Response> {
    const response = await fetch(new URL(path, this.origin), {
      redirect: "manual", ...init,
      headers: { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(init.method === "POST" ? { origin: this.origin } : {}), ...init.headers },
    });
    for (const cookie of response.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie)!;
      this.jar.set(name!, value!);
    }
    return response;
  }
  async submit(page: string, fields: Record<string, string>): Promise<Response> {
    const html = await (await this.fetch(page)).text();
    const hidden = Object.fromEntries([...html.matchAll(/type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
    return this.fetch(/action="([^"]+)"/.exec(html)![1]!, { method: "POST", body: new URLSearchParams({ ...hidden, ...fields }) });
  }
  async post(path: string, args: unknown[] = [], headers: Record<string, string> = {}): Promise<{ status: number; value: any; open?: string; error?: string }> {
    const response = await this.fetch(`/api/${path}`, { method: "POST", body: JSON.stringify({ args }), headers: { "content-type": "application/json", ...headers } });
    return { status: response.status, ...await response.json().catch(() => ({})) as { value: unknown } };
  }
}

const account = (name: string) => ({ email: `${name}@example.com`, displayName: name, password: PASSWORD, confirm: PASSWORD });
async function owner(origin: string): Promise<Person> {
  const person = new Person(origin);
  const link = lines.find((line) => line.includes("/auth/setup?token="))!;
  expect((await person.submit(link, account("ada"))).status).toBe(303);
  return person;
}
async function invited(origin: string, by: Person): Promise<Person> {
  const { value } = await by.post("admin/invite", ["bo@example.com"]);
  const person = new Person(origin);
  expect((await person.submit(value.value.link, account("bo"))).status).toBe(303);
  return person;
}

describe("a Deployer server", () => {
  it("prints what a Deployer that set it up looks for, and lets nobody in before", async () => {
    const origin = await start();
    expect(lines.findIndex((l) => l.startsWith(`${origin}/auth/setup?token=`))).toBeGreaterThan(-1);
    expect(lines.at(-1)).toBe(`DraftMesh is running at ${origin}`);
    const stranger = new Person(origin);
    expect((await stranger.fetch("/v1/health")).status).toBe(200);
    expect((await stranger.fetch("/")).headers.get("location")).toBe("/auth/setup");
    expect(await stranger.post("call/list")).toMatchObject({ status: 401, error: "signed_out" });
    expect(await stranger.post("admin/me")).toMatchObject({ status: 401 });
    expect((await stranger.fetch("/api/events")).status).toBe(401);
    expect(calls.filter(([name]) => name !== "list")).toEqual([]);
  });

  it("lets the owner in, and passes checked calls on", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const page = await ada.fetch("/");
    expect(await page.text()).toContain("pages");
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
    // The sign-out form needs its Origin.
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect((await ada.post("admin/me")).value).toMatchObject({ email: "ada@example.com", access: "owner" } satisfies Partial<Me>);
    expect((await ada.post("call/list")).value).toHaveLength(1);
    expect((await ada.post("call/plan", ["d1"])).value).toEqual({ ok: true, value: null });
    // An argument that was left out.
    await ada.post("call/create", ["aws", null]);
    expect(calls.filter(([name]) => name !== "list")).toEqual([["plan", ["d1"]], ["create", ["aws", undefined]]]);
    expect((await ada.post("call/plan", ["../../etc"])).value.ok).toBe(false);
    for (const name of ["shutdown", "revealFolder", "copyText", "constructor", "list/x"]) expect((await ada.post(`call/${name}`, ["d1"])).status).toBe(404);
    expect(calls).toHaveLength(4);
  });

  it("refuses other sites, other names and other methods", async () => {
    const origin = await start();
    const ada = await owner(origin);
    expect((await ada.post("call/plan", ["d1"], { origin: "https://evil.example.com" })).status).toBe(403);
    expect((await ada.fetch("/api/call/plan", { method: "DELETE" })).status).toBe(403);
    expect((await ada.fetch("/api/call/plan", { method: "POST", body: "args=d1", headers: { "content-type": "text/plain" } })).status).toBe(415);
    const status = await new Promise((resolve, reject) => {
      request(`${origin}/`, { headers: { host: "evil.example.com" } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end();
    });
    expect(status).toBe(421);
    expect(calls.map(([name]) => name)).not.toContain("plan");
  });

  it("opens only to the networks it was given", async () => {
    const origin = await start({ DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: "203.0.113.0/24", DRAFTMESH_TRUSTED_PROXY: "true" });
    const from = async (path: string, address?: string) => (await fetch(origin + path, { redirect: "manual", headers: address ? { "x-forwarded-for": address } : {} })).status;
    expect(await from("/auth/login", "203.0.113.5")).not.toBe(403);
    expect(await from("/auth/login", "198.51.100.5")).toBe(403);
    expect(await from("/auth/login", "203.0.113.5, 198.51.100.5")).toBe(403);
    expect(await from("/", undefined)).toBe(403);
    expect(await from("/v1/health", "198.51.100.5")).toBe(200);
  });

  it("invites administrators, who cannot decide about others, and takes access away at once", async () => {
    const origin = await start();
    const ada = await owner(origin);
    expect((await ada.post("admin/invite", [""])).value).toMatchObject({ ok: false, fields: { email: expect.any(String) } });
    const bo = await invited(origin, ada);
    expect((await bo.post("admin/me")).value.access).toBe("admin");
    expect((await bo.post("call/list")).status).toBe(200);
    expect((await bo.post("admin/people")).value).toMatchObject({ ok: false });
    expect((await bo.post("admin/invite", ["cy@example.com"])).value).toMatchObject({ ok: false });

    const { people, invites } = (await ada.post("admin/people")).value as People;
    expect(people.map((p) => p.access)).toEqual(["owner", "admin"]);
    expect(invites).toEqual([]);
    const [me, him] = people;
    expect((await ada.post("admin/setAccess", [me!.id, "admin"])).value).toMatchObject({ ok: false, error: { title: "This is the only owner." } });
    const events = await bo.fetch("/api/events");
    expect((await ada.post("admin/setAccess", [him!.id, "off"])).value).toEqual({ ok: true, value: null });
    await events.text(); // Ends, because the server ended it.
    expect((await bo.post("call/list")).status).toBe(401);
    expect((await ada.post("admin/setAccess", [him!.id, "everything"])).status).toBe(500);
  });

  it("signs people in through the organization's provider, by invitation only", async () => {
    const idp = await startFakeOidcIssuer();
    try {
      const origin = await start({
        DRAFTMESH_AUTH_PROVIDER: "oidc", DRAFTMESH_OIDC_ISSUER: idp.issuer, DRAFTMESH_OIDC_CLIENT_ID: idp.clientId,
        DRAFTMESH_OIDC_CLIENT_SECRET: idp.clientSecret!, DRAFTMESH_OIDC_NAME: "Example",
      });
      const signIn = async (name: string, path: string): Promise<Person> => {
        const person = new Person(origin);
        idp.setUser({ sub: name, email: `${name}@example.com`, emailVerified: true, name });
        let at = await person.fetch(path);
        for (let i = 0; i < 6 && at.headers.get("location"); i += 1) {
          const next = new URL(at.headers.get("location")!, origin);
          at = next.origin === origin ? await person.fetch(next.href) : await fetch(next, { redirect: "manual" });
        }
        return person;
      };
      const ada = await signIn("ada", `${lines.find((line) => line.includes("/auth/setup?token="))!}&continue=1`);
      expect((await ada.post("admin/me")).value).toMatchObject({ email: "ada@example.com", access: "owner" });
      const stranger = await signIn("eve", "/auth/login");
      expect((await stranger.post("call/list")).status).toBe(401);
      const { value } = await ada.post("admin/invite", ["bo@example.com"]);
      const bo = await signIn("bo", `${value.value.link}&continue=1`);
      expect((await bo.post("admin/me")).value).toMatchObject({ email: "bo@example.com", access: "admin" });
    } finally {
      await idp.close();
    }
  });

  it("tells every open page about changes", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const response = await ada.fetch("/api/events");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const next = async (): Promise<ServerEvent> => JSON.parse((await reader.read()).value!.replace(/^data: /, "")) as ServerEvent;
    expect(await next()).toMatchObject({ type: "snapshot", views: [{ id: "d1" }] });
    parts.onChange({ ...views[0]!, stage: "ready" });
    expect(await next()).toMatchObject({ type: "changed", view: { id: "d1", stage: "ready" } });
    parts.onRemoved("d1");
    expect(await next()).toEqual({ type: "removed", id: "d1" });
    await reader.cancel();
  });

  it("opens a setup link once, for the person who asked", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const bo = await invited(origin, ada);
    const { value, open } = await ada.post("call/openSetupLink", ["d1"]);
    expect(value).toEqual({ ok: true, value: null });
    expect(open).toMatch(/^\/open\/[0-9a-f-]+$/);
    expect((await bo.fetch(open!)).status).toBe(404);
    expect((await ada.fetch(open!)).headers.get("location")).toBe("https://docs.example.com/auth/setup?token=example");
    expect((await ada.fetch(open!)).status).toBe(404);
  });

  it("writes down who did what, and never the credentials", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const token = ["dop", "v1", "example"].join("_");
    await ada.post("call/connect", ["d1", { target: "digitalocean", token }, true]);
    await ada.post("call/list");
    const file = readFileSync(join(dir, "data/activity.log"), "utf8");
    expect(file.trim().split("\n").map((l) => JSON.parse(l))).toEqual([
      { at: expect.any(String), who: "ada@example.com", action: "connect", about: "docs.example.com", ok: true },
    ]);
    expect((await ada.post("admin/activity")).value).toHaveLength(1);
    expect(file + lines.join("\n")).not.toContain(token);
  });

  it("holds an uploaded key file until the call that uses it", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const { value } = await ada.post("call/pickFile", ["key.json", "{}"]);
    expect(value).toEqual({ ref: expect.any(String), name: "key.json" });
    expect(await parts.picker.read(value.ref)).toBe("{}");
  });

  it("speaks of the Deployer on its sign-in pages", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const { value } = await ada.post("admin/invite", ["bo@example.com"]);
    const page = await (await new Person(origin).fetch(value.value.link)).text();
    expect(page).toContain("Join GordoLabs Deployer");
    expect(page).toContain("<title>GordoLabs</title>");
    expect(page).toContain("an administrator (can deploy");
    expect(page).not.toMatch(/editor|document/);
  });

  it("signs out", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const csrf = ada.jar.get("dm_csrf")!;
    expect((await ada.fetch("/auth/logout", { method: "POST", body: new URLSearchParams({ csrf }) })).status).toBe(303);
    expect((await ada.post("call/list")).status).toBe(401);
  });
});
