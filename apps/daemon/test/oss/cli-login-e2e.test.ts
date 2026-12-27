// Phase 6 acceptance, Docker-free: the real `draftmesh login` (runLogin) and `draftmesh logout`
// (runLogout) against a composed OSS host under every sign-in provider — none, builtin, oidc (the
// in-process fake issuer) and workos (a fake SDK). `deps.openBrowser` drives a cookie-jar browser
// through the approval page and delivers the loopback callback; the stored PAT then works on
// /v1/instance/tokens until logout revokes it. Also: deny, code replay, and headless env use.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { WorkosSdkLike } from "@draftmesh/server/auth/providers/external-types";
import { startFakeOidcIssuer, type FakeOidcIssuer } from "../../../../test/helpers/fake-oidc-issuer.js";
import { readStoredCredentials } from "../../src/cli/credentials.js";
import { selectHostedMode } from "../../src/cli/hosted-mode.js";
import { runLogin, runLogout, type LoginDeps } from "../../src/cli/login.js";
import { createInstanceAdmin } from "../../src/oss/instance-admin.js";
import {
  api,
  bootHost,
  createTestBrowser,
  decodeHtml,
  setupLinkFrom,
  type BootedHost,
  type GoResult,
  type TestBrowser,
} from "./e2e-browser.js";

const PASSWORD = "correct horse battery staple 42";
const tempDirs: string[] = [];
const hosts: BootedHost[] = [];
const issuers: FakeOidcIssuer[] = [];

afterAll(async () => {
  for (const h of hosts.splice(0)) await h.close().catch(() => {});
  for (const i of issuers.splice(0)) await i.close().catch(() => {});
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function boot(env: Record<string, string>, authDeps?: Parameters<typeof bootHost>[0]["authDeps"]): Promise<BootedHost> {
  const host = await bootHost({ env, ...(authDeps !== undefined ? { authDeps } : {}) });
  hosts.push(host);
  tempDirs.push(host.cwd);
  return host;
}

function tempCredentialsPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-p6-cli-"));
  tempDirs.push(dir);
  return path.join(dir, "credentials.json");
}

/** The loopback origin the CLI listens on, read from the approval URL's redirect_uri. */
function cliOriginOf(approvalUrl: string): string {
  const redirect = new URL(approvalUrl).searchParams.get("redirect_uri");
  if (redirect === null) throw new Error(`approval URL without redirect_uri: ${approvalUrl}`);
  return new URL(redirect).origin;
}

interface CliRun {
  code: number;
  deps: LoginDeps;
  logs: string[];
  warnings: string[];
  /** The exact /cli/token request body runLogin sent (for the replay case). */
  tokenBody: string | null;
}

/** The driver gets the approval URL and must leave the browser at the CLI's loopback callback. */
type Driver = (approvalUrl: string) => Promise<void>;

function loginDeps(credentialsPath: string, driver: Driver, sink: { error?: unknown; tokenBody: string | null; logs: string[]; warnings: string[] }): LoginDeps {
  return {
    fetchImpl: async (input, init) => {
      if (input.endsWith("/cli/token") && typeof init?.body === "string") sink.tokenBody = init.body;
      return fetch(input, init);
    },
    now: () => Date.now(),
    hostname: "e2e-host",
    credentialsPath,
    env: {},
    log: (line) => sink.logs.push(line),
    warn: (line) => sink.warnings.push(line),
    openBrowser: async (url) => {
      try {
        await driver(url);
      } catch (err) {
        sink.error = err;
      }
      return true;
    },
    timeoutMs: 15_000,
  };
}

async function cliLogin(origin: string, credentialsPath: string, driver: Driver): Promise<CliRun> {
  const sink: { error?: unknown; tokenBody: string | null; logs: string[]; warnings: string[] } = {
    tokenBody: null,
    logs: [],
    warnings: [],
  };
  const deps = loginDeps(credentialsPath, driver, sink);
  const code = await runLogin({ origin, openBrowser: true, json: false }, deps);
  if (sink.error !== undefined) throw sink.error;
  return { code, deps, logs: sink.logs, warnings: sink.warnings, tokenBody: sink.tokenBody };
}

/** On the approval page: POST the decision, then deliver the loopback Location to the CLI. */
async function decide(browser: TestBrowser, page: GoResult, origin: string, cliOrigin: string, decision: "approve" | "deny"): Promise<void> {
  expect(page.status, page.text).toBe(200);
  expect(new URL(page.url).pathname).toBe("/cli/authorize");
  const form = browser.form(page.text);
  expect(form.fields["request"]).toBeTruthy();
  const posted = await browser.go(new URL(form.action, page.url).toString(), {
    method: "POST",
    origin,
    form: { request: form.fields["request"]!, decision },
    stopAt: [cliOrigin],
  });
  expect(posted.status, posted.text).toBe(303);
  expect(posted.location).not.toBeNull();
  const back = new URL(posted.location!);
  expect(back.origin).toBe(cliOrigin);
  if (decision === "deny") expect(back.searchParams.get("error")).toBe("access_denied");
  else expect(back.searchParams.get("code")).toBeTruthy();
  const delivered = await browser.go(posted.location!);
  expect(delivered.status).toBe(200);
}

/** After a successful login: the stored PAT lists itself; logout revokes it and removes the file. */
async function assertStoredTokenThenLogout(origin: string, run: CliRun): Promise<void> {
  expect(run.code, run.warnings.join("\n")).toBe(0);
  const stored = await readStoredCredentials(run.deps.credentialsPath);
  expect(stored.kind).toBe("ok");
  if (stored.kind !== "ok") return;
  expect(stored.credentials.origin).toBe(origin);
  expect(stored.credentials.token.startsWith("dm_pat_")).toBe(true);

  const listed = await api(origin, "GET", "/v1/instance/tokens", { bearer: stored.credentials.token });
  expect(listed.status, listed.body).toBe(200);
  expect(listed.json<{ tokens: Array<{ id: string }> }>().tokens.map((t) => t.id)).toContain(stored.credentials.id);

  expect(await runLogout(run.deps)).toBe(0);
  const after = await api(origin, "GET", "/v1/instance/tokens", { bearer: stored.credentials.token });
  expect(after.status).toBe(401);
  expect(fs.existsSync(run.deps.credentialsPath)).toBe(false);
}

/** Owner bootstrap for the external providers, in its own browser: setup link → Continue → IdP → back. */
async function bootstrapExternalOwner(host: BootedHost): Promise<void> {
  const b = createTestBrowser();
  const landing = await b.go(setupLinkFrom(host.log));
  expect(landing.status).toBe(200);
  const m = /href="([^"]*continue=1[^"]*)"/.exec(landing.text);
  expect(m).not.toBeNull();
  const done = await b.go(new URL(decodeHtml(m![1]!), host.origin).toString());
  expect(done.url).toBe(`${host.origin}/`);
  expect(b.cookie(host.origin, "dm_session")).toBeTruthy();
}

describe("draftmesh login, provider none", () => {
  let host: BootedHost;
  beforeAll(async () => {
    host = await boot({});
  });

  it("approves as the local owner without any sign-in hop, then logout revokes", async () => {
    const browser = createTestBrowser();
    let approvalText = "";
    let approvalHops: string[] = [];
    const run = await cliLogin(host.origin, tempCredentialsPath(), async (url) => {
      const cliOrigin = cliOriginOf(url);
      const page = await browser.go(url, { stopAt: [cliOrigin] });
      approvalText = page.text;
      approvalHops = page.hops;
      await decide(browser, page, host.origin, cliOrigin, "approve");
    });
    expect(approvalHops).toHaveLength(1);
    expect(approvalText).toContain("Local Owner");
    await assertStoredTokenThenLogout(host.origin, run);
  });

  it("deny: runLogin returns 1 and stores nothing", async () => {
    const browser = createTestBrowser();
    const credentialsPath = tempCredentialsPath();
    const run = await cliLogin(host.origin, credentialsPath, async (url) => {
      const cliOrigin = cliOriginOf(url);
      await decide(browser, await browser.go(url, { stopAt: [cliOrigin] }), host.origin, cliOrigin, "deny");
    });
    expect(run.code).toBe(1);
    expect(run.tokenBody).toBeNull();
    expect(fs.existsSync(credentialsPath)).toBe(false);
  });

  it("code replay: the same code + verifier at /cli/token after a successful login → 400 invalid_grant", async () => {
    const browser = createTestBrowser();
    const run = await cliLogin(host.origin, tempCredentialsPath(), async (url) => {
      const cliOrigin = cliOriginOf(url);
      await decide(browser, await browser.go(url, { stopAt: [cliOrigin] }), host.origin, cliOrigin, "approve");
    });
    expect(run.code, run.warnings.join("\n")).toBe(0);
    expect(run.tokenBody).not.toBeNull();
    const replay = await fetch(`${host.origin}/cli/token`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: run.tokenBody!,
    });
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ code: "bad_request", error: "invalid_grant" });
    await runLogout(run.deps);
  });

  it("headless: DRAFTMESH_API_ORIGIN + DRAFTMESH_API_TOKEN select env with no credentials file; the PAT works", async () => {
    const owner = await host.server.meta.ensureLocalOwner("Local Owner");
    const admin = createInstanceAdmin({ meta: host.server.meta, publicOrigin: () => host.origin, providerKind: "none" });
    const { rawToken } = await admin.mintPat({ member: owner, name: "headless e2e", ttlDays: null });
    const credentialsPath = tempCredentialsPath();
    const stored = await readStoredCredentials(credentialsPath);
    expect(stored.kind).toBe("none");

    const selected = selectHostedMode(
      ["doc", "list"],
      { DRAFTMESH_API_ORIGIN: host.origin, DRAFTMESH_API_TOKEN: rawToken },
      null,
    );
    expect(selected.kind).toBe("hosted");
    if (selected.kind !== "hosted") return;
    expect(selected.target).toMatchObject({ origin: host.origin, token: rawToken, source: "env" });
    expect(selected.argv).toEqual(["doc", "list"]);

    const listed = await api(host.origin, "GET", "/v1/instance/tokens", { bearer: selected.target.token! });
    expect(listed.status, listed.body).toBe(200);
  });
});

describe("draftmesh login, provider builtin", () => {
  let host: BootedHost;
  beforeAll(async () => {
    host = await boot({ DRAFTMESH_AUTH_PROVIDER: "builtin" });
    // Claim the owner through the builtin setup form in its own browser.
    const b = createTestBrowser();
    const page = await b.go(setupLinkFrom(host.log));
    expect(page.status).toBe(200);
    const form = b.form(page.text);
    const claimed = await b.go(new URL(form.action || "/auth/setup", host.origin).toString(), {
      method: "POST",
      origin: host.origin,
      form: { ...form.fields, email: "owner@example.com", displayName: "Olive Owner", password: PASSWORD, confirm: PASSWORD },
      stopAt: [host.origin],
    });
    expect(claimed.status, claimed.text).toBe(303);
  });

  it("an approval GET without a session goes to /auth/login with return_to, and the form login comes back", async () => {
    const browser = createTestBrowser();
    let loginHop = "";
    const run = await cliLogin(host.origin, tempCredentialsPath(), async (url) => {
      const cliOrigin = cliOriginOf(url);
      const first = await browser.go(url, { stopAt: [cliOrigin] });
      expect(first.hops).toHaveLength(2);
      loginHop = first.hops[1]!;
      expect(first.status).toBe(200);
      const login = browser.form(first.text);
      const page = await browser.go(new URL(login.action || "/auth/login", first.url).toString(), {
        method: "POST",
        origin: host.origin,
        form: { ...login.fields, email: "owner@example.com", password: PASSWORD },
        stopAt: [cliOrigin],
      });
      expect(new URL(page.url).pathname).toBe("/cli/authorize");
      await decide(browser, page, host.origin, cliOrigin, "approve");
    });
    expect(loginHop.startsWith(`${host.origin}/auth/login?return_to=%2Fcli%2Fauthorize`)).toBe(true);
    await assertStoredTokenThenLogout(host.origin, run);
  });
});

describe("draftmesh login, provider oidc (fake issuer)", () => {
  let host: BootedHost;
  let issuer: FakeOidcIssuer;
  beforeAll(async () => {
    issuer = await startFakeOidcIssuer({ registration: false });
    issuers.push(issuer);
    host = await boot({
      DRAFTMESH_AUTH_PROVIDER: "oidc",
      DRAFTMESH_OIDC_ISSUER: issuer.issuer,
      DRAFTMESH_OIDC_CLIENT_ID: issuer.clientId,
      DRAFTMESH_OIDC_CLIENT_SECRET: issuer.clientSecret ?? "",
    });
    await bootstrapExternalOwner(host);
  });

  it("the CLI browser has no session: IdP /authorize → /auth/callback → /cli/authorize, then approve", async () => {
    const browser = createTestBrowser();
    let hops: string[] = [];
    const run = await cliLogin(host.origin, tempCredentialsPath(), async (url) => {
      const cliOrigin = cliOriginOf(url);
      const page = await browser.go(url, { stopAt: [cliOrigin] });
      hops = page.hops;
      await decide(browser, page, host.origin, cliOrigin, "approve");
    });
    const issuerOrigin = new URL(issuer.issuer).origin;
    const iAuthorize = hops.findIndex((h) => h.startsWith(`${issuerOrigin}/authorize`));
    const iCallback = hops.findIndex((h) => h.startsWith(`${host.origin}/auth/callback`));
    expect(iAuthorize).toBeGreaterThan(0);
    expect(iCallback).toBeGreaterThan(iAuthorize);
    expect(new URL(hops[hops.length - 1]!).pathname).toBe("/cli/authorize");
    await assertStoredTokenThenLogout(host.origin, run);
  });
});

describe("draftmesh login, provider workos (fake SDK)", () => {
  let host: BootedHost;
  const sdk: WorkosSdkLike = {
    userManagement: {
      getAuthorizationUrl: (o) => `${o.redirectUri}?code=c1&state=${encodeURIComponent(o.state)}`,
      authenticateWithCode: async ({ code }) => {
        if (code !== "c1") throw new Error("unknown code");
        return {
          user: { id: "user_01E2E", email: "ada@example.com", emailVerified: true, firstName: "Ada", lastName: "Lovelace" },
          accessToken: "not-a-jwt",
        };
      },
      getLogoutUrl: ({ sessionId }) => `https://example.authkit.app/logout?session_id=${sessionId}`,
      listOrganizationMemberships: async () => ({ autoPagination: async () => [] }),
      listUsers: async () => ({ autoPagination: async () => [] }),
    },
  };
  beforeAll(async () => {
    host = await boot(
      {
        DRAFTMESH_AUTH_PROVIDER: "workos",
        DRAFTMESH_WORKOS_CLIENT_ID: "client_e2e",
        DRAFTMESH_WORKOS_API_KEY: "sk_test_e2e_fake",
      },
      { loadWorkosSdk: async () => sdk },
    );
    await bootstrapExternalOwner(host);
  });

  it("signs in through the fake SDK round trip, approves, and records token.created", async () => {
    const browser = createTestBrowser();
    const run = await cliLogin(host.origin, tempCredentialsPath(), async (url) => {
      const cliOrigin = cliOriginOf(url);
      const page = await browser.go(url, { stopAt: [cliOrigin] });
      expect(page.hops.some((h) => h.startsWith(`${host.origin}/auth/callback?code=c1`))).toBe(true);
      await decide(browser, page, host.origin, cliOrigin, "approve");
    });
    expect(run.code, run.warnings.join("\n")).toBe(0);
    const stored = await readStoredCredentials(run.deps.credentialsPath);
    expect(stored.kind).toBe("ok");
    const tokenId = stored.kind === "ok" ? stored.credentials.id : "";
    const activity = await host.server.meta.activity.list({ limit: 500 });
    expect(
      activity.some((a) => a.action === "token.created" && (a.detail as Record<string, unknown> | null)?.["tokenId"] === tokenId),
    ).toBe(true);
    await assertStoredTokenThenLogout(host.origin, run);
  });
});
