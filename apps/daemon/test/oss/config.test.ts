import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultStoreFor, defaultWorkspaceName, isLoopbackHost, loadOssConfig } from "../../src/oss/config.js";
import { ConfigError } from "../../src/oss/types.js";

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "dm-config-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

async function writeConfig(body: string, rel = "draftmesh.config.yml"): Promise<string> {
  const file = path.join(cwd, rel);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, body, "utf8");
  return file;
}

async function refusal(opts: { env?: NodeJS.ProcessEnv; yaml?: string }): Promise<ConfigError> {
  if (opts.yaml !== undefined) await writeConfig(opts.yaml);
  const err = await loadOssConfig({ cwd, env: opts.env ?? {} }).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as ConfigError).code).toBe("config_invalid");
  return err as ConfigError;
}

describe("loadOssConfig defaults", () => {
  it("boots with no env and no file", async () => {
    const cfg = await loadOssConfig({ cwd, env: {} });
    expect(cfg).toEqual({
      server: { bind: "127.0.0.1", port: 4400, publicOrigin: null, webDist: null, trustedProxy: false, manageDatastores: true },
      auth: { provider: "none", allowRegistration: false },
      meta: { url: "sqlite:./.draftmesh/meta.db" },
      baseDir: cwd,
      defaultStore: "file:./.draftmesh/workspaces/{id}",
      workspaces: [{ name: path.basename(cwd), store: "file:." }],
      maxDocumentBytes: 5_000_000,
      configPath: null,
    });
  });

  it("DRAFTMESH_STORE sets defaultStore and the implicit workspace's store", async () => {
    const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_STORE: "temp:scratch" } });
    expect(cfg.defaultStore).toBe("temp:scratch");
    expect(cfg.workspaces).toEqual([{ name: path.basename(cwd), store: "temp:scratch" }]);
  });

  it("treats empty-string env values as unset", async () => {
    const cfg = await loadOssConfig({
      cwd,
      env: { DRAFTMESH_BIND: "", DRAFTMESH_PORT: "", DRAFTMESH_STORE: "", DRAFTMESH_CONFIG: "", DRAFTMESH_AUTH_PROVIDER: "" },
    });
    expect(cfg.server.bind).toBe("127.0.0.1");
    expect(cfg.server.port).toBe(4400);
    expect(cfg.defaultStore).toBe("file:./.draftmesh/workspaces/{id}");
    expect(cfg.auth.provider).toBe("none");
  });

  it("accepts an empty file", async () => {
    const file = await writeConfig("");
    const cfg = await loadOssConfig({ cwd, env: {} });
    expect(cfg.configPath).toBe(file);
    expect(cfg.workspaces).toHaveLength(1);
  });
});

describe("loadOssConfig never prints a postgres query secret", () => {
  it("a refused DRAFTMESH_STORE does not echo password= from its query", async () => {
    const err = await refusal({ env: { DRAFTMESH_STORE: "postgres://db.internal/dm?password=hunter2&encryption=locl" } });
    expect(err.message).toContain("encryption");
    expect(err.message).not.toContain("hunter2");
  });
});

describe("loadOssConfig default stores (p3 §11)", () => {
  const implicit = (cfg: { workspaces: Array<{ store: string }> }) => cfg.workspaces[0]!.store;

  it("DRAFTMESH_STORE=temp: keeps both on temp:", async () => {
    const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_STORE: "temp:" } });
    expect(implicit(cfg)).toBe("temp:");
    expect(cfg.defaultStore).toBe("temp:");
  });

  it("an s3 store gets a slot under its prefix, keeping its query", async () => {
    let cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_STORE: "s3://bkt/p" } });
    expect(implicit(cfg)).toBe("s3://bkt/p");
    expect(cfg.defaultStore).toBe("s3://bkt/p/.draftmesh/workspaces/{id}");
    cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_STORE: "s3://bkt?region=eu-west-1" } });
    expect(cfg.defaultStore).toBe("s3://bkt/.draftmesh/workspaces/{id}?region=eu-west-1");
  });

  it("a github store gets a slot under its dir, keeping its #branch", async () => {
    const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_STORE: "github:o/r/docs#main" } });
    expect(implicit(cfg)).toBe("github:o/r/docs#main");
    expect(cfg.defaultStore).toBe("github:o/r/docs/.draftmesh/workspaces/{id}#main");
  });

  it("temp:/<path> gets a slot under its path", async () => {
    const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_STORE: "temp:/e2e" } });
    expect(cfg.defaultStore).toBe("temp:/e2e/.draftmesh/workspaces/{id}");
  });

  it("postgres stores (bare and URL) are multi-workspace: kept as-is", async () => {
    for (const store of ["postgres:", "postgres://u@db.example.test/dm"]) {
      const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_STORE: store } });
      expect(implicit(cfg)).toBe(store);
      expect(cfg.defaultStore).toBe(store);
    }
  });

  it("a templated file defaultStore is kept", async () => {
    await writeConfig('defaultStore: "file:./ws/{id}"\n');
    const cfg = await loadOssConfig({ cwd, env: {} });
    expect(cfg.defaultStore).toBe("file:./ws/{id}");
  });

  it("a config workspace without a store gets the default slot template", async () => {
    await writeConfig(["workspaces:", '  a: { store: "file:./a" }', "  b: {}", ""].join("\n"));
    const cfg = await loadOssConfig({ cwd, env: {} });
    expect(cfg.workspaces).toEqual([
      { name: "a", store: "file:./a" },
      { name: "b", store: "file:./.draftmesh/workspaces/{id}" },
    ]);
  });

  it("two workspaces on the same folder are refused, naming both", async () => {
    const err = await refusal({ yaml: ["workspaces:", '  one: { store: "file:./a" }', '  two: { store: "file:a/" }', ""].join("\n") });
    expect(err.message).toContain('"one"');
    expect(err.message).toContain('"two"');
  });

  it("two workspaces on the same s3 prefix are refused", async () => {
    await refusal({ yaml: ["workspaces:", '  one: { store: "s3://bkt/p" }', '  two: { store: "s3://bkt/p?region=x" }', ""].join("\n") });
  });

  it("a folder nested inside another workspace's folder is refused (either order)", async () => {
    let err = await refusal({ yaml: ["workspaces:", '  outer: { store: "file:./a" }', '  inner: { store: "file:./a/b" }', ""].join("\n") });
    expect(err.message).toContain('"inner"');
    expect(err.message).toContain('"outer"');
    err = await refusal({ yaml: ["workspaces:", '  inner: { store: "file:./a/b" }', '  outer: { store: "file:./a" }', ""].join("\n") });
    expect(err.message).toContain('"inner" is stored inside the folder of workspace "outer"');
  });

  it("a nested root under a dot segment is allowed", async () => {
    await writeConfig(["workspaces:", '  root: { store: "file:." }', '  hidden: { store: "file:./.hidden/x" }', ""].join("\n"));
    const cfg = await loadOssConfig({ cwd, env: {} });
    expect(cfg.workspaces.map((w) => w.name)).toEqual(["root", "hidden"]);
  });

  it("templated, temp: and postgres stores never collide", async () => {
    await writeConfig(
      ["workspaces:", '  a: { store: "file:./x/{id}" }', '  b: { store: "file:./x/{id}" }', '  c: { store: "temp:" }', '  d: { store: "temp:" }', ""].join("\n"),
    );
    const cfg = await loadOssConfig({ cwd, env: {} });
    expect(cfg.workspaces).toHaveLength(4);
  });
});

describe("loadOssConfig file", () => {
  it("reads every field from a full file; baseDir is the file's dir; webDist resolved", async () => {
    const file = await writeConfig(
      [
        "server: { bind: 127.0.0.1, port: 4555, publicOrigin: https://docs.example.com/, webDist: ./web }",
        "auth: { provider: builtin }",
        'meta: { url: "sqlite:./data/meta.db" }',
        'defaultStore: "temp:runtime"',
        "maxDocumentBytes: 1000000",
        "workspaces:",
        '  handbook: { store: "temp:hb" }',
        "  research: {}",
        "  notes:",
      ].join("\n"),
      "conf/draftmesh.yml",
    );
    const cfg = await loadOssConfig({ cwd, env: {}, configPath: "conf/draftmesh.yml" });
    const dir = path.join(cwd, "conf");
    expect(cfg).toEqual({
      server: { bind: "127.0.0.1", port: 4555, publicOrigin: "https://docs.example.com", webDist: path.join(dir, "web"), trustedProxy: false, manageDatastores: true },
      auth: { provider: "builtin", allowRegistration: false },
      meta: { url: "sqlite:./data/meta.db" },
      baseDir: dir,
      defaultStore: "temp:runtime",
      workspaces: [
        { name: "handbook", store: "temp:hb" },
        { name: "research", store: "temp:runtime" },
        { name: "notes", store: "temp:runtime" },
      ],
      maxDocumentBytes: 1_000_000,
      configPath: file,
    });
  });

  it("finds the file via DRAFTMESH_CONFIG", async () => {
    const file = await writeConfig("server: { port: 0 }\n", "elsewhere.yml");
    const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_CONFIG: file } });
    expect(cfg.server.port).toBe(0);
    expect(cfg.configPath).toBe(file);
  });

  it("env overrides beat the file", async () => {
    await writeConfig(
      [
        "server: { bind: 127.0.0.1, port: 4555, publicOrigin: https://file.example.com }",
        "auth: { provider: none }",
        'meta: { url: "sqlite:./file.db" }',
        "workspaces:",
        '  my docs: { store: "temp:a" }',
        '  other: { store: "temp:b" }',
      ].join("\n"),
    );
    const cfg = await loadOssConfig({
      cwd,
      env: {
        DRAFTMESH_BIND: "0.0.0.0",
        DRAFTMESH_PORT: "4600",
        DRAFTMESH_PUBLIC_ORIGIN: "https://env.example.com",
        DRAFTMESH_AUTH_PROVIDER: "builtin",
        DRAFTMESH_META_URL: "sqlite:/var/lib/dm/meta.db",
        DRAFTMESH_WORKSPACE_MY_DOCS_STORE: "temp:override",
        DRAFTMESH_WORKSPACE_NOT_CONFIGURED_STORE: "not-a-store-url",
      },
    });
    expect(cfg.server).toEqual({ bind: "0.0.0.0", port: 4600, publicOrigin: "https://env.example.com", webDist: null, trustedProxy: false, manageDatastores: true });
    expect(cfg.auth.provider).toBe("builtin");
    expect(cfg.meta.url).toBe("sqlite:/var/lib/dm/meta.db");
    expect(cfg.workspaces).toEqual([
      { name: "my docs", store: "temp:override" },
      { name: "other", store: "temp:b" },
    ]);
  });
});

describe("server.trustedProxy", () => {
  it("defaults to false", async () => {
    expect((await loadOssConfig({ cwd, env: {} })).server.trustedProxy).toBe(false);
  });

  it("reads the file value", async () => {
    await writeConfig("server: { trustedProxy: true }\n");
    expect((await loadOssConfig({ cwd, env: {} })).server.trustedProxy).toBe(true);
  });

  it("DRAFTMESH_TRUSTED_PROXY beats the file", async () => {
    await writeConfig("server: { trustedProxy: true }\n");
    expect((await loadOssConfig({ cwd, env: { DRAFTMESH_TRUSTED_PROXY: "false" } })).server.trustedProxy).toBe(false);
    expect((await loadOssConfig({ cwd, env: { DRAFTMESH_TRUSTED_PROXY: "1" } })).server.trustedProxy).toBe(true);
  });

  it("refuses a value that is not a boolean", async () => {
    expect((await refusal({ yaml: "server: { trustedProxy: maybe }\n" })).message).toContain("server.trustedProxy");
    expect((await refusal({ yaml: "server: { trustedProxy: 3 }\n" })).message).toContain("server.trustedProxy");
    expect((await refusal({ env: { DRAFTMESH_TRUSTED_PROXY: "sometimes" } })).message).toContain("DRAFTMESH_TRUSTED_PROXY");
  });
});

describe("server.manageDatastores", () => {
  it("defaults to true", async () => {
    expect((await loadOssConfig({ cwd, env: {} })).server.manageDatastores).toBe(true);
  });

  it("reads the file value", async () => {
    await writeConfig("server: { manageDatastores: false }\n");
    expect((await loadOssConfig({ cwd, env: {} })).server.manageDatastores).toBe(false);
  });

  it("DRAFTMESH_MANAGE_DATASTORES beats the file", async () => {
    await writeConfig("server: { manageDatastores: false }\n");
    expect((await loadOssConfig({ cwd, env: { DRAFTMESH_MANAGE_DATASTORES: "true" } })).server.manageDatastores).toBe(true);
    await writeConfig("server: { manageDatastores: true }\n");
    expect((await loadOssConfig({ cwd, env: { DRAFTMESH_MANAGE_DATASTORES: "0" } })).server.manageDatastores).toBe(false);
  });

  it("an empty DRAFTMESH_MANAGE_DATASTORES counts as unset", async () => {
    await writeConfig("server: { manageDatastores: false }\n");
    expect((await loadOssConfig({ cwd, env: { DRAFTMESH_MANAGE_DATASTORES: "" } })).server.manageDatastores).toBe(false);
  });

  it("refuses a value that is not a boolean", async () => {
    expect((await refusal({ yaml: "server: { manageDatastores: maybe }\n" })).message).toContain("server.manageDatastores");
    expect((await refusal({ env: { DRAFTMESH_MANAGE_DATASTORES: "sometimes" } })).message).toContain("DRAFTMESH_MANAGE_DATASTORES");
  });
});

describe("defaultStoreFor (exported for named datastores)", () => {
  it("keeps a multi-workspace or templated store, and gives any other its per-workspace slot", () => {
    expect(defaultStoreFor("temp:", cwd)).toBe("temp:");
    expect(defaultStoreFor("postgres:", cwd)).toBe("postgres:");
    expect(defaultStoreFor("file:./x/{id}", cwd)).toBe("file:./x/{id}");
    expect(defaultStoreFor("file:./notes", cwd)).toBe("file:./notes/.draftmesh/workspaces/{id}");
    expect(defaultStoreFor("s3://bucket/p?region=eu-west-1", cwd)).toBe("s3://bucket/p/.draftmesh/workspaces/{id}?region=eu-west-1");
  });
});

describe("loadOssConfig refusals", () => {
  it("unknown top-level key", async () => {
    expect((await refusal({ yaml: "servr: {}\n" })).message).toContain('"servr"');
  });

  it("unknown nested keys", async () => {
    expect((await refusal({ yaml: "server: { host: x }\n" })).message).toContain('"server.host"');
    expect((await refusal({ yaml: "auth: { provider: none, secret: x }\n" })).message).toContain('"auth.secret"');
    expect((await refusal({ yaml: "workspaces:\n  a: { path: x }\n" })).message).toContain('"workspaces.a.path"');
  });

  it("port not an integer in range", async () => {
    expect((await refusal({ env: { DRAFTMESH_PORT: "abc" } })).message).toContain("0 to 65535");
    expect((await refusal({ env: { DRAFTMESH_PORT: "70000" } })).message).toContain("0 to 65535");
    expect((await refusal({ yaml: 'server: { port: "abc" }\n' })).message).toContain("server.port");
    expect((await refusal({ yaml: "server: { port: 70000 }\n" })).message).toContain("server.port");
    expect((await refusal({ yaml: "server: { port: 44.5 }\n" })).message).toContain("server.port");
  });

  it("unknown provider", async () => {
    expect((await refusal({ env: { DRAFTMESH_AUTH_PROVIDER: "oauth" } })).message).toContain("oauth");
  });

  it("oidc / workos are available and refuse a missing required key", async () => {
    const oidc = await refusal({ env: { DRAFTMESH_AUTH_PROVIDER: "oidc" } });
    expect(oidc.message).toContain("auth.oidc.issuer");
    expect(oidc.message).not.toContain("not available yet");
    const workos = await refusal({ yaml: "auth: { provider: workos }\n" });
    expect(workos.message).toContain("auth.workos.clientId");
    expect(workos.message).not.toContain("not available yet");
  });

  it("provider none on a non-loopback bind", async () => {
    const err = await refusal({ env: { DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_AUTH_PROVIDER: "none" } });
    expect(err.message).toContain("server.bind 0.0.0.0 is not a loopback address");
    expect(err.message).toContain("auth.provider none");
  });

  it("provider builtin on a non-loopback bind without publicOrigin", async () => {
    const err = await refusal({ env: { DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_AUTH_PROVIDER: "builtin" } });
    expect(err.message).toContain("needs a publicOrigin that is https");
  });

  it("provider builtin on a non-loopback bind with an http publicOrigin", async () => {
    const err = await refusal({
      env: { DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_AUTH_PROVIDER: "builtin", DRAFTMESH_PUBLIC_ORIGIN: "http://docs.example.com" },
    });
    expect(err.message).toContain("needs a publicOrigin that is https");
  });

  it("publicOrigin with a path, query or fragment", async () => {
    for (const origin of ["https://docs.example.com/app", "https://docs.example.com/?x=1", "https://docs.example.com#f", "ftp://x.example.com"]) {
      expect((await refusal({ env: { DRAFTMESH_PUBLIC_ORIGIN: origin } })).message).toContain("publicOrigin");
    }
    expect((await refusal({ yaml: "server: { publicOrigin: https://a.example.com/p }\n" })).message).toContain(
      "server.publicOrigin",
    );
  });

  it("bad store URL", async () => {
    expect((await refusal({ env: { DRAFTMESH_STORE: "memory:" } })).message).toContain("DRAFTMESH_STORE");
    expect((await refusal({ yaml: 'defaultStore: "nope"\n' })).message).toContain("defaultStore");
    expect((await refusal({ yaml: 'workspaces:\n  a: { store: "s3://X" }\n' })).message).toContain("workspaces.a.store");
  });

  it("does not echo a postgres password in a bad store URL refusal", async () => {
    const err = await refusal({ yaml: 'defaultStore: "postgres://u:hunter2@"\n' });
    expect(err.message).not.toContain("hunter2");
  });

  it("duplicate workspace names differing only by case", async () => {
    const err = await refusal({ yaml: "workspaces:\n  Handbook: {}\n  handbook: {}\n" });
    expect(err.message).toContain("differ only by case");
  });

  it("explicit DRAFTMESH_CONFIG naming a missing file", async () => {
    const missing = path.join(cwd, "missing.yml");
    const err = await refusal({ env: { DRAFTMESH_CONFIG: missing } });
    expect(err.message).toContain(missing);
    expect(err.message).toContain("does not exist");
  });

  it("invalid YAML names the file and the line", async () => {
    const err = await refusal({ yaml: "server:\n  port: 4400\n  bind: [unclosed\n" });
    expect(err.message).toContain(path.join(cwd, "draftmesh.config.yml"));
    expect(err.message).toMatch(/at line \d+/);
  });

  it("a non-mapping top level", async () => {
    expect((await refusal({ yaml: "- a\n- b\n" })).message).toContain("mapping");
  });
});

describe("loadOssConfig exposure allowed", () => {
  it("builtin + 0.0.0.0 + https origin", async () => {
    const cfg = await loadOssConfig({
      cwd,
      env: { DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_AUTH_PROVIDER: "builtin", DRAFTMESH_PUBLIC_ORIGIN: "https://docs.example.com" },
    });
    expect(cfg.server.bind).toBe("0.0.0.0");
    expect(cfg.server.publicOrigin).toBe("https://docs.example.com");
  });

  it("builtin on loopback without publicOrigin", async () => {
    const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_AUTH_PROVIDER: "builtin" } });
    expect(cfg.auth.provider).toBe("builtin");
    expect(cfg.server.publicOrigin).toBeNull();
  });

  it("none on every loopback spelling", async () => {
    for (const bind of ["127.0.0.1", "::1", "[::1]", "localhost"]) {
      const cfg = await loadOssConfig({ cwd, env: { DRAFTMESH_BIND: bind } });
      expect(cfg.server.bind).toBe(bind);
    }
  });
});

describe("auth.allowRegistration", () => {
  it("defaults to false; the file and the env (which wins) turn it on and off", async () => {
    expect((await loadOssConfig({ cwd, env: {} })).auth.allowRegistration).toBe(false);
    await writeConfig("auth: { provider: builtin, allowRegistration: true }\n");
    expect((await loadOssConfig({ cwd, env: {} })).auth.allowRegistration).toBe(true);
    expect((await loadOssConfig({ cwd, env: { DRAFTMESH_ALLOW_REGISTRATION: "false" } })).auth.allowRegistration).toBe(false);
  });

  it("is refused with provider none (named or defaulted), and when not a boolean", async () => {
    expect((await refusal({ yaml: "auth: { provider: none, allowRegistration: true }\n" })).message).toContain("auth.allowRegistration needs sign-in");
    expect((await refusal({ yaml: "auth: { allowRegistration: true }\n" })).message).toContain("auth.allowRegistration needs sign-in");
    expect((await refusal({ yaml: "auth: { provider: builtin, allowRegistration: maybe }\n" })).message).toContain("auth.allowRegistration");
  });
});

describe("helpers", () => {
  it("isLoopbackHost", () => {
    for (const h of ["127.0.0.1", "::1", "[::1]", "localhost", "LOCALHOST"]) expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["0.0.0.0", "::", "192.168.1.2", "127.0.0.2", "example.com", ""]) expect(isLoopbackHost(h)).toBe(false);
  });

  it("defaultWorkspaceName", () => {
    expect(defaultWorkspaceName("/home/me/My Notes")).toBe("My Notes");
    expect(defaultWorkspaceName("/")).toBe("workspace");
    expect(defaultWorkspaceName(`/x/${"n".repeat(200)}`)).toBe("n".repeat(120));
  });
});
