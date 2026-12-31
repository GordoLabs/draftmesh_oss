// docs/configuration.md claims, checked against the source at HEAD (Phase 7 unit docs-config).
//
// Claims table (claim → source symbol):
//   reference-table keys              → config.ts TOP_KEYS / SERVER_KEYS / AUTH_KEYS / META_KEYS /
//                                       WORKSPACE_KEYS, auth-config.ts OIDC_KEYS / WORKOS_KEYS (probed:
//                                       the key loads, a renamed sibling is refused)
//   reference-table env vars          → config.ts envValue(…) keys, auth-config.ts OIDC_ENV / WORKOS_ENV
//                                       (probed: the env value loads to the same config as the file value)
//   reference-table defaults          → loadOssConfig({ cwd, env: {} }) and the parsed oidc / workos blocks
//   yaml examples                     → loadOssConfig (valid) / ConfigError (`# invalid`)
//   store-URL examples                → store-url.ts parseStoreUrl
//   install hints                     → optional-packages.mjs OPTIONAL_PACKAGE_NAMES / installHint
//   CLI invocations and flags         → cli/command.ts CLI_COMMANDS, start.ts parseStartArgs, init.ts INIT_USAGE
//   exit codes 0 / 1 / 2              → start.ts runStartCli / exitCodeFor
//   container env table               → Dockerfile ENV
//   container-only env vars           → docker-compose.yml (DRAFTMESH_DOMAIN, DRAFTMESH_VERSION)

import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  REPO_ROOT,
  cliCommandNames,
  cliInvocationsInDoc,
  envVarBacked,
  envVarsInDoc,
  envVarsInSource,
  fencedBlocks,
  hostedIdentifierFindings,
  readRepoFile,
  relativeLinks,
} from "../helpers/doc-claims.js";
import { loadOssConfig } from "../../apps/daemon/src/oss/config.js";
import { parseStoreUrl } from "../../apps/daemon/src/oss/store-url.js";
import { exitCodeFor, parseStartArgs } from "../../apps/daemon/src/oss/start.js";
import { ConfigError, type OssConfig } from "../../apps/daemon/src/oss/types.js";
import { OPTIONAL_PACKAGE_NAMES, installHint } from "../../apps/daemon/optional-packages.mjs";

const DOC_PATH = "docs/configuration.md";
const doc = readRepoFile(DOC_PATH);

const tmpDirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "dm-config-doc-"));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/** loadConfigYaml with an env (the shared helper always passes env: {}). */
async function loadYaml(yaml: string, env: NodeJS.ProcessEnv = {}, dir = tmp()): Promise<OssConfig> {
  writeFileSync(join(dir, "draftmesh.config.yml"), yaml);
  return loadOssConfig({ cwd: dir, env });
}

// ---------------------------------------------------------------------------
// Markdown sections and tables

function section(heading: string): string {
  const lines = doc.split("\n");
  const level = heading.match(/^#+/)![0].length;
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) throw new Error(`no heading ${heading}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = /^(#+)\s/.exec(lines[i]!);
    if (m && m[1]!.length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join("\n");
}

function tableRows(md: string): string[][] {
  return md
    .split("\n")
    .filter((l) => /^\s*\|/.test(l) && !/^\s*\|\s*-/.test(l))
    .map((l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim()))
    .filter((cells) => !/^(Key|Form|Feature|Variable|Code)$/.test(cells[0]!));
}

function codeIn(cell: string): string[] {
  return [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
}

interface RefRow {
  key: string;
  env: string | null;
  defaultCell: string;
}

const referenceRows: RefRow[] = tableRows(section("## Reference")).map((cells) => ({
  key: codeIn(cells[0]!)[0]!,
  env: codeIn(cells[1]!)[0] ?? null,
  defaultCell: cells[2]!,
}));

// ---------------------------------------------------------------------------
// Probes: one valid sample per documented key path

const OIDC_BASE = { issuer: "https://id.example.com", clientId: "draftmesh" };
const EMAIL_BASE = { host: "smtp.example.com", from: "docs@example.com" };
const WORKOS_BASE = { clientId: "client_example", apiKey: "example-api-key" };

interface Probe {
  /** The config holding the key with its sample value. */
  file: Record<string, unknown>;
  /** The sample as an environment string. */
  envValue: string;
}

function setPath(obj: Record<string, unknown>, keyPath: string[], value: unknown): Record<string, unknown> {
  const out = structuredClone(obj);
  let cur = out;
  for (const k of keyPath.slice(0, -1)) {
    if (typeof cur[k] !== "object" || cur[k] === null) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[keyPath.at(-1)!] = value;
  return out;
}

function deletePath(obj: Record<string, unknown>, keyPath: string[]): Record<string, unknown> {
  const out = structuredClone(obj);
  let cur = out;
  for (const k of keyPath.slice(0, -1)) cur = cur[k] as Record<string, unknown>;
  delete cur[keyPath.at(-1)!];
  return out;
}

const SAMPLES: Record<string, { value: unknown; context?: Record<string, unknown> }> = {
  "server.bind": { value: "localhost" },
  "server.port": { value: 4567 },
  "server.publicOrigin": { value: "http://localhost:4567" },
  "server.webDist": { value: "./web" },
  "server.trustedProxy": { value: true },
  "server.manageDatastores": { value: false },
  "auth.provider": { value: "builtin" },
  "auth.allowRegistration": { value: true, context: { auth: { provider: "builtin" } } },
  "auth.oidc.issuer": { value: "https://id.example.com", context: { auth: { provider: "oidc", oidc: OIDC_BASE } } },
  "auth.oidc.clientId": { value: "another-client", context: { auth: { provider: "oidc", oidc: OIDC_BASE } } },
  "auth.oidc.clientSecret": { value: "example-secret", context: { auth: { provider: "oidc", oidc: OIDC_BASE } } },
  "auth.oidc.scopes": { value: "openid email", context: { auth: { provider: "oidc", oidc: OIDC_BASE } } },
  "auth.oidc.name": { value: "Example SSO", context: { auth: { provider: "oidc", oidc: OIDC_BASE } } },
  "auth.oidc.requireVerifiedEmail": { value: false, context: { auth: { provider: "oidc", oidc: OIDC_BASE } } },
  "auth.oidc.endSessionOnLogout": { value: true, context: { auth: { provider: "oidc", oidc: OIDC_BASE } } },
  "auth.oidc.mcpOAuth": { value: false, context: { auth: { provider: "oidc", oidc: OIDC_BASE } } },
  "auth.oidc.mcpAudience": { value: "draftmesh-mcp", context: { auth: { provider: "oidc", oidc: OIDC_BASE } } },
  "auth.workos.clientId": { value: "client_other", context: { auth: { provider: "workos", workos: WORKOS_BASE } } },
  "auth.workos.apiKey": { value: "other-api-key", context: { auth: { provider: "workos", workos: WORKOS_BASE } } },
  "auth.workos.authkitDomain": { value: "example.authkit.app", context: { auth: { provider: "workos", workos: WORKOS_BASE } } },
  "auth.workos.endSessionOnLogout": { value: false, context: { auth: { provider: "workos", workos: WORKOS_BASE } } },
  "auth.workos.name": { value: "Example", context: { auth: { provider: "workos", workos: WORKOS_BASE } } },
  "auth.workos.organizationId": { value: "org_example", context: { auth: { provider: "workos", workos: WORKOS_BASE } } },
  "auth.workos.joinRole": { value: "editor", context: { auth: { provider: "workos", workos: WORKOS_BASE } } },
  "email.host": { value: "mail.example.com", context: { email: EMAIL_BASE } },
  "email.from": { value: "Team <team@example.com>", context: { email: EMAIL_BASE } },
  "email.security": { value: "tls", context: { email: EMAIL_BASE } },
  "email.port": { value: 2525, context: { email: EMAIL_BASE } },
  "email.username": { value: "mailer", context: { email: { ...EMAIL_BASE, password: "example-password" } } },
  "email.password": { value: "example-password", context: { email: { ...EMAIL_BASE, username: "mailer" } } },
  "meta.url": { value: "sqlite::memory:" },
  defaultStore: { value: "file:./docs" },
  "workspaces.<name>.store": { value: "file:./notes" },
  maxDocumentBytes: { value: 1000 },
};

/** The concrete key path for a documented one (`<name>` → a workspace called team-notes). */
function concretePath(key: string): string[] {
  return key.replace("<name>", "team-notes").split(".");
}

function probeFor(key: string): Probe {
  const sample = SAMPLES[key];
  if (sample === undefined) throw new Error(`no probe sample for ${key}`);
  const file = setPath(sample.context ?? {}, concretePath(key), sample.value);
  return { file, envValue: String(sample.value) };
}

/** The env name a documented template resolves to for the probe workspace. */
function concreteEnv(env: string): string {
  return env.replace("<NAME>", "TEAM_NOTES");
}

function comparable(c: OssConfig): unknown {
  return { ...c, configPath: null };
}

// ---------------------------------------------------------------------------

describe("docs/configuration.md", () => {
  it("documents every reference row with a probe sample, and no sample is left unused", () => {
    const keys = referenceRows.map((r) => r.key);
    expect(keys.length).toBeGreaterThan(20);
    expect(new Set(keys)).toEqual(new Set(Object.keys(SAMPLES)));
  });

  it("every documented key is accepted by config.ts, and a renamed sibling is refused", async () => {
    for (const row of referenceRows) {
      const probe = probeFor(row.key);
      await expect(loadYaml(stringifyYaml(probe.file)), row.key).resolves.toBeDefined();
      const path = concretePath(row.key);
      const bogus = [...path.slice(0, -1), `${path.at(-1)}Typo`];
      const renamed = setPath(deletePath(probe.file, path), bogus, probe.envValue);
      await expect(loadYaml(stringifyYaml(renamed)), `${row.key} renamed`).rejects.toBeInstanceOf(ConfigError);
    }
  });

  it("every documented environment variable overrides its key with the same result", async () => {
    for (const row of referenceRows) {
      if (row.env === null) continue;
      const probe = probeFor(row.key);
      const dir = tmp();
      const fromFile = await loadYaml(stringifyYaml(probe.file), {}, dir);
      const path = concretePath(row.key);
      // The workspace override needs the workspace listed; keep it with a different store.
      const base =
        row.key === "workspaces.<name>.store"
          ? setPath(probe.file, path, "temp:")
          : deletePath(probe.file, path);
      const fromEnv = await loadYaml(stringifyYaml(base), { [concreteEnv(row.env)]: probe.envValue }, dir);
      expect(comparable(fromEnv), row.key).toEqual(comparable(fromFile));
      // And the env value really is what moved the config (not a no-op). A required key's file
      // without it does not load at all, which proves the same.
      const required = ["auth.oidc.issuer", "auth.oidc.clientId", "auth.workos.clientId", "auth.workos.apiKey",
        "email.host", "email.from", "email.username", "email.password"];
      if (required.includes(row.key)) {
        await expect(loadYaml(stringifyYaml(base), {}, dir), row.key).rejects.toBeInstanceOf(ConfigError);
      } else {
        const without = await loadYaml(stringifyYaml(base), {}, dir);
        expect(comparable(without), `${row.key} sample differs from the default`).not.toEqual(comparable(fromFile));
      }
    }
  });

  it("an empty environment value counts as unset", async () => {
    const c = await loadOssConfig({ cwd: tmp(), env: { DRAFTMESH_PORT: "", DRAFTMESH_BIND: "" } });
    expect(c.server.port).toBe(4400);
    expect(c.server.bind).toBe("127.0.0.1");
  });

  it("the stated defaults equal what loadOssConfig returns with no file and no env", async () => {
    const defaults = await loadOssConfig({ cwd: tmp(), env: {} });
    const oidc = (await loadYaml(stringifyYaml({ auth: { provider: "oidc", oidc: OIDC_BASE } }))).auth.oidc!;
    const workos = (await loadYaml(stringifyYaml({ auth: { provider: "workos", workos: WORKOS_BASE } }))).auth.workos!;
    const email = (await loadYaml(stringifyYaml({ email: EMAIL_BASE }))).email!;
    const actual: Record<string, unknown> = {
      "server.bind": defaults.server.bind,
      "server.port": defaults.server.port,
      "server.publicOrigin": defaults.server.publicOrigin,
      "server.webDist": defaults.server.webDist,
      "server.trustedProxy": defaults.server.trustedProxy,
      "server.manageDatastores": defaults.server.manageDatastores,
      "auth.allowRegistration": defaults.auth.allowRegistration,
      "email.security": email.security,
      "email.username": email.username,
      "email.password": email.password,
      "meta.url": defaults.meta.url,
      maxDocumentBytes: defaults.maxDocumentBytes,
      // defaultStore: the implicit workspace's store is the stated default as written.
      defaultStore: defaults.workspaces[0]!.store,
      "auth.oidc.clientSecret": oidc.clientSecret,
      "auth.oidc.scopes": oidc.scopes.join(" "),
      "auth.oidc.name": oidc.name,
      "auth.oidc.requireVerifiedEmail": oidc.requireVerifiedEmail,
      "auth.oidc.endSessionOnLogout": oidc.endSessionOnLogout,
      "auth.oidc.mcpOAuth": oidc.mcpOAuth,
      "auth.oidc.mcpAudience": oidc.mcpAudience,
      "auth.workos.authkitDomain": workos.authkitDomain,
      "auth.workos.endSessionOnLogout": workos.endSessionOnLogout,
      "auth.workos.name": workos.name,
      "auth.workos.organizationId": workos.organizationId,
      "auth.workos.joinRole": workos.joinRole,
    };
    let checked = 0;
    for (const row of referenceRows) {
      if (!(row.key in actual)) continue;
      const stated = codeIn(row.defaultCell)[0];
      const value = actual[row.key];
      if (stated === undefined) {
        expect(row.defaultCell, row.key).toBe("none");
        expect(value, row.key).toBeNull();
      } else {
        expect(String(value), row.key).toBe(stated);
      }
      checked += 1;
    }
    expect(checked).toBe(Object.keys(actual).length);
    // Every server row is among those checked.
    expect(referenceRows.filter((r) => r.key.startsWith("server.")).every((r) => r.key in actual)).toBe(true);
  });

  it("the provider default follows the bind; an explicit provider wins", async () => {
    expect((await loadOssConfig({ cwd: tmp(), env: {} })).auth.provider).toBe("none");
    const exposed = await loadOssConfig({
      cwd: tmp(),
      env: { DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_PUBLIC_ORIGIN: "http://localhost:4400" },
    });
    expect(exposed.auth.provider).toBe("builtin");
    await expect(
      loadOssConfig({ cwd: tmp(), env: { DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_AUTH_PROVIDER: "none" } }),
    ).rejects.toBeInstanceOf(ConfigError);
  });

  it("builtin on a non-loopback bind takes https or http-on-this-computer, and nothing else", async () => {
    const env = (origin: string) => ({ DRAFTMESH_BIND: "0.0.0.0", DRAFTMESH_PUBLIC_ORIGIN: origin });
    await expect(loadOssConfig({ cwd: tmp(), env: env("https://docs.example.com") })).resolves.toBeDefined();
    await expect(loadOssConfig({ cwd: tmp(), env: env("http://127.0.0.1:4400") })).resolves.toBeDefined();
    await expect(loadOssConfig({ cwd: tmp(), env: env("http://docs.example.com") })).rejects.toBeInstanceOf(ConfigError);
    await expect(
      loadOssConfig({ cwd: tmp(), env: { ...env("http://localhost:4400"), DRAFTMESH_AUTH_PROVIDER: "oidc", DRAFTMESH_OIDC_ISSUER: "https://id.example.com", DRAFTMESH_OIDC_CLIENT_ID: "x" } }),
    ).rejects.toBeInstanceOf(ConfigError);
  });

  it("relative paths resolve against the config file's folder", async () => {
    const root = tmp();
    const sub = join(root, "conf");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(sub);
    writeFileSync(join(sub, "team.yml"), "server:\n  webDist: ./web\nworkspaces:\n  notes:\n    store: \"file:./notes\"\n");
    const c = await loadOssConfig({ cwd: root, env: { DRAFTMESH_CONFIG: "conf/team.yml" } });
    expect(c.server.webDist).toBe(resolve(sub, "web"));
    expect(c.baseDir).toBe(sub);
    expect(parseStoreUrl(c.workspaces[0]!.store, c.baseDir)).toMatchObject({ scheme: "file", path: resolve(sub, "notes") });
    // A file that is named must exist.
    await expect(loadOssConfig({ cwd: root, env: { DRAFTMESH_CONFIG: "missing.yml" } })).rejects.toBeInstanceOf(ConfigError);
  });

  it("the workspace env stem upper-cases and replaces non-alphanumeric runs (team-handbook)", async () => {
    const c = await loadYaml("workspaces:\n  team-handbook:\n    store: \"file:./a\"\n", {
      DRAFTMESH_WORKSPACE_TEAM_HANDBOOK_STORE: "temp:",
    });
    expect(c.workspaces).toEqual([{ name: "team-handbook", store: "temp:" }]);
    expect(doc).toMatch(/`team-handbook`, `<NAME>` is\s+`TEAM_HANDBOOK`/);
  });

  it("the created-workspace slot is .draftmesh/workspaces/<id> under a single-location store", async () => {
    expect(doc).toContain(".draftmesh/workspaces/<id>");
    expect((await loadOssConfig({ cwd: tmp(), env: {} })).defaultStore).toBe("file:./.draftmesh/workspaces/{id}");
    for (const multi of ["temp:", "temp:demo", "postgres:", "file:./ws/{id}"]) {
      expect((await loadOssConfig({ cwd: tmp(), env: { DRAFTMESH_STORE: multi } })).defaultStore, multi).toBe(multi);
    }
  });

  it("every yaml example loads, and every `# invalid` example is refused", async () => {
    const blocks = fencedBlocks(doc, "yaml");
    expect(blocks.length).toBeGreaterThanOrEqual(4);
    let valid = 0;
    let invalid = 0;
    for (const b of blocks) {
      const lines = b.body.split("\n");
      if (lines[0]!.startsWith("# invalid")) {
        await expect(loadYaml(b.body), `line ${b.line}`).rejects.toBeInstanceOf(ConfigError);
        invalid += 1;
        continue;
      }
      const env: Record<string, string> = {};
      for (const l of lines) {
        const m = /^# env: ([A-Z0-9_]+)=(.*)$/.exec(l);
        if (m) env[m[1]!] = m[2]!;
      }
      await expect(loadYaml(b.body, env), `line ${b.line}`).resolves.toBeDefined();
      valid += 1;
    }
    expect(valid).toBeGreaterThanOrEqual(2);
    expect(invalid).toBeGreaterThanOrEqual(2);
  });

  it("the full example parses to the values it states", async () => {
    const full = fencedBlocks(section("## A full example"), "yaml")[0]!.body;
    const c = await loadYaml(full);
    const raw = parseYaml(full) as { workspaces: Record<string, unknown> };
    expect(c.workspaces.map((w) => w.name)).toEqual(Object.keys(raw.workspaces));
    expect(c.auth.provider).toBe("builtin");
  });

  it("every store-URL example parses", () => {
    const rows = tableRows(section("## Store URLs")).filter((r) => r.length >= 3 && !/^npm /.test(codeIn(r[1]!)[0] ?? ""));
    const examples = rows.map((r) => codeIn(r[1]!)[0]!).filter((e) => /^[a-z0-9]+:/.test(e));
    expect(examples.length).toBeGreaterThanOrEqual(9);
    const base = tmp();
    const schemes = new Set<string>();
    for (const e of examples) {
      const u = parseStoreUrl(e, base);
      schemes.add(u.scheme);
    }
    expect(schemes).toEqual(new Set(["file", "temp", "s3", "github", "postgres"]));
    // Inline store URLs in the prose parse too.
    for (const e of ["file:./workspaces/{id}", "github:owner/repo"]) {
      expect(doc).toContain(e);
      expect(() => parseStoreUrl(e, base)).not.toThrow();
    }
    // The github example's tokenEnv and ref are read as documented.
    const gh = examples.find((e) => e.startsWith("github://"))!;
    expect(parseStoreUrl(gh, base)).toMatchObject({ scheme: "github", ref: "main", tokenEnv: "HANDBOOK_TOKEN", dir: "docs" });
    const pgBare = parseStoreUrl("postgres:", base);
    expect(pgBare).toMatchObject({ scheme: "postgres", fromEnv: true });
  });

  it("every package the doc says to install is an optional package, with the installHint wording", () => {
    const named = [...doc.matchAll(/npm i -g (\S+?)`/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const n of named) {
      expect(OPTIONAL_PACKAGE_NAMES, n).toContain(n);
      expect(doc).toContain(installHint(n));
    }
    // Each optional package backing a config feature is documented.
    for (const n of ["pg", "@aws-sdk/client-s3", "@workos-inc/node"]) expect(named).toContain(n);
  });

  it("every DRAFTMESH_* variable in the doc exists in source (compose-only ones in docker-compose.yml)", () => {
    const source = envVarsInSource();
    const compose = readRepoFile("docker-compose.yml");
    const COMPOSE_ONLY = new Set(["DRAFTMESH_DOMAIN", "DRAFTMESH_VERSION"]);
    const tokens = envVarsInDoc(doc);
    expect(tokens.length).toBeGreaterThan(20);
    for (const t of tokens) {
      if (COMPOSE_ONLY.has(t)) {
        expect(compose, t).toContain(t);
        expect(envVarBacked(t, source), `${t} is now in source; drop it from COMPOSE_ONLY`).toBe(false);
        continue;
      }
      expect(envVarBacked(t, source), t).toBe(true);
    }
  });

  it("every CLI invocation is a real command, and every start/init flag is in its source", async () => {
    const commands = new Set(await cliCommandNames());
    const startSrc = readRepoFile("apps/daemon/src/oss/start.ts");
    const initSrc = readRepoFile("apps/daemon/src/oss/init.ts");
    const invocations = cliInvocationsInDoc(doc);
    expect(invocations.length).toBeGreaterThanOrEqual(4);
    for (const argv of invocations) {
      expect(commands, argv.join(" ")).toContain(argv[0]);
      if (argv[0] !== "start" && argv[0] !== "init") continue;
      const src = argv[0] === "start" ? startSrc : initSrc;
      for (const a of argv.slice(1)) {
        if (!a.startsWith("--")) continue;
        expect(src, `${argv[0]} ${a}`).toContain(`"${a.split("=")[0]}`);
      }
    }
    // The documented start examples parse.
    expect(parseStartArgs(["--config", "./team.yml", "--port", "8080"])).toEqual({ ok: true, configPath: "./team.yml", port: 8080 });
    // Every init flag the prose lists is in INIT_USAGE.
    for (const f of ["--dir", "--store", "--auth", "--port", "--public-origin", "--name", "--force", "--yes"]) {
      expect(section("## Where configuration comes from")).toContain(`\`${f}`);
      expect(initSrc).toContain(`[${f}`);
    }
  });

  it("the exit-code table matches exitCodeFor", () => {
    const codes = tableRows(section("## `draftmesh start`")).map((r) => r[0]);
    expect(codes).toEqual(["0", "1", "2"]);
    expect(exitCodeFor(new ConfigError("x"))).toBe(2);
    expect(exitCodeFor(new Error("x"))).toBe(1);
    expect(exitCodeFor({ code: "optional_module_missing" })).toBe(2);
  });

  it("the container env table matches the Dockerfile", () => {
    const dockerfile = readRepoFile("Dockerfile");
    const rows = tableRows(section("## Running in a container")).filter((r) => r.length === 2 && /^`DRAFTMESH_/.test(r[0]!));
    expect(rows.length).toBe(4);
    for (const [k, v] of rows) {
      const name = codeIn(k!)[0]!;
      const value = codeIn(v!)[0]!;
      expect(dockerfile, name).toMatch(new RegExp(`${name}=${value.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(\\s|$)`));
    }
    expect(dockerfile).toContain("WORKDIR /data");
    expect(dockerfile).not.toMatch(/DRAFTMESH_AUTH_PROVIDER=/);
    expect(doc).toContain("/data/.draftmesh/meta.db");
  });

  it("relative links resolve", () => {
    const links = relativeLinks(doc);
    for (const l of links) expect(existsSync(join(REPO_ROOT, dirname(DOC_PATH), l)), l).toBe(true);
  });

  it("names no hosted identifier, no contact address, and no telemetry claim", () => {
    expect(hostedIdentifierFindings(DOC_PATH, doc)).toEqual([]);
    expect(doc).not.toContain("support@");
    // No exporter is started anywhere at HEAD (obs/otel.ts startOtel has no caller), so the doc makes no
    // telemetry claim either way.
    expect(doc).not.toMatch(/telemetry|OTEL_|OTLP/i);
  });
});
