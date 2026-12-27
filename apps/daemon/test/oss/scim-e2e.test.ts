// Directory sync on a composed host with single sign-on: an owner turns it on in Settings, the directory
// adds somebody, they sign in, and removing them in the directory ends their session.
import * as fs from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../../../test/helpers/fake-oidc-issuer.js";
import { api, bootHost, createTestBrowser, decodeHtml, discoverToken, sessionCookie, setupLinkFrom, type BootedHost } from "./e2e-browser.js";

const ROOT = { sub: "root", email: "root@example.com", emailVerified: true, name: "Root" };
const ADA = { sub: "ada", email: "ada@example.com", emailVerified: true, name: "Ada" };
let issuer: FakeOidcIssuer;
let host: BootedHost;
let origin: string;
const owner = createTestBrowser();

beforeAll(async () => {
  issuer = await startFakeOidcIssuer({ registration: false, user: { ...ROOT } });
  host = await bootHost({
    env: {
      DRAFTMESH_AUTH_PROVIDER: "oidc", DRAFTMESH_OIDC_ISSUER: issuer.issuer, DRAFTMESH_OIDC_CLIENT_ID: issuer.clientId,
      DRAFTMESH_OIDC_CLIENT_SECRET: issuer.clientSecret ?? "", DRAFTMESH_PORT: "0",
    },
  });
  origin = host.origin;
  const landing = await owner.go(setupLinkFrom(host.log));
  await owner.go(new URL(decodeHtml(/href="([^"]*continue=1[^"]*)"/.exec(landing.text)![1]!), origin).toString());
});
afterAll(async () => {
  await host?.close();
  await issuer?.close();
  if (host) fs.rmSync(host.cwd, { recursive: true, force: true });
});

const scim = (method: string, path: string, token: string, json?: unknown) =>
  fetch(`${origin}/scim/v2${path}`, {
    method, headers: { authorization: `Bearer ${token}` }, ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });

it("goes from turning sync on to somebody leaving the company", async () => {
  const cookie = sessionCookie(owner, origin);
  const bearer = await discoverToken(owner, origin);
  // Off until an owner turns it on, and a signed-in owner's cookie is no way in.
  expect((await fetch(`${origin}/scim/v2/Users`, { headers: { cookie: cookie! } })).status).toBe(401);
  const on = await api(origin, "POST", "/v1/instance/directory", { cookie, bearer, sendOrigin: true, json: { role: "editor" } });
  expect(on.status, on.body).toBe(201);
  const { token, directory } = on.json<{ token: string; directory: { url: string } }>();
  expect(directory.url).toBe(`${origin}/scim/v2`);

  const added = await scim("POST", "/Users", token, { userName: ADA.email, active: true, displayName: "Ada" });
  expect(added.status).toBe(201);
  const { id } = (await added.json()) as { id: string };

  issuer.setUser({ ...ADA });
  const ada = createTestBrowser();
  expect((await ada.go(`${origin}/auth/login`)).url).toBe(`${origin}/`);
  const meOf = async () => (await api(origin, "GET", "/v1/auth/me", { cookie: sessionCookie(ada, origin) })).json<{ signedIn: boolean }>();
  expect(await meOf()).toMatchObject({ signedIn: true });

  // The token opens the directory door and nothing else.
  expect((await fetch(`${origin}/v1/instance/members`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(401);
  expect((await fetch(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" })).status).toBe(401);

  expect((await scim("DELETE", `/Users/${id}`, token)).status).toBe(204);
  expect((await meOf()).signedIn).toBe(false);
  const back = await createTestBrowser().go(`${origin}/auth/login`);
  expect(back.status).toBe(403);
  expect(host.log.join("\n")).not.toContain(token);
});
