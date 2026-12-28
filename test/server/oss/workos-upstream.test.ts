// Phase 6 (workos): the WorkOS AuthKit upstream over a recording fake SDK. Docker-free, no network.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { UnsecuredJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import {
  UpstreamAuthError,
  type WorkosProviderConfig,
  type WorkosSdkLike,
} from "@draftmesh/server/auth/providers/external-types";
import { OptionalModuleMissingError } from "@draftmesh/platform/optional-module";
import { WORKOS_SDK_FEATURE, createWorkosUpstream } from "@draftmesh/server/auth/providers/workos";

const SOURCE_PATH = fileURLToPath(
  new URL("../../../apps/server/src/auth/providers/workos.ts", import.meta.url),
);

const ACCESS_TOKEN = new UnsecuredJWT({ sid: "session_123" }).encode();

function cfg(over: Partial<WorkosProviderConfig> = {}): WorkosProviderConfig {
  return {
    clientId: "client_01TEST",
    apiKey: "sk_test_SECRET",
    authkitDomain: null,
    endSessionOnLogout: true,
    name: "WorkOS",
    organizationId: null,
    joinRole: "commenter",
    ...over,
  };
}

type User = Awaited<ReturnType<WorkosSdkLike["userManagement"]["authenticateWithCode"]>>["user"];

function fakeSdk(opts: {
  user?: Partial<User>;
  accessToken?: string;
  exchangeError?: Error;
  logoutError?: Error;
  listError?: Error;
  memberships?: { userId: string; status: string }[];
  users?: User[];
} = {}) {
  const calls = {
    getAuthorizationUrl: [] as unknown[],
    authenticateWithCode: [] as unknown[],
    getLogoutUrl: [] as unknown[],
    listOrganizationMemberships: [] as unknown[],
    listUsers: [] as unknown[],
  };
  const sdk: WorkosSdkLike = {
    userManagement: {
      getAuthorizationUrl(o) {
        calls.getAuthorizationUrl.push(o);
        return `https://api.workos.example/user_management/authorize?client_id=${o.clientId}&state=${o.state}`;
      },
      async authenticateWithCode(o) {
        calls.authenticateWithCode.push(o);
        if (opts.exchangeError) throw opts.exchangeError;
        return {
          user: {
            id: "user_01",
            email: "ada@id.example.com",
            emailVerified: true,
            firstName: "Ada",
            lastName: "Lovelace",
            ...opts.user,
          },
          accessToken: opts.accessToken ?? ACCESS_TOKEN,
          refreshToken: "refresh_never_kept",
        } as Awaited<ReturnType<WorkosSdkLike["userManagement"]["authenticateWithCode"]>>;
      },
      getLogoutUrl(o) {
        calls.getLogoutUrl.push(o);
        if (opts.logoutError) throw opts.logoutError;
        return `https://api.workos.example/user_management/sessions/logout?session_id=${o.sessionId}&return_to=${encodeURIComponent(o.returnTo ?? "")}`;
      },
      async listOrganizationMemberships(o) {
        calls.listOrganizationMemberships.push(o);
        if (opts.listError) throw opts.listError;
        const rows = opts.memberships ?? [];
        return { autoPagination: async () => rows.filter((m) => o.userId === undefined || m.userId === o.userId) };
      },
      async listUsers(o) {
        calls.listUsers.push(o);
        return { autoPagination: async () => opts.users ?? [] };
      },
    },
  };
  return { sdk, calls };
}

const AUTHZ = {
  redirectUri: "http://127.0.0.1:4400/auth/callback",
  state: "s".repeat(43),
  nonce: "n".repeat(43),
  codeChallenge: "c".repeat(43),
};
const COMPLETE = { code: "code_abc", codeVerifier: "v".repeat(43), nonce: "n".repeat(43), redirectUri: AUTHZ.redirectUri };

describe("workos upstream: the organization", () => {
  const org = cfg({ organizationId: "org_example", joinRole: "editor" });
  const up = (o: Parameters<typeof fakeSdk>[0]) => {
    const { sdk, calls } = fakeSdk(o);
    return { directory: createWorkosUpstream(org, { loadSdk: async () => sdk }).directory!, calls };
  };

  it("has a directory only with an organizationId", () => {
    expect(createWorkosUpstream(cfg(), { loadSdk: async () => fakeSdk().sdk }).directory).toBeUndefined();
    expect(up({}).directory).toMatchObject({ organizationId: "org_example", joinRole: "editor" });
  });

  it("lists everyone, turned off or not, and never passes a limit (it would stop at one page)", async () => {
    const { directory, calls } = up({ memberships: [{ userId: "user_01", status: "active" }, { userId: "user_02", status: "inactive" }] });
    expect(await directory.list()).toEqual([{ subject: "user_01", active: true }, { subject: "user_02", active: false }]);
    expect(await directory.isActive("user_01")).toBe(true);
    expect(await directory.isActive("user_02")).toBe(false);
    expect(await directory.isActive("user_03")).toBe(false);
    expect(calls.listOrganizationMemberships[0]).toEqual({ organizationId: "org_example", statuses: ["active", "inactive"] });
    expect(calls.listOrganizationMemberships[1]).toEqual({ organizationId: "org_example", userId: "user_01", statuses: ["active"] });
  });

  it("maps people like a sign-in does", async () => {
    const { directory } = up({ users: [{ id: "user_01", email: "ada@id.example.com", emailVerified: true, firstName: "Ada", lastName: null }] });
    expect(await directory.people()).toEqual([{ subject: "user_01", email: "ada@id.example.com", emailVerified: true, displayName: "Ada" }]);
  });

  it("throws, without the SDK's own message, when WorkOS does not answer", async () => {
    const { directory } = up({ listError: new Error("refused sk_test_SECRET") });
    for (const call of [directory.list(), directory.isActive("user_01")]) {
      const err = await call.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UpstreamAuthError);
      expect((err as Error).message).not.toContain("sk_test");
    }
  });
});

describe("workos upstream", () => {
  it("exposes kind, label and subject namespace", () => {
    const up = createWorkosUpstream(cfg({ name: "Acme SSO" }), { loadSdk: async () => fakeSdk().sdk });
    expect(up.kind).toBe("workos");
    expect(up.label).toBe("Acme SSO");
    expect(up.subjectNamespace).toBe("workos:client_01TEST");
  });

  it("builds the AuthKit authorization URL with PKCE, loginHint only when given, never the nonce", async () => {
    const { sdk, calls } = fakeSdk();
    const up = createWorkosUpstream(cfg(), { loadSdk: async () => sdk });
    const url = await up.authorizationUrl(AUTHZ);
    expect(url).toContain("client_id=client_01TEST");
    expect(calls.getAuthorizationUrl[0]).toEqual({
      provider: "authkit",
      clientId: "client_01TEST",
      redirectUri: AUTHZ.redirectUri,
      state: AUTHZ.state,
      codeChallenge: AUTHZ.codeChallenge,
      codeChallengeMethod: "S256",
    });
    await up.authorizationUrl({ ...AUTHZ, loginHint: "ada@id.example.com" });
    expect(calls.getAuthorizationUrl[1]).toMatchObject({ loginHint: "ada@id.example.com" });
    for (const c of calls.getAuthorizationUrl) {
      expect(JSON.stringify(c)).not.toContain(AUTHZ.nonce);
      expect(c).not.toHaveProperty("nonce");
    }
  });

  it("maps getAuthorizationUrl throws to config_invalid", async () => {
    const { sdk } = fakeSdk();
    sdk.userManagement.getAuthorizationUrl = () => {
      throw new Error("boom sk_test_SECRET");
    };
    const up = createWorkosUpstream(cfg(), { loadSdk: async () => sdk });
    const err = await up.authorizationUrl(AUTHZ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamAuthError);
    expect((err as UpstreamAuthError).reason).toBe("config_invalid");
    expect((err as Error).message).not.toContain("sk_test");
  });

  it("exchanges the code without a session option and maps the user", async () => {
    const { sdk, calls } = fakeSdk();
    const up = createWorkosUpstream(cfg(), { loadSdk: async () => sdk });
    const id = await up.completeSignIn(COMPLETE);
    expect(id).toEqual({
      subject: "user_01",
      email: "ada@id.example.com",
      emailVerified: true,
      displayName: "Ada Lovelace",
      sessionRef: "session_123",
    });
    expect(calls.authenticateWithCode[0]).toEqual({
      clientId: "client_01TEST",
      code: COMPLETE.code,
      codeVerifier: COMPLETE.codeVerifier,
    });
    expect(calls.authenticateWithCode[0]).not.toHaveProperty("session");
    expect(JSON.stringify(id)).not.toContain("refresh_never_kept");
  });

  it("builds displayName from the non-empty name parts, else null; emailVerified only when true", async () => {
    const a = createWorkosUpstream(cfg(), {
      loadSdk: async () => fakeSdk({ user: { firstName: null, lastName: "Lovelace" } }).sdk,
    });
    expect((await a.completeSignIn(COMPLETE)).displayName).toBe("Lovelace");
    const b = createWorkosUpstream(cfg(), {
      loadSdk: async () => fakeSdk({ user: { firstName: null, lastName: "", emailVerified: false } }).sdk,
    });
    const idB = await b.completeSignIn(COMPLETE);
    expect(idB.displayName).toBeNull();
    expect(idB.emailVerified).toBe(false);
  });

  it.each([["empty", ""], ["too long", "x".repeat(256)], ["control char", "user\n01"]])(
    "rejects an unusable user id (%s)",
    async (_name, id) => {
      const up = createWorkosUpstream(cfg(), {
        loadSdk: async () => fakeSdk({ user: { id } }).sdk,
      });
      await expect(up.completeSignIn(COMPLETE)).rejects.toMatchObject({ reason: "token_exchange_failed" });
    },
  );

  it("accepts a 255-char user id", async () => {
    const id = "u".repeat(255);
    const up = createWorkosUpstream(cfg(), { loadSdk: async () => fakeSdk({ user: { id } }).sdk });
    expect((await up.completeSignIn(COMPLETE)).subject).toBe(id);
  });

  it("close() clears the SDK memo", async () => {
    const { sdk } = fakeSdk();
    const loadSdk = vi.fn(async () => sdk);
    const up = createWorkosUpstream(cfg(), { loadSdk });
    await up.authorizationUrl(AUTHZ);
    await up.close();
    await up.authorizationUrl(AUTHZ);
    expect(loadSdk).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["not a JWT", "not-a-jwt"],
    ["sid with odd characters", new UnsecuredJWT({ sid: "sess/../x" }).encode()],
    ["sid not a string", new UnsecuredJWT({ sid: 42 }).encode()],
    ["no sid", new UnsecuredJWT({}).encode()],
  ])("leaves sessionRef undefined when the access token has %s", async (_name, accessToken) => {
    const up = createWorkosUpstream(cfg(), { loadSdk: async () => fakeSdk({ accessToken }).sdk });
    const id = await up.completeSignIn(COMPLETE);
    expect(id.subject).toBe("user_01");
    expect(id.sessionRef).toBeUndefined();
    expect(id).not.toHaveProperty("sessionRef");
  });

  it("maps an exchange failure to token_exchange_failed without echoing the message", async () => {
    const e = Object.assign(new Error("Invalid code xyz sk_test_SECRET"), { status: 400 });
    const up = createWorkosUpstream(cfg(), { loadSdk: async () => fakeSdk({ exchangeError: e }).sdk });
    const err = await up.completeSignIn(COMPLETE).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(UpstreamAuthError);
    expect((err as UpstreamAuthError).reason).toBe("token_exchange_failed");
    expect((err as Error).message).not.toContain("xyz");
    expect((err as Error).message).not.toContain("sk_test");
    expect((err as Error).message).toContain("400");
  });

  it("clears the SDK memo after a load failure so the next call retries", async () => {
    const { sdk } = fakeSdk();
    const loadSdk = vi
      .fn<() => Promise<WorkosSdkLike>>()
      .mockRejectedValueOnce(new Error("Cannot find package '@workos-inc/node' (key sk_test_SECRET)"))
      .mockResolvedValue(sdk);
    const up = createWorkosUpstream(cfg(), { loadSdk });
    const err = await up.authorizationUrl(AUTHZ).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(UpstreamAuthError);
    expect((err as UpstreamAuthError).reason).toBe("config_invalid");
    expect((err as Error).message).toContain("could not load @workos-inc/node");
    expect((err as Error).message).not.toContain("sk_test_SECRET");
    await expect(up.authorizationUrl(AUTHZ)).resolves.toContain("https://");
    expect(loadSdk).toHaveBeenCalledTimes(2);
  });

  it("handles a loader that throws synchronously", async () => {
    const loadSdk = (() => {
      throw new Error("sync");
    }) as unknown as () => Promise<WorkosSdkLike>;
    const up = createWorkosUpstream(cfg(), { loadSdk });
    await expect(up.authorizationUrl(AUTHZ)).rejects.toMatchObject({ reason: "config_invalid" });
  });

  it("start() rethrows a missing @workos-inc/node (install hint); request paths still get config_invalid", async () => {
    const missing = new OptionalModuleMissingError("@workos-inc/node", WORKOS_SDK_FEATURE);
    const logs: string[] = [];
    const up = createWorkosUpstream(cfg(), { loadSdk: async () => Promise.reject(missing) });
    await expect(up.start((l) => logs.push(l))).rejects.toBe(missing);
    expect(missing.message).toContain("npm i -g @workos-inc/node");
    expect(logs.join("\n")).not.toContain("signing in with");
    const err = await up.authorizationUrl(AUTHZ).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(UpstreamAuthError);
    expect((err as UpstreamAuthError).reason).toBe("config_invalid");
  });

  it("start() only logs any other SDK load failure (it may be transient)", async () => {
    const logs: string[] = [];
    const up = createWorkosUpstream(cfg(), { loadSdk: async () => Promise.reject(new Error("boom")) });
    await expect(up.start((l) => logs.push(l))).resolves.toBeUndefined();
    expect(logs.join("\n")).toContain("could not load @workos-inc/node");
  });

  describe("signOutUrl", () => {
    const input = { sessionRef: "session_123", postLogoutRedirectUri: "http://127.0.0.1:4400/auth/login?signed_out=1" };

    it("is null when endSessionOnLogout is false", async () => {
      const { sdk, calls } = fakeSdk();
      const up = createWorkosUpstream(cfg({ endSessionOnLogout: false }), { loadSdk: async () => sdk });
      expect(await up.signOutUrl(input)).toBeNull();
      expect(calls.getLogoutUrl).toHaveLength(0);
    });

    it("returns the SDK logout URL with sessionId/returnTo", async () => {
      const { sdk, calls } = fakeSdk();
      const up = createWorkosUpstream(cfg(), { loadSdk: async () => sdk });
      const url = await up.signOutUrl(input);
      expect(url).toContain("session_id=session_123");
      expect(calls.getLogoutUrl[0]).toEqual({ sessionId: "session_123", returnTo: input.postLogoutRedirectUri });
    });

    it("ends the session for someone switching accounts, even with endSessionOnLogout off", async () => {
      const up = createWorkosUpstream(cfg({ endSessionOnLogout: false }), { loadSdk: async () => fakeSdk().sdk });
      expect(await up.signOutUrl({ ...input, switchAccount: true })).toContain("session_id=session_123");
      expect(await up.signOutUrl({ ...input, sessionRef: null, switchAccount: true })).toBeNull();
    });

    it("is null without a sessionRef", async () => {
      const up = createWorkosUpstream(cfg(), { loadSdk: async () => fakeSdk().sdk });
      expect(await up.signOutUrl({ ...input, sessionRef: null })).toBeNull();
      expect(await up.signOutUrl({ ...input, sessionRef: "" })).toBeNull();
    });

    it("is null when the SDK throws (or fails to load)", async () => {
      const up = createWorkosUpstream(cfg(), { loadSdk: async () => fakeSdk({ logoutError: new Error("x") }).sdk });
      expect(await up.signOutUrl(input)).toBeNull();
      const up2 = createWorkosUpstream(cfg(), { loadSdk: async () => Promise.reject(new Error("missing")) });
      expect(await up2.signOutUrl(input)).toBeNull();
    });
  });

  describe("mcpAuthorizationServer", () => {
    const DOMAIN = "example.authkit.app";
    const ISSUER = `https://${DOMAIN}`;
    const jsonResponse = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

    it("is null without an authkitDomain, and never loads the SDK or fetches", async () => {
      const loadSdk = vi.fn(async () => fakeSdk().sdk);
      const fetchSpy = vi.fn<typeof fetch>();
      const up = createWorkosUpstream(cfg(), { loadSdk, fetch: fetchSpy });
      expect(await up.mcpAuthorizationServer({ resourceUri: "http://127.0.0.1:4400/mcp" })).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(loadSdk).not.toHaveBeenCalled();
    });

    it("advertises the AuthKit issuer/jwks with the resource audience; fetches metadata once and caches", async () => {
      const fetchSpy = vi.fn<typeof fetch>(async () =>
        jsonResponse({ issuer: ISSUER, registration_endpoint: `${ISSUER}/oauth2/register` }),
      );
      const up = createWorkosUpstream(cfg({ authkitDomain: DOMAIN }), {
        loadSdk: async () => fakeSdk().sdk,
        fetch: fetchSpy,
      });
      const as = await up.mcpAuthorizationServer({ resourceUri: "http://127.0.0.1:4400/mcp" });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(as).toMatchObject({
        issuer: ISSUER,
        jwksUri: `${ISSUER}/oauth2/jwks`,
        audience: "http://127.0.0.1:4400/mcp",
        subjectNamespace: "workos:client_01TEST",
      });
      const doc = await as!.metadata();
      expect(doc.registration_endpoint).toBe(`${ISSUER}/oauth2/register`);
      await as!.metadata();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url, init] = fetchSpy.mock.calls[0]!;
      expect(String(url)).toBe(`${ISSUER}/.well-known/oauth-authorization-server`);
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    });

    it("rejects an issuer mismatch with discovery_invalid, caches the failure 30 s, then retries", async () => {
      let t = 1_000_000;
      const fetchSpy = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(async () => jsonResponse({ issuer: "https://evil.example.com" }))
        .mockImplementation(async () => jsonResponse({ issuer: ISSUER }));
      const up = createWorkosUpstream(cfg({ authkitDomain: DOMAIN }), {
        loadSdk: async () => fakeSdk().sdk,
        fetch: fetchSpy,
        now: () => t,
      });
      const as = (await up.mcpAuthorizationServer({ resourceUri: "http://127.0.0.1:4400/mcp" }))!;
      await expect(as.metadata()).rejects.toMatchObject({ reason: "discovery_invalid" });
      await expect(as.metadata()).rejects.toMatchObject({ reason: "discovery_invalid" });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      t += 31_000;
      await expect(as.metadata()).resolves.toMatchObject({ issuer: ISSUER });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("refetches a success after 1 h", async () => {
      let t = 0;
      const fetchSpy = vi.fn<typeof fetch>(async () => jsonResponse({ issuer: ISSUER }));
      const up = createWorkosUpstream(cfg({ authkitDomain: DOMAIN }), { fetch: fetchSpy, now: () => t });
      const as = (await up.mcpAuthorizationServer({ resourceUri: "r" }))!;
      await as.metadata();
      t += 59 * 60_000;
      await as.metadata();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      t += 2 * 60_000;
      await as.metadata();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it.each([
      ["non-200", () => jsonResponse({ issuer: ISSUER }, 404), "discovery_invalid"],
      ["non-JSON", () => new Response("<html>", { status: 200 }), "discovery_invalid"],
      ["a JSON array", () => jsonResponse([ISSUER]), "discovery_invalid"],
      ["an oversized body", () => new Response("x".repeat(300 * 1024), { status: 200 }), "discovery_invalid"],
      ["a network error", () => Promise.reject(new TypeError("fetch failed")), "unreachable"],
    ] as const)("maps %s to %s", async (_name, impl, reason) => {
      const up = createWorkosUpstream(cfg({ authkitDomain: DOMAIN }), {
        fetch: vi.fn<typeof fetch>(async () => impl()),
      });
      const as = (await up.mcpAuthorizationServer({ resourceUri: "r" }))!;
      await expect(as.metadata()).rejects.toMatchObject({ reason });
    });

    it("dedupes concurrent metadata fetches", async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const fetchSpy = vi.fn<typeof fetch>(async () => {
        await gate;
        return jsonResponse({ issuer: ISSUER });
      });
      const up = createWorkosUpstream(cfg({ authkitDomain: DOMAIN }), { fetch: fetchSpy });
      const as = (await up.mcpAuthorizationServer({ resourceUri: "r" }))!;
      const a = as.metadata();
      const b = as.metadata();
      release();
      const [da, db] = await Promise.all([a, b]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(da).toBe(db);
    });

    it("close() clears the metadata cache", async () => {
      const fetchSpy = vi.fn<typeof fetch>(async () => jsonResponse({ issuer: ISSUER }));
      const up = createWorkosUpstream(cfg({ authkitDomain: DOMAIN }), { fetch: fetchSpy });
      const as = (await up.mcpAuthorizationServer({ resourceUri: "r" }))!;
      await as.metadata();
      await up.close();
      await as.metadata();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe("start", () => {
    it("never throws: logs a load failure and a metadata failure", async () => {
      const lines: string[] = [];
      const up = createWorkosUpstream(cfg({ authkitDomain: "example.authkit.app" }), {
        loadSdk: async () => Promise.reject(new Error("missing sk_test_SECRET")),
        fetch: vi.fn<typeof fetch>(async () => Promise.reject(new TypeError("down"))),
      });
      await expect(up.start((l) => lines.push(l))).resolves.toBeUndefined();
      expect(lines).toHaveLength(2);
      expect(lines.join("\n")).not.toContain("sk_test_SECRET");
      expect(lines[1]).toContain("unreachable");
    });

    it("logs the sign-in line and prefetches metadata when authkitDomain is set", async () => {
      const lines: string[] = [];
      const fetchSpy = vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ issuer: "https://example.authkit.app" }), { status: 200 }),
      );
      const up = createWorkosUpstream(cfg({ authkitDomain: "example.authkit.app", name: "Acme" }), {
        loadSdk: async () => fakeSdk().sdk,
        fetch: fetchSpy,
      });
      await up.start((l) => lines.push(l));
      expect(lines).toEqual(["workos: signing in with Acme (client client_01TEST)."]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  it("does not load the SDK eagerly, and memoizes it", async () => {
    const { sdk } = fakeSdk();
    const loadSdk = vi.fn(async () => sdk);
    const up = createWorkosUpstream(cfg(), { loadSdk });
    expect(loadSdk).toHaveBeenCalledTimes(0);
    await up.start(() => {});
    expect(loadSdk).toHaveBeenCalledTimes(1);
    await up.authorizationUrl(AUTHZ);
    await up.completeSignIn(COMPLETE);
    expect(loadSdk).toHaveBeenCalledTimes(1);
  });

  it("the default loader constructs the real SDK lazily (offline: the URL is built locally)", async () => {
    const up = createWorkosUpstream(cfg({ apiKey: "sk_test_OFFLINE" }));
    const url = await up.authorizationUrl(AUTHZ);
    expect(url.startsWith("https://")).toBe(true);
    expect(url).toContain("client_01TEST");
    expect(url).toContain("code_challenge_method=S256");
    expect(url).not.toContain("sk_test_OFFLINE");
    expect(url).not.toContain(AUTHZ.nonce);
  });

  it("source has no static @workos-inc/node import and exactly one dynamic import", () => {
    const src = readFileSync(SOURCE_PATH, "utf8");
    expect(src).not.toMatch(/from\s+["']@workos-inc\/node["']/);
    expect(src.match(/import\(\s*["']@workos-inc\/node["']\s*\)/g) ?? []).toHaveLength(1);
  });
});
