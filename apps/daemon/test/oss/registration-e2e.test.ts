// auth.allowRegistration through the whole server (front, builtin provider, instance routes):
// ask to join, be refused, be approved by the owner over /v1/instance, then sign in.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startOss } from "../../src/oss/start.js";
import type { OssServerHandle } from "../../src/oss/types.js";

const PASSWORD = "correct horse battery staple";

let server: OssServerHandle | undefined;
let cwd = "";
afterEach(async () => {
  await server?.close();
  server = undefined;
  fs.rmSync(cwd, { recursive: true, force: true });
});

async function boot(env: Record<string, string>) {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dm-registration-"));
  const logs: string[] = [];
  server = await startOss({
    cwd,
    env: { DRAFTMESH_AUTH_PROVIDER: "builtin", DRAFTMESH_STORE: "temp:", ...env },
    log: (line) => logs.push(line),
    overrides: { port: 0 },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const cookies = (res: Response): string =>
    res.headers.getSetCookie().map((c) => c.split(";")[0]!).filter((c) => !c.endsWith("=")).join("; ");
  const field = (html: string, name: string): string => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";
  /** GET the form, then POST it with its csrf (and token, when it has one). */
  const submit = async (formPath: string, fields: Record<string, string>): Promise<Response> => {
    const page = await fetch(origin + formPath, { redirect: "manual" });
    const html = await page.text();
    const token = field(html, "token");
    return fetch(origin + formPath.split("?")[0], {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded", origin, cookie: cookies(page) },
      body: new URLSearchParams({ csrf: field(html, "csrf"), ...(token !== "" ? { token } : {}), ...fields }).toString(),
    });
  };
  const link = new URL(logs.find((l) => l.includes("/auth/setup?token="))!.trim());
  const claimed = await submit(link.pathname + link.search, {
    email: "owner@example.com", displayName: "Owner", password: PASSWORD, confirm: PASSWORD,
  });
  expect(claimed.status).toBe(303);
  const owner = cookies(claimed);
  const discovery = await fetch(`${origin}/__draftmesh/discovery`, { headers: { cookie: owner, "sec-fetch-site": "same-origin" } });
  const { token } = (await discovery.json()) as { token: string };
  const api = (method: string, p: string, body?: unknown): Promise<Response> =>
    fetch(origin + p, {
      method,
      headers: { cookie: owner, origin, authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  return { origin, submit, api };
}

describe("auth.allowRegistration, end to end", () => {
  it("ask → wait → approve → sign in", async () => {
    const { submit, api } = await boot({ DRAFTMESH_ALLOW_REGISTRATION: "true" });
    const ada = { email: "ada@example.com", password: PASSWORD };
    expect((await submit("/auth/register", { ...ada, displayName: "Ada", confirm: PASSWORD })).status).toBe(200);
    expect((await submit("/auth/login", ada)).status).toBe(401);

    const members = (await (await api("GET", "/v1/instance/members")).json()) as { members: unknown[] };
    expect(members.members).toHaveLength(1);
    const listed = (await (await api("GET", "/v1/instance/registrations")).json()) as {
      enabled: boolean; registrations: Array<{ id: string; email: string }>;
    };
    expect(listed.enabled).toBe(true);
    expect(listed.registrations.map((r) => r.email)).toEqual(["ada@example.com"]);

    const approved = await api("POST", `/v1/instance/registrations/${listed.registrations[0]!.id}`, { role: "commenter" });
    expect(approved.status).toBe(200);
    const signedIn = await submit("/auth/login", ada);
    expect(signedIn.status).toBe(303);
    expect(signedIn.headers.getSetCookie().join()).toContain("dm_session=");
  });

  it("is off by default", async () => {
    const { origin, api } = await boot({});
    expect((await fetch(`${origin}/auth/register`)).status).toBe(404);
    expect(await (await api("GET", "/v1/instance/registrations")).json()).toEqual({ enabled: false, registrations: [] });
  });
});
