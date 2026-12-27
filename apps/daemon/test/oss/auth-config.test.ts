// p6 config-auth: auth.oidc / auth.workos blocks, DRAFTMESH_OIDC_* / DRAFTMESH_WORKOS_* overrides,
// secret redaction and the sign-in exposure guard.
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OIDC_ENV, WORKOS_ENV, parseAuthProviderConfig } from "../../src/oss/auth-config.js";
import { loadOssConfig } from "../../src/oss/config.js";
import { ConfigError } from "../../src/oss/types.js";

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "dm-auth-config-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function writeConfig(body: string): Promise<void> {
  const file = path.join(cwd, "draftmesh.config.yml");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, "utf8");
}

async function load(opts: { env?: NodeJS.ProcessEnv; yaml?: string }) {
  if (opts.yaml !== undefined) await writeConfig(opts.yaml);
  return loadOssConfig({ cwd, env: opts.env ?? {} });
}

async function refusal(opts: { env?: NodeJS.ProcessEnv; yaml?: string }): Promise<ConfigError> {
  const err = await load(opts).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as ConfigError).code).toBe("config_invalid");
  return err as ConfigError;
}

function direct(auth: Record<string, unknown>, env: NodeJS.ProcessEnv, provider: "none" | "builtin" | "oidc" | "workos"): unknown {
  try {
    return parseAuthProviderConfig(auth, env, provider);
  } catch (e) {
    return e;
  }
}

const OIDC_MIN = {
  DRAFTMESH_AUTH_PROVIDER: "oidc",
  DRAFTMESH_OIDC_ISSUER: "https://id.example.com/realms/x",
  DRAFTMESH_OIDC_CLIENT_ID: "dm",
};
const WORKOS_MIN = {
  DRAFTMESH_AUTH_PROVIDER: "workos",
  DRAFTMESH_WORKOS_CLIENT_ID: "client_123",
  DRAFTMESH_WORKOS_API_KEY: "sk_test_abc",
};

describe("auth.oidc", () => {
  it("loads from env alone with every default", async () => {
    const cfg = await load({ env: OIDC_MIN });
    expect(cfg.auth).toEqual({
      allowRegistration: false,
      provider: "oidc",
      oidc: {
        issuer: "https://id.example.com/realms/x",
        clientId: "dm",
        clientSecret: null,
        scopes: ["openid", "email", "profile"],
        name: "single sign-on",
        requireVerifiedEmail: true,
        endSessionOnLogout: false,
        mcpOAuth: true,
        mcpAudience: null,
      },
    });
    expect(cfg.auth.workos).toBeUndefined();
  });

  it("parses every YAML key; env overrides win; an empty env value means unset", async () => {
    const yaml = [
      "auth:",
      "  provider: oidc",
      "  oidc:",
      "    issuer: https://file.example.com/realms/docs",
      "    clientId: draftmesh",
      "    clientSecret: file-secret",
      "    scopes: [openid, email, groups]",
      "    name: Example SSO",
      "    requireVerifiedEmail: false",
      "    endSessionOnLogout: true",
      "    mcpOAuth: false",
      "    mcpAudience: https://docs.example.com/mcp",
      "",
    ].join("\n");
    const fileOnly = await load({ yaml });
    expect(fileOnly.auth.oidc).toEqual({
      issuer: "https://file.example.com/realms/docs",
      clientId: "draftmesh",
      clientSecret: "file-secret",
      scopes: ["openid", "email", "groups"],
      name: "Example SSO",
      requireVerifiedEmail: false,
      endSessionOnLogout: true,
      mcpOAuth: false,
      mcpAudience: "https://docs.example.com/mcp",
    });

    const cfg = await load({
      env: {
        [OIDC_ENV.issuer]: "https://env.example.com/",
        [OIDC_ENV.clientSecret]: "env-secret",
        [OIDC_ENV.scopes]: "openid email",
        [OIDC_ENV.requireVerifiedEmail]: "yes",
        [OIDC_ENV.endSessionOnLogout]: "0",
        [OIDC_ENV.mcpOAuth]: "TRUE",
        [OIDC_ENV.name]: "",
      },
    });
    expect(cfg.auth.oidc).toEqual({
      issuer: "https://env.example.com/",
      clientId: "draftmesh",
      clientSecret: "env-secret",
      scopes: ["openid", "email"],
      name: "Example SSO",
      requireVerifiedEmail: true,
      endSessionOnLogout: false,
      mcpOAuth: true,
      mcpAudience: "https://docs.example.com/mcp",
    });
  });

  it("issuer forms: kept exactly; http only on loopback; no credentials, query, fragment or other scheme", async () => {
    for (const ok of ["https://id.example.com/realms/x/", "http://127.0.0.1:8080/realms/x", "http://localhost:8080", "http://[::1]:9000/"]) {
      const cfg = await load({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_ISSUER: `  ${ok} ` } });
      expect(cfg.auth.oidc!.issuer).toBe(ok);
    }
    for (const bad of [
      "http://id.example.com",
      "https://u:p@id.example.com",
      "https://id.example.com/?q",
      "https://id.example.com/#f",
      "ftp://id.example.com",
      "not a url",
    ]) {
      const err = await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_ISSUER: bad } });
      expect(err.message).toBe(
        `auth.oidc.issuer must be an https URL (http is allowed only for a loopback host such as 127.0.0.1); got ${JSON.stringify(bad)}.`,
      );
    }
  });

  it("wants one tenant, by its ID, for Microsoft Entra ID: other addresses never match its tokens", async () => {
    const tenant = "11111111-2222-3333-4444-555555555555";
    for (const host of ["login.microsoftonline.com", "login.microsoftonline.us"]) {
      const ok = `https://${host}/${tenant}/v2.0`;
      expect((await load({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_ISSUER: ok } })).auth.oidc!.issuer).toBe(ok);
    }
    for (const path of ["common/v2.0", "organizations/v2.0", "example.onmicrosoft.com/v2.0", tenant, `${tenant}/v2.0/`, ""]) {
      const { message } = await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_ISSUER: `https://login.microsoftonline.com/${path}` } });
      expect(message).toContain("https://login.microsoftonline.com/<tenant ID>/v2.0");
    }
  });

  it("refuses a missing issuer or clientId, naming the key", async () => {
    expect((await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_ISSUER: "" } })).message).toContain("auth.oidc.issuer");
    const err = await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_CLIENT_ID: "" } });
    expect(err.message).toContain("auth.oidc.clientId");
    expect(err.message).toContain("DRAFTMESH_OIDC_CLIENT_ID");
  });

  it("refuses a bad clientId", async () => {
    for (const id of ["a b", "x".repeat(256), "a\u0001b"]) {
      expect((await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_CLIENT_ID: id } })).message).toContain("auth.oidc.clientId");
    }
    expect((await load({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_CLIENT_ID: "x".repeat(255) } })).auth.oidc!.clientId).toHaveLength(255);
  });

  it("scopes: openid required, scope-token characters only, duplicates removed, commas split", async () => {
    expect((await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_SCOPES: "email profile" } })).message).toContain("openid");
    expect((await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_SCOPES: 'openid a"b' } })).message).toContain("auth.oidc.scopes");
    expect((await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_SCOPES: "openid a\\b" } })).message).toContain("auth.oidc.scopes");
    const cfg = await load({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_SCOPES: "openid, email,openid  email profile" } });
    expect(cfg.auth.oidc!.scopes).toEqual(["openid", "email", "profile"]);
    const yamlCfg = await load({ env: OIDC_MIN, yaml: "auth:\n  oidc:\n    scopes: openid,groups\n" });
    expect(yamlCfg.auth.oidc!.scopes).toEqual(["openid", "groups"]);
    expect((await refusal({ env: OIDC_MIN, yaml: "auth:\n  oidc:\n    scopes: [openid, 3]\n" })).message).toContain("auth.oidc.scopes");
  });

  it("booleans: anything but true/false/1/0/yes/no is refused, naming the key", async () => {
    const err = await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_REQUIRE_VERIFIED_EMAIL: "maybe" } });
    expect(err.message).toBe("auth.oidc.requireVerifiedEmail (or DRAFTMESH_OIDC_REQUIRE_VERIFIED_EMAIL) must be true or false.");
    expect((await refusal({ env: OIDC_MIN, yaml: "auth:\n  oidc:\n    mcpOAuth: 2\n" })).message).toContain("auth.oidc.mcpOAuth");
    const cfg = await load({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_MCP_OAUTH: "No", DRAFTMESH_OIDC_END_SESSION_ON_LOGOUT: "1" } });
    expect(cfg.auth.oidc!.mcpOAuth).toBe(false);
    expect(cfg.auth.oidc!.endSessionOnLogout).toBe(true);
  });

  it("name: 1..60 characters, no control characters", async () => {
    expect((await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_NAME: "x".repeat(61) } })).message).toContain("auth.oidc.name");
    expect((await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_NAME: "a\nb" } })).message).toContain("auth.oidc.name");
    expect((await load({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_NAME: "x".repeat(60) } })).auth.oidc!.name).toHaveLength(60);
  });

  it("mcpAudience equal to clientId is refused", async () => {
    const err = await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_MCP_AUDIENCE: "dm" } });
    expect(err.message).toBe(
      "auth.oidc.mcpAudience must differ from auth.oidc.clientId: otherwise a sign-in ID token would be accepted as an MCP access token.",
    );
    expect((await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_MCP_AUDIENCE: "a b" } })).message).toContain("auth.oidc.mcpAudience");
    expect((await refusal({ env: { ...OIDC_MIN, DRAFTMESH_OIDC_MCP_AUDIENCE: "x".repeat(2049) } })).message).toContain("auth.oidc.mcpAudience");
  });

  it("clientSecret present but empty is refused with the documented message", async () => {
    const err = await refusal({ env: OIDC_MIN, yaml: 'auth:\n  oidc:\n    clientSecret: "  "\n' });
    expect(err.message).toBe("auth.oidc.clientSecret (or DRAFTMESH_OIDC_CLIENT_SECRET) must be a non-empty string.");
  });
});

describe("auth.workos", () => {
  it("refuses an organization id or join role it cannot use", async () => {
    for (const bad of ["client_123", "org_", "org_a b", "https://example.com"]) {
      expect((await refusal({ env: { ...WORKOS_MIN, DRAFTMESH_WORKOS_ORGANIZATION_ID: bad } })).message).toContain("auth.workos.organizationId");
    }
    expect((await refusal({ env: { ...WORKOS_MIN, DRAFTMESH_WORKOS_JOIN_ROLE: "owner" } })).message).toContain("must be editor or commenter");
  });

  it("loads the required keys from env with every default", async () => {
    const cfg = await load({ env: WORKOS_MIN });
    expect(cfg.auth).toEqual({
      allowRegistration: false,
      provider: "workos",
      workos: { clientId: "client_123", apiKey: "sk_test_abc", authkitDomain: null, endSessionOnLogout: true, name: "WorkOS", organizationId: null, joinRole: "commenter" },
    });
    expect(cfg.auth.oidc).toBeUndefined();
  });

  it("parses YAML; env wins", async () => {
    const yaml = [
      "auth:",
      "  provider: workos",
      "  workos:",
      "    clientId: client_file",
      "    apiKey: sk_file",
      "    authkitDomain: Example.AuthKit.app",
      "    endSessionOnLogout: false",
      "    name: Acme",
      "    organizationId: org_example",
      "    joinRole: editor",
      "",
    ].join("\n");
    expect((await load({ yaml })).auth.workos).toEqual({
      clientId: "client_file", apiKey: "sk_file", authkitDomain: "example.authkit.app", endSessionOnLogout: false, name: "Acme",
      organizationId: "org_example", joinRole: "editor",
    });
    const cfg = await load({ env: { [WORKOS_ENV.clientId]: "client_env", [WORKOS_ENV.endSessionOnLogout]: "yes" } });
    expect(cfg.auth.workos!.clientId).toBe("client_env");
    expect(cfg.auth.workos!.endSessionOnLogout).toBe(true);
  });

  it("authkitDomain: a host only", async () => {
    const err = await refusal({ env: { ...WORKOS_MIN, DRAFTMESH_WORKOS_AUTHKIT_DOMAIN: "https://example.authkit.app" } });
    expect(err.message).toBe("auth.workos.authkitDomain is a host name such as example.authkit.app, without https:// or a path.");
    expect((await refusal({ env: { ...WORKOS_MIN, DRAFTMESH_WORKOS_AUTHKIT_DOMAIN: "example.authkit.app/x" } })).message).toContain("without https://");
    expect((await refusal({ env: { ...WORKOS_MIN, DRAFTMESH_WORKOS_AUTHKIT_DOMAIN: "localhost" } })).message).toContain("auth.workos.authkitDomain");
  });

  it("refuses missing clientId or apiKey, naming the key", async () => {
    expect((await refusal({ env: { ...WORKOS_MIN, DRAFTMESH_WORKOS_CLIENT_ID: "" } })).message).toContain("auth.workos.clientId");
    expect((await refusal({ env: { ...WORKOS_MIN, DRAFTMESH_WORKOS_API_KEY: "" } })).message).toContain("auth.workos.apiKey");
  });
});

describe("blocks", () => {
  it("the inactive block is key-checked only", async () => {
    const cfg = await load({ yaml: "auth:\n  provider: builtin\n  oidc:\n    clientId: dm\n" });
    expect(cfg.auth).toEqual({ provider: "builtin", allowRegistration: false });
    const err = await refusal({ yaml: "auth:\n  provider: builtin\n  oidc:\n    clientId: dm\n    bogus: 1\n" });
    expect(err.message).toBe(
      'Unknown config key "auth.oidc.bogus"; remove it (allowed under auth.oidc: issuer, clientId, clientSecret, scopes, name, requireVerifiedEmail, endSessionOnLogout, mcpOAuth, mcpAudience).',
    );
    expect((await refusal({ env: OIDC_MIN, yaml: "auth:\n  workos:\n    issuer: x\n" })).message).toContain('"auth.workos.issuer"');
  });

  it("a block must be a mapping", async () => {
    expect((await refusal({ yaml: "auth:\n  workos: [a]\n" })).message).toContain('Config key "auth.workos" must be a mapping');
    expect((await refusal({ yaml: "auth:\n  oidc: text\n" })).message).toContain('Config key "auth.oidc" must be a mapping');
  });

  it("parseAuthProviderConfig returns only the active block", () => {
    const auth = {
      oidc: { issuer: "https://id.example.com", clientId: "dm" },
      workos: { clientId: "c", apiKey: "k" },
    };
    expect(direct(auth, {}, "none")).toEqual({});
    expect(direct(auth, {}, "builtin")).toEqual({});
    expect(Object.keys(direct(auth, {}, "oidc") as object)).toEqual(["oidc"]);
    expect(Object.keys(direct(auth, {}, "workos") as object)).toEqual(["workos"]);
    expect(direct({}, {}, "workos")).toBeInstanceOf(ConfigError);
  });
});

describe("secret redaction", () => {
  const S = "S3NT1NEL";

  it("no error message contains a clientSecret or apiKey value", async () => {
    const errors: unknown[] = [];
    const oidcFile = { issuer: "https://id.example.com", clientId: "dm", clientSecret: S };
    const workosFile = { clientId: "c", apiKey: S };
    // Every oidc error path with the sentinel configured as the secret (file and env).
    for (const env of [{}, { [OIDC_ENV.clientSecret]: S }]) {
      for (const bad of [
        { issuer: "http://id.example.com" },
        { issuer: undefined },
        { clientId: undefined },
        { clientId: "a b" },
        { scopes: "email" },
        { scopes: 'openid a"b' },
        { scopes: 7 },
        { name: "" },
        { requireVerifiedEmail: "maybe" },
        { endSessionOnLogout: "maybe" },
        { mcpOAuth: "maybe" },
        { mcpAudience: "dm" },
        { mcpAudience: "a b" },
        { bogus: S },
      ]) {
        errors.push(direct({ oidc: { ...oidcFile, ...bad } }, env, "oidc"));
      }
    }
    // The secret itself malformed.
    for (const secret of [[S], { v: S }, 12345]) {
      errors.push(direct({ oidc: { ...oidcFile, clientSecret: secret } }, {}, "oidc"));
    }
    for (const secret of [` ${S} x`, [S], { v: S }, 12345]) {
      errors.push(direct({ workos: { ...workosFile, apiKey: secret } }, {}, "workos"));
    }
    errors.push(direct({ workos: { ...workosFile, apiKey: undefined } }, { [WORKOS_ENV.apiKey]: `${S} ${S}` }, "workos"));
    // Every workos error path.
    for (const env of [{}, { [WORKOS_ENV.apiKey]: S }]) {
      for (const bad of [
        { clientId: undefined },
        { clientId: "a b" },
        { authkitDomain: "https://example.authkit.app" },
        { authkitDomain: "nodot" },
        { endSessionOnLogout: "maybe" },
        { name: "x".repeat(61) },
        { bogus: S },
      ]) {
        errors.push(direct({ workos: { ...workosFile, ...bad } }, env, "workos"));
      }
    }
    // Blocks that are not mappings, and the end-to-end exposure guard.
    errors.push(direct({ oidc: [S] }, {}, "oidc"));
    errors.push(
      await refusal({
        env: { ...OIDC_MIN, DRAFTMESH_BIND: "0.0.0.0", [OIDC_ENV.clientSecret]: S },
      }),
    );
    errors.push(await refusal({ env: { ...WORKOS_MIN, DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_WORKOS_API_KEY: S } }));

    expect(errors.length).toBeGreaterThan(40);
    for (const e of errors) {
      expect(e).toBeInstanceOf(ConfigError);
      const err = e as ConfigError;
      expect(err.message).not.toContain(S);
      expect(String(err.stack)).not.toContain(S);
      expect(JSON.stringify(err)).not.toContain(S);
    }
  });
});

describe("exposure guard", () => {
  it("every sign-in provider needs an https publicOrigin off loopback; none stays loopback-only", async () => {
    const oidc = await refusal({ env: { ...OIDC_MIN, DRAFTMESH_BIND: "0.0.0.0" } });
    expect(oidc.message).toBe(
      "server.bind 0.0.0.0 is not a loopback address, so auth.provider oidc needs an https server.publicOrigin; set one such as https://docs.example.com.",
    );
    const workos = await refusal({ env: { ...WORKOS_MIN, DRAFTMESH_BIND: "0.0.0.0" } });
    expect(workos.message).toContain("auth.provider workos needs an https");
    expect(
      (await refusal({ env: { ...OIDC_MIN, DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_PUBLIC_ORIGIN: "http://docs.example.com" } })).message,
    ).toContain("auth.provider oidc needs an https");

    for (const env of [OIDC_MIN, WORKOS_MIN]) {
      const cfg = await load({ env: { ...env, DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_PUBLIC_ORIGIN: "https://docs.example.com" } });
      expect(cfg.server.publicOrigin).toBe("https://docs.example.com");
    }
    // p7 E1: with no provider named a non-loopback bind defaults to builtin, so name none explicitly.
    const none = await refusal({
      env: { DRAFTMESH_AUTH_PROVIDER: "none", DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_PUBLIC_ORIGIN: "https://docs.example.com" },
    });
    expect(none.message).toContain("auth.provider none has no sign-in");
  });
});
