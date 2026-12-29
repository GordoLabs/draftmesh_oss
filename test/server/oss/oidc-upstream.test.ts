// Phase 6 (p6-oidc): the OpenID Connect upstream against the in-process fake issuer.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOidcUpstream, discoveryUrlFor } from "@draftmesh/server/auth/providers/oidc";
import type { OidcUpstreamDeps } from "@draftmesh/server/auth/providers/oidc";
import { UpstreamAuthError } from "@draftmesh/server/auth/providers/external-types";
import type {
  OidcProviderConfig,
  UpstreamIdentityProvider,
} from "@draftmesh/server/auth/providers/external-types";
import {
  codeChallengeS256,
  generateCodeVerifier,
  generateNonce,
  generateState,
} from "@draftmesh/server/auth/pkce";
import { startFakeOidcIssuer } from "../../helpers/fake-oidc-issuer.js";
import type { FakeOidcIssuer, FakeOidcIssuerOptions } from "../../helpers/fake-oidc-issuer.js";

const REDIRECT_URI = "http://127.0.0.1:4999/auth/callback";

// Redaction bookkeeping (case 14): every error message and log line, and every secret the flows used.
const messages: string[] = [];
const secrets: string[] = [];

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

async function issuerWith(opts: FakeOidcIssuerOptions = {}): Promise<FakeOidcIssuer> {
  const iss = await startFakeOidcIssuer(opts);
  cleanups.push(() => iss.close());
  return iss;
}

function cfgFor(iss: { issuer: string; clientId: string; clientSecret: string | null }, over: Partial<OidcProviderConfig> = {}): OidcProviderConfig {
  return {
    issuer: iss.issuer,
    clientId: iss.clientId,
    clientSecret: iss.clientSecret,
    scopes: ["openid", "email", "profile"],
    name: "Example SSO",
    requireVerifiedEmail: true,
    endSessionOnLogout: false,
    mcpOAuth: true,
    mcpAudience: null,
    ...over,
  };
}

function upstreamFor(cfg: OidcProviderConfig, deps?: OidcUpstreamDeps): UpstreamIdentityProvider {
  const up = createOidcUpstream(cfg, deps);
  cleanups.push(() => up.close());
  return up;
}

function logger(): { lines: string[]; log: (l: string) => void } {
  const lines: string[] = [];
  return {
    lines,
    log: (l: string) => {
      lines.push(l);
      messages.push(l);
    },
  };
}

async function expectFailure(p: Promise<unknown>, reason: string): Promise<UpstreamAuthError> {
  let caught: unknown;
  try {
    await p;
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(UpstreamAuthError);
  const e = caught as UpstreamAuthError;
  messages.push(e.message);
  expect(e.reason).toBe(reason);
  expect(e.code).toBe("upstream_auth_failed");
  return e;
}

interface FlowOptions {
  verifier?: string;
  loginHint?: string;
  beforeComplete?: () => void;
}

/** Authorization URL → simulated browser leg → completeSignIn. */
async function signIn(up: UpstreamIdentityProvider, o: FlowOptions = {}) {
  const state = generateState();
  const nonce = generateNonce();
  const verifier = generateCodeVerifier();
  secrets.push(state, nonce, verifier);
  const url = await up.authorizationUrl({
    redirectUri: REDIRECT_URI,
    state,
    nonce,
    codeChallenge: codeChallengeS256(verifier),
    loginHint: o.loginHint,
  });
  const res = await fetch(url, { redirect: "manual" });
  expect(res.status).toBe(302);
  const loc = new URL(res.headers.get("location")!);
  expect(loc.searchParams.get("state")).toBe(state);
  const code = loc.searchParams.get("code")!;
  expect(code).toBeTruthy();
  secrets.push(code);
  o.beforeComplete?.();
  return up.completeSignIn({ code, codeVerifier: o.verifier ?? verifier, nonce, redirectUri: REDIRECT_URI });
}

/** A fetch that answers `match`ing URLs with `respond`, and passes everything else through. */
function interceptingFetch(match: (url: string) => boolean, respond: (url: string, init?: RequestInit) => Response): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (match(url)) return respond(url, init);
    return globalThis.fetch(input, init);
  }) as typeof fetch;
}

describe("discoveryUrlFor", () => {
  it("appends the well-known path without doubling a trailing slash", () => {
    expect(discoveryUrlFor("https://id.example.com")).toBe("https://id.example.com/.well-known/openid-configuration");
    expect(discoveryUrlFor("https://id.example.com/realms/x/")).toBe(
      "https://id.example.com/realms/x/.well-known/openid-configuration",
    );
  });
});

describe("oidc upstream", () => {
  it("1. happy path: every authorization parameter, a verified identity, basic auth and PKCE", async () => {
    const iss = await issuerWith();
    const up = upstreamFor(cfgFor(iss));
    expect(up.kind).toBe("oidc");
    expect(up.label).toBe("Example SSO");
    expect(up.subjectNamespace).toBe(`oidc:${iss.issuer}`);
    const { lines, log } = logger();
    await up.start(log);
    expect(lines).toEqual([`oidc: signing in with Example SSO (issuer ${iss.issuer}).`]);

    const url = new URL(
      await up.authorizationUrl({
        redirectUri: REDIRECT_URI,
        state: "s".repeat(43),
        nonce: "n".repeat(43),
        codeChallenge: "c".repeat(43),
      }),
    );
    expect(url.origin + url.pathname).toBe(`${iss.issuer}/authorize`);
    const q = url.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe(iss.clientId);
    expect(q.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(q.get("scope")).toBe("openid email profile");
    expect(q.get("state")).toBe("s".repeat(43));
    expect(q.get("nonce")).toBe("n".repeat(43));
    expect(q.get("code_challenge")).toBe("c".repeat(43));
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.has("login_hint")).toBe(false);

    const id = await signIn(up);
    expect(id).toEqual({ subject: "user-1", email: "ada@example.com", emailVerified: true, displayName: "Ada Lovelace" });
    expect(id).not.toHaveProperty("sessionRef");
    expect(iss.lastTokenRequest).toEqual({ clientAuth: "basic", redirectUri: REDIRECT_URI, pkceOk: true });
  });

  it("sets login_hint only when given", async () => {
    const iss = await issuerWith();
    const up = upstreamFor(cfgFor(iss));
    const url = new URL(
      await up.authorizationUrl({
        redirectUri: REDIRECT_URI,
        state: "s".repeat(43),
        nonce: "n".repeat(43),
        codeChallenge: "c".repeat(43),
        loginHint: "ada@example.com",
      }),
    );
    expect(url.searchParams.get("login_hint")).toBe("ada@example.com");
  });

  it("2. client_secret_post when only post is advertised", async () => {
    const iss = await issuerWith({ authMethods: ["client_secret_post"] });
    const up = upstreamFor(cfgFor(iss));
    await signIn(up);
    expect(iss.lastTokenRequest?.clientAuth).toBe("post");
  });

  it("2b. basic is the default when the IdP does not list auth methods", async () => {
    const iss = await issuerWith();
    iss.overrideDiscovery({ token_endpoint_auth_methods_supported: undefined });
    const up = upstreamFor(cfgFor(iss));
    await signIn(up);
    expect(iss.lastTokenRequest?.clientAuth).toBe("basic");
  });

  it("3. public client: client_id in the body, no client authentication", async () => {
    const iss = await issuerWith({ clientSecret: null });
    const up = upstreamFor(cfgFor(iss));
    const id = await signIn(up);
    expect(id.subject).toBe("user-1");
    expect(iss.lastTokenRequest).toEqual({ clientAuth: "none", redirectUri: REDIRECT_URI, pkceOk: true });
  });

  it("4. no supported client auth method → config_invalid", async () => {
    const iss = await issuerWith({ authMethods: [] });
    const up = upstreamFor(cfgFor(iss));
    const e = await expectFailure(signIn(up), "config_invalid");
    expect(e.message).toBe("the IdP offers neither client_secret_basic nor client_secret_post");
  });

  it("5. existing authorization-endpoint query params are kept", async () => {
    const iss = await issuerWith();
    iss.overrideDiscovery({ authorization_endpoint: `${iss.issuer}/authorize?p=b2c_policy` });
    const up = upstreamFor(cfgFor(iss));
    const url = new URL(
      await up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s".repeat(43), nonce: "n".repeat(43), codeChallenge: "c".repeat(43) }),
    );
    expect(url.searchParams.get("p")).toBe("b2c_policy");
    expect(url.searchParams.get("client_id")).toBe(iss.clientId);
    // The fake ignores `p`, so the whole flow still works.
    await signIn(up);
  });

  it("6. discovery issuer mismatch → discovery_invalid naming both values", async () => {
    const iss = await issuerWith();
    iss.overrideDiscovery({ issuer: "https://evil.example" });
    const up = upstreamFor(cfgFor(iss));
    const e = await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "discovery_invalid");
    expect(e.message).toContain("https://evil.example");
    expect(e.message).toContain(iss.issuer);
  });

  it("7. an http token endpoint on a non-loopback host → discovery_invalid", async () => {
    const iss = await issuerWith();
    iss.overrideDiscovery({ token_endpoint: "http://idp.example.com/token" });
    const up = upstreamFor(cfgFor(iss));
    const e = await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "discovery_invalid");
    expect(e.message).toContain("token_endpoint");
  });

  it("7b. missing, relative or credential-bearing required endpoints → discovery_invalid", async () => {
    for (const patch of [{ jwks_uri: undefined }, { authorization_endpoint: "/authorize" }, { token_endpoint: "https://user:pw@id.example.com/token" }]) {
      const iss = await issuerWith();
      iss.overrideDiscovery(patch);
      const up = upstreamFor(cfgFor(iss));
      await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "discovery_invalid");
    }
  });

  it("7c. response_types without code, or no asymmetric signing alg → discovery_invalid", async () => {
    for (const patch of [{ response_types_supported: ["id_token"] }, { id_token_signing_alg_values_supported: ["HS256", "none"] }]) {
      const iss = await issuerWith();
      iss.overrideDiscovery(patch);
      const up = upstreamFor(cfgFor(iss));
      await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "discovery_invalid");
    }
  });

  it("7d. a discovery document over 256 KiB → discovery_invalid", async () => {
    const iss = await issuerWith();
    iss.overrideDiscovery({ padding: "x".repeat(260 * 1024) });
    const up = upstreamFor(cfgFor(iss));
    const e = await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "discovery_invalid");
    expect(e.message).toContain("exceeds");
  });

  it("7e. discovery never follows a redirect", async () => {
    const iss = await issuerWith();
    const redirector = createServer((_req, res) => {
      res.writeHead(302, { location: discoveryUrlFor(iss.issuer) });
      res.end();
    });
    await new Promise<void>((r) => redirector.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => redirector.close(() => r())));
    const origin = `http://127.0.0.1:${(redirector.address() as AddressInfo).port}`;
    const up = upstreamFor(cfgFor({ issuer: origin, clientId: iss.clientId, clientSecret: iss.clientSecret }));
    await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "unreachable");
    expect(iss.requests.filter((r) => r.path.endsWith("/openid-configuration"))).toHaveLength(0);
  });

  it("7f. an https-less, non-loopback issuer is refused before any request", async () => {
    let calls = 0;
    const up = upstreamFor(
      cfgFor({ issuer: "http://id.example.com", clientId: "c", clientSecret: "s" }),
      { fetch: (async () => { calls += 1; return new Response("{}"); }) as typeof fetch },
    );
    await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "config_invalid");
    expect(calls).toBe(0);
  });

  it("8. unreachable: start logs once and resolves; failures are cached for 30 s", async () => {
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", () => r()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));

    let calls = 0;
    let clock = 1_000_000;
    const deps: OidcUpstreamDeps = {
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        return globalThis.fetch(input, init);
      }) as typeof fetch,
      now: () => clock,
    };
    const issuer = `http://127.0.0.1:${port}`;
    const up = upstreamFor(cfgFor({ issuer, clientId: "c", clientSecret: "test-secret" }), deps);
    const { lines, log } = logger();
    await expect(up.start(log)).resolves.toBeUndefined();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^oidc: discovery at http:\/\/127\.0\.0\.1:\d+\/\.well-known\/openid-configuration failed \(.+\); sign-in retries on first use\.$/);
    expect(calls).toBe(1);

    const e = await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "unreachable");
    expect(e.message).toMatch(/^discovery at .+: (ECONNREFUSED|network error)$/);
    expect(calls).toBe(1);
    await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "unreachable");
    expect(calls).toBe(1);
    // signOutUrl and mcpAuthorizationServer never throw.
    expect(await up.mcpAuthorizationServer({ resourceUri: "http://127.0.0.1:4999/mcp" })).toBeNull();

    clock += 31_000;
    await expectFailure(up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" }), "unreachable");
    expect(calls).toBe(2);
  });

  it("8b. success is cached for 24 h; a failed refresh keeps the old document and logs", async () => {
    const iss = await issuerWith();
    let clock = 5_000_000;
    const up = upstreamFor(cfgFor(iss), { now: () => clock });
    const { lines, log } = logger();
    await up.start(log);
    const discoveries = () => iss.requests.filter((r) => r.path.endsWith("/openid-configuration")).length;
    expect(discoveries()).toBe(1);
    clock += 23 * 3600_000;
    await up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" });
    expect(discoveries()).toBe(1);

    iss.overrideDiscovery({ issuer: "https://evil.example" });
    clock += 2 * 3600_000;
    const url = await up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" });
    expect(url.startsWith(`${iss.issuer}/authorize`)).toBe(true);
    expect(discoveries()).toBe(2);
    expect(lines.some((l) => l.startsWith("oidc: refreshing discovery") && l.includes("keeping the previous document"))).toBe(true);
    // The failed refresh is itself cached for 30 s.
    await up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" });
    expect(discoveries()).toBe(2);
  });

  it("8c. concurrent first uses share one discovery request; close() drops the cache", async () => {
    const iss = await issuerWith();
    const up = upstreamFor(cfgFor(iss));
    const req = { redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" };
    await Promise.all([up.authorizationUrl(req), up.authorizationUrl(req), up.authorizationUrl(req)]);
    const discoveries = () => iss.requests.filter((r) => r.path.endsWith("/openid-configuration")).length;
    expect(discoveries()).toBe(1);
    await up.close();
    await up.authorizationUrl(req);
    expect(discoveries()).toBe(2);
  });

  it("8d. an invalid optional endpoint is ignored and logged once", async () => {
    const iss = await issuerWith();
    iss.overrideDiscovery({ end_session_endpoint: "http://idp.example.com/logout", userinfo_endpoint: "not a url" });
    let clock = 1;
    const up = upstreamFor(cfgFor(iss, { endSessionOnLogout: true }), { now: () => clock });
    const { lines, log } = logger();
    await up.start(log);
    expect(await up.signOutUrl({ sessionRef: null, postLogoutRedirectUri: "http://127.0.0.1:4999/" })).toBeNull();
    clock += 25 * 3600_000; // force a refresh: the same invalid fields are not logged again
    await up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" });
    expect(lines.filter((l) => l.includes("end_session_endpoint"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("userinfo_endpoint"))).toHaveLength(1);
    // Ignored userinfo: an id_token without email signs in with email null instead of calling userinfo.
    // (A real-clock instance: the fake clock above is 25 h past the fake issuer's iat.)
    iss.tamperNextIdToken({ omitEmail: true });
    const id = await signIn(upstreamFor(cfgFor(iss)));
    expect(id.email).toBeNull();
    expect(iss.requests.some((r) => r.path.endsWith("/userinfo"))).toBe(false);
  });

  it("9. a wrong verifier → token_exchange_failed with only the status and error code", async () => {
    const iss = await issuerWith();
    const up = upstreamFor(cfgFor(iss));
    const wrong = generateCodeVerifier();
    secrets.push(wrong);
    const e = await expectFailure(signIn(up, { verifier: wrong }), "token_exchange_failed");
    expect(e.message).toBe("token endpoint answered 400 invalid_grant");
    expect(iss.lastTokenRequest?.pkceOk).toBe(false);
  });

  it("9b. a non-200 token answer never echoes the body beyond a well-formed error code", async () => {
    const iss = await issuerWith();
    const up = upstreamFor(cfgFor(iss), {
      fetch: interceptingFetch(
        (u) => u.endsWith("/token"),
        () =>
          new Response(JSON.stringify({ error: "Bad <b>thing</b>", error_description: "leaky detail" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          }),
      ),
    });
    const e = await expectFailure(signIn(up), "token_exchange_failed");
    expect(e.message).toBe("token endpoint answered 401");
  });

  it("9c. a 200 without an id_token, or an oversized token answer → token_exchange_failed", async () => {
    for (const body of [JSON.stringify({ access_token: "opaque" }), JSON.stringify({ pad: "x".repeat(70 * 1024) })]) {
      const iss = await issuerWith();
      const up = upstreamFor(cfgFor(iss), {
        fetch: interceptingFetch(
          (u) => u.endsWith("/token"),
          () => new Response(body, { status: 200, headers: { "content-type": "application/json" } }),
        ),
      });
      await expectFailure(signIn(up), "token_exchange_failed");
    }
  });

  it("9d. the token request refuses redirects and sends the verifier", async () => {
    const iss = await issuerWith();
    const seen: RequestInit[] = [];
    const up = upstreamFor(cfgFor(iss), {
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        if (init) seen.push(init);
        return globalThis.fetch(input, init);
      }) as typeof fetch,
    });
    await signIn(up);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const init of seen) expect(init.redirect).toBe("error");
  });

  describe("10. id_token tampering → id_token_invalid", () => {
    const cases: Array<[string, (iss: FakeOidcIssuer) => Parameters<FakeOidcIssuer["tamperNextIdToken"]>[0]]> = [
      ["wrong iss", () => ({ iss: "https://evil.example" })],
      ["wrong aud", () => ({ aud: "other-client" })],
      ["multi-aud without azp", (iss) => ({ aud: [iss.clientId, "other"] })],
      ["azp mismatch", () => ({ azp: "other-client" })],
      ["wrong nonce", () => ({ nonce: "x".repeat(43) })],
      ["expired", () => ({ expSecondsFromNow: -120 })],
      ["HS256", () => ({ alg: "HS256" })],
      ["alg none", () => ({ alg: "none" })],
      ["foreign key", () => ({ foreignKey: true })],
      ["no sub", () => ({ omitSub: true })],
    ];
    for (const [name, tamper] of cases) {
      it(name, async () => {
        const iss = await issuerWith();
        iss.tamperNextIdToken(tamper(iss));
        const up = upstreamFor(cfgFor(iss));
        const e = await expectFailure(signIn(up), "id_token_invalid");
        expect(e.message).not.toContain("eyJ");
      });
    }

    it("HS256 is refused even when discovery advertises it", async () => {
      const iss = await issuerWith();
      iss.overrideDiscovery({ id_token_signing_alg_values_supported: ["RS256", "HS256", "none"] });
      iss.tamperNextIdToken({ alg: "HS256" });
      const up = upstreamFor(cfgFor(iss));
      await expectFailure(signIn(up), "id_token_invalid");
    });

    it("multi-aud with a matching azp is accepted", async () => {
      const iss = await issuerWith();
      iss.tamperNextIdToken({ aud: [iss.clientId, "other"], azp: iss.clientId });
      const up = upstreamFor(cfgFor(iss));
      expect((await signIn(up)).subject).toBe("user-1");
    });

    it("an expired token reports the jose error code", async () => {
      const iss = await issuerWith();
      iss.tamperNextIdToken({ expSecondsFromNow: -120 });
      const up = upstreamFor(cfgFor(iss));
      const e = await expectFailure(signIn(up), "id_token_invalid");
      expect(e.message).toContain("ERR_JWT_EXPIRED");
    });
  });

  describe("11. email claims", () => {
    it('email_verified "true" → true', async () => {
      const iss = await issuerWith({ user: { sub: "u", email: "a@example.com", emailVerified: "true" } });
      const id = await signIn(upstreamFor(cfgFor(iss)));
      expect(id.emailVerified).toBe(true);
      expect(id.displayName).toBeNull();
    });

    it('email_verified absent or "false" → false', async () => {
      for (const emailVerified of [undefined, "false" as const]) {
        const iss = await issuerWith({ user: { sub: "u", email: "a@example.com", emailVerified } });
        const id = await signIn(upstreamFor(cfgFor(iss)));
        expect(id).toMatchObject({ email: "a@example.com", emailVerified: false });
      }
    });

    it("an ID token that does not say (Okta's code flow) → email_verified comes from userinfo", async () => {
      for (const emailVerified of [true, false]) {
        const iss = await issuerWith({ user: { sub: "u", email: "a@example.com", emailVerified } });
        iss.tamperNextIdToken({ omitEmailVerified: true });
        expect(await signIn(upstreamFor(cfgFor(iss)))).toMatchObject({ email: "a@example.com", emailVerified });
      }
    });

    it("userinfo about another address or person, or one that fails, verifies nothing and still signs in", async () => {
      const answers: Array<() => Response> = [
        () => Response.json({ sub: "user-1", email: "eve@example.com", email_verified: true }),
        () => Response.json({ sub: "user-2", email: "ada@example.com", email_verified: true }),
        () => new Response(null, { status: 500 }),
      ];
      for (const respond of answers) {
        const iss = await issuerWith();
        iss.tamperNextIdToken({ omitEmailVerified: true });
        const up = upstreamFor(cfgFor(iss), { fetch: interceptingFetch((u) => u.endsWith("/userinfo"), respond) });
        await up.start(logger().log);
        expect(await signIn(up)).toMatchObject({ subject: "user-1", email: "ada@example.com", emailVerified: false });
      }
    });

    it("omitEmail with userinfo on → the email comes from userinfo", async () => {
      const iss = await issuerWith();
      iss.tamperNextIdToken({ omitEmail: true });
      const id = await signIn(upstreamFor(cfgFor(iss)));
      expect(id).toEqual({ subject: "user-1", email: "ada@example.com", emailVerified: true, displayName: "Ada Lovelace" });
      expect(iss.requests.some((r) => r.method === "GET" && r.path.endsWith("/userinfo"))).toBe(true);
    });

    it("userinfo sub mismatch → userinfo_failed", async () => {
      const iss = await issuerWith({ user: { sub: "user-1", email: null, name: "Ada" } });
      const up = upstreamFor(cfgFor(iss));
      await expectFailure(
        signIn(up, { beforeComplete: () => iss.setUser({ sub: "user-2", email: "eve@example.com", emailVerified: true }) }),
        "userinfo_failed",
      );
    });

    it("userinfo off and no email → email null", async () => {
      const iss = await issuerWith({ userinfo: false, user: { sub: "user-1", email: null, name: "Ada" } });
      const id = await signIn(upstreamFor(cfgFor(iss)));
      expect(id).toEqual({ subject: "user-1", email: null, emailVerified: false, displayName: "Ada" });
    });

    it("signed (JWT) userinfo → userinfo_failed", async () => {
      const iss = await issuerWith({ user: { sub: "user-1", email: null } });
      const up = upstreamFor(cfgFor(iss), {
        fetch: interceptingFetch(
          (u) => u.endsWith("/userinfo"),
          () => new Response("eyJhbGciOiJSUzI1NiJ9.e30.sig", { status: 200, headers: { "content-type": "application/jwt" } }),
        ),
      });
      const e = await expectFailure(signIn(up), "userinfo_failed");
      expect(e.message).toBe("signed userinfo is not supported");
    });

    it("display name falls back to given + family name, then preferred_username", async () => {
      const bodies = [
        [{ given_name: "Ada", family_name: "Lovelace" }, "Ada Lovelace"],
        [{ preferred_username: "ada" }, "ada"],
      ] as const;
      for (const [extra, expected] of bodies) {
        const iss = await issuerWith({ user: { sub: "user-1", email: null } });
        const up = upstreamFor(cfgFor(iss), {
          fetch: interceptingFetch(
            (u) => u.endsWith("/userinfo"),
            () =>
              new Response(JSON.stringify({ sub: "user-1", email: "ada@example.com", email_verified: true, ...extra }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
          ),
        });
        const id = await signIn(up);
        expect(id.displayName).toBe(expected);
        expect(id.email).toBe("ada@example.com");
      }
    });
  });

  describe("switching accounts", () => {
    const request = { redirectUri: REDIRECT_URI, state: "s", nonce: "n", codeChallenge: "c" };
    const promptFor = async (up: UpstreamIdentityProvider, switchAccount: boolean) =>
      new URL(await up.authorizationUrl({ ...request, ...(switchAccount ? { switchAccount } : {}) })).searchParams.get("prompt");

    it("sends no prompt on an ordinary sign-in, and login by default when switching", async () => {
      const up = upstreamFor(cfgFor(await issuerWith()));
      expect(await promptFor(up, false)).toBeNull();
      expect(await promptFor(up, true)).toBe("login");
    });

    it.each([
      [["none", "login", "select_account"], "select_account"],
      [["none", "login", "consent"], "login"],
    ])("follows the values discovery lists: %j", async (listed, expected) => {
      const iss = await issuerWith();
      iss.overrideDiscovery({ prompt_values_supported: listed });
      expect(await promptFor(upstreamFor(cfgFor(iss)), true)).toBe(expected);
    });

    it.each(["https://accounts.google.com", "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0"])(
      "asks %s for its account chooser",
      async (issuer) => {
        const discovery = {
          issuer,
          authorization_endpoint: "https://idp.example.com/authorize",
          token_endpoint: "https://idp.example.com/token",
          jwks_uri: "https://idp.example.com/keys",
        };
        const up = upstreamFor(
          { ...cfgFor(await issuerWith()), issuer },
          { fetch: interceptingFetch(() => true, () => Response.json(discovery)) },
        );
        expect(await promptFor(up, true)).toBe("select_account");
      },
    );
  });

  describe("12. signOutUrl", () => {
    it("endSessionOnLogout false → null", async () => {
      const iss = await issuerWith();
      const up = upstreamFor(cfgFor(iss, { endSessionOnLogout: false }));
      expect(await up.signOutUrl({ sessionRef: null, postLogoutRedirectUri: "http://127.0.0.1:4999/" })).toBeNull();
    });

    it("true → end_session_endpoint with client_id and post_logout_redirect_uri, query kept", async () => {
      const iss = await issuerWith();
      iss.overrideDiscovery({ end_session_endpoint: `${iss.issuer}/logout?tenant=t1` });
      const up = upstreamFor(cfgFor(iss, { endSessionOnLogout: true }));
      const out = await up.signOutUrl({ sessionRef: null, postLogoutRedirectUri: "http://127.0.0.1:4999/signed-out" });
      const u = new URL(out!);
      expect(u.origin + u.pathname).toBe(`${iss.issuer}/logout`);
      expect(u.searchParams.get("tenant")).toBe("t1");
      expect(u.searchParams.get("client_id")).toBe(iss.clientId);
      expect(u.searchParams.get("post_logout_redirect_uri")).toBe("http://127.0.0.1:4999/signed-out");
      expect(u.searchParams.has("id_token_hint")).toBe(false);
    });

    it("no end_session_endpoint → null", async () => {
      const iss = await issuerWith({ endSession: false });
      const up = upstreamFor(cfgFor(iss, { endSessionOnLogout: true }));
      expect(await up.signOutUrl({ sessionRef: null, postLogoutRedirectUri: "http://127.0.0.1:4999/" })).toBeNull();
    });
  });

  describe("13. mcpAuthorizationServer", () => {
    const resourceUri = "http://127.0.0.1:4999/mcp";

    it("registration off → null", async () => {
      const iss = await issuerWith({ registration: false });
      expect(await upstreamFor(cfgFor(iss)).mcpAuthorizationServer({ resourceUri })).toBeNull();
    });

    it("registration on → issuer, jwksUri, audience = resource, namespace, metadata", async () => {
      const iss = await issuerWith({ registration: true });
      const as = await upstreamFor(cfgFor(iss)).mcpAuthorizationServer({ resourceUri });
      expect(as).not.toBeNull();
      expect(as!.issuer).toBe(iss.issuer);
      expect(as!.jwksUri).toBe(`${iss.issuer}/jwks`);
      expect(as!.audience).toBe(resourceUri);
      expect(as!.subjectNamespace).toBe(`oidc:${iss.issuer}`);
      const meta = await as!.metadata();
      expect(meta.registration_endpoint).toBe(`${iss.issuer}/register`);
      expect(meta.issuer).toBe(iss.issuer);
      // A clone: mutating it does not change the next answer.
      meta.issuer = "mutated";
      expect((await as!.metadata()).issuer).toBe(iss.issuer);
    });

    it("a registration endpoint only an administrator can use (Okta) → null", async () => {
      const iss = await issuerWith();
      iss.overrideDiscovery({ registration_endpoint: new URL("/oauth2/v1/clients", iss.issuer).href });
      expect(await upstreamFor(cfgFor(iss)).mcpAuthorizationServer({ resourceUri: "https://docs.example.com/mcp" })).toBeNull();
      // Unless the operator set it up for clients they register there themselves.
      const audience = "api://docs";
      expect(await upstreamFor(cfgFor(iss, { mcpAudience: audience })).mcpAuthorizationServer({ resourceUri: "https://docs.example.com/mcp" })).toMatchObject({ audience });
    });

    it("mcpAudience overrides the audience", async () => {
      const iss = await issuerWith({ registration: true });
      const as = await upstreamFor(cfgFor(iss, { mcpAudience: "draftmesh-mcp" })).mcpAuthorizationServer({ resourceUri });
      expect(as!.audience).toBe("draftmesh-mcp");
    });

    it("mcpOAuth false → null", async () => {
      const iss = await issuerWith({ registration: true });
      expect(await upstreamFor(cfgFor(iss, { mcpOAuth: false })).mcpAuthorizationServer({ resourceUri })).toBeNull();
    });

    it("an empty registration_endpoint → null", async () => {
      const iss = await issuerWith({ registration: true });
      iss.overrideDiscovery({ registration_endpoint: "" });
      expect(await upstreamFor(cfgFor(iss)).mcpAuthorizationServer({ resourceUri })).toBeNull();
    });
  });

  describe("15. fake issuer self-check", () => {
    it("a code is single-use", async () => {
      const iss = await issuerWith();
      const verifier = generateCodeVerifier();
      const authorize = new URL(`${iss.issuer}/authorize`);
      for (const [k, v] of Object.entries({
        response_type: "code",
        client_id: iss.clientId,
        redirect_uri: REDIRECT_URI,
        state: "st",
        nonce: "no",
        code_challenge: codeChallengeS256(verifier),
        code_challenge_method: "S256",
      })) authorize.searchParams.set(k, v);
      const res = await fetch(authorize, { redirect: "manual" });
      const code = new URL(res.headers.get("location")!).searchParams.get("code")!;
      const exchange = () =>
        fetch(`${iss.issuer}/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: REDIRECT_URI,
            code_verifier: verifier,
            client_id: iss.clientId,
            client_secret: iss.clientSecret!,
          }).toString(),
        });
      expect((await exchange()).status).toBe(200);
      const second = await exchange();
      expect(second.status).toBe(400);
      expect(await second.json()).toEqual({ error: "invalid_grant" });
    });

    it("no user → /authorize redirects with access_denied", async () => {
      const iss = await issuerWith();
      iss.setUser(null);
      const up = upstreamFor(cfgFor(iss));
      const url = await up.authorizationUrl({ redirectUri: REDIRECT_URI, state: "st", nonce: "no", codeChallenge: codeChallengeS256(generateCodeVerifier()) });
      const res = await fetch(url, { redirect: "manual" });
      const loc = new URL(res.headers.get("location")!);
      expect(loc.searchParams.get("error")).toBe("access_denied");
      expect(loc.searchParams.get("state")).toBe("st");
    });

    it("mintAccessToken verifies against /jwks", async () => {
      const iss = await issuerWith();
      const token = await iss.mintAccessToken({ sub: "user-1", aud: "http://127.0.0.1:4999/mcp" });
      const jwks = createRemoteJWKSet(new URL(`${iss.issuer}/jwks`));
      const { payload, protectedHeader } = await jwtVerify(token, jwks, {
        issuer: iss.issuer,
        audience: "http://127.0.0.1:4999/mcp",
        algorithms: ["RS256"],
      });
      expect(payload.sub).toBe("user-1");
      expect(protectedHeader.kid).toBe("fake-1");
    });

    it("dynamic registration issues dyn-<n> clients", async () => {
      const iss = await issuerWith({ registration: true });
      const res = await fetch(`${iss.issuer}/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:5000/cb"] }),
      });
      expect(res.status).toBe(201);
      expect(await res.json()).toEqual({
        client_id: "dyn-1",
        redirect_uris: ["http://127.0.0.1:5000/cb"],
        token_endpoint_auth_method: "none",
      });
      expect(iss.registeredClients).toEqual([{ client_id: "dyn-1", redirect_uris: ["http://127.0.0.1:5000/cb"] }]);
    });

    it("issuerPath prefixes every route", async () => {
      const iss = await issuerWith({ issuerPath: "/realms/test" });
      expect(iss.issuer).toMatch(/\/realms\/test$/);
      const id = await signIn(upstreamFor(cfgFor(iss)));
      expect(id.subject).toBe("user-1");
    });
  });

  describe("Microsoft Entra ID", () => {
    const ENTRA = "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0";

    /** The fake issuer, answering at an Entra tenant's address. */
    async function entraSignIn(claims: Record<string, unknown>) {
      const iss = await issuerWith({ user: { sub: "u", email: "ada@example.com", claims } });
      const real = globalThis.fetch;
      const routed = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        return real(url.startsWith(ENTRA) ? iss.issuer + url.slice(ENTRA.length) : url, init);
      }) as typeof fetch;
      iss.overrideDiscovery({
        issuer: ENTRA, authorization_endpoint: `${ENTRA}/authorize`, token_endpoint: `${ENTRA}/token`,
        jwks_uri: `${ENTRA}/jwks`, userinfo_endpoint: `${ENTRA}/userinfo`,
      });
      iss.tamperNextIdToken({ iss: ENTRA });
      vi.stubGlobal("fetch", routed);
      try {
        const { lines, log } = logger();
        const upstream = upstreamFor(cfgFor({ ...iss, issuer: ENTRA }));
        await upstream.start(log);
        return { id: await signIn(upstream), lines, requests: iss.requests };
      } finally {
        vi.unstubAllGlobals();
      }
    }

    it("takes xms_edov as its word on the email address", async () => {
      for (const [value, emailVerified] of [[true, true], [1, true], ["1", true], ["true", true], [false, false], [0, false], ["", false]] as const) {
        const { id, lines } = await entraSignIn({ xms_edov: value });
        expect(id).toMatchObject({ email: "ada@example.com", emailVerified });
        expect(lines.join("\n")).not.toContain("xms_edov");
      }
    });

    it("without the claim, verifies nothing and tells the operator what to add", async () => {
      const { id, lines, requests } = await entraSignIn({});
      expect(id).toMatchObject({ email: "ada@example.com", emailVerified: false });
      expect(lines.filter((l) => l.includes("xms_edov"))).toHaveLength(1);
      expect(requests.some((r) => r.path.endsWith("/userinfo"))).toBe(false);
    });

    it("the claim means nothing from any other provider", async () => {
      const iss = await issuerWith({ user: { sub: "u", email: "ada@example.com", claims: { xms_edov: true } } });
      expect(await signIn(upstreamFor(cfgFor(iss)))).toMatchObject({ emailVerified: false });
    });
  });

  it("14. redaction: no secret, code, verifier, state, nonce or id_token in any message or log line", () => {
    expect(messages.length).toBeGreaterThan(20);
    expect(secrets.length).toBeGreaterThan(20);
    for (const m of messages) {
      expect(m).not.toContain("test-secret");
      expect(m).not.toContain("eyJ");
      for (const s of secrets) expect(m).not.toContain(s);
    }
  });
});
