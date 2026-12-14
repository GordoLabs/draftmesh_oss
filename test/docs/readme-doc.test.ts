// README.md and docs/README.md (Phase 7 docs-readme): every claim the two docs make is checked
// against the source at HEAD. The claims table names, per row, the doc claim and the source symbol
// behind it; the generic checks cover env vars, CLI invocations, relative links, hosted identifiers
// and the placeholder screenshot.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { afterAll, describe, expect, it } from "vitest";
import { loadOssConfig } from "../../apps/daemon/src/oss/config.js";
import { parseStoreUrl } from "../../apps/daemon/src/oss/store-url.js";
import { mcpAddCommand } from "../../apps/daemon/src/oss/types.js";
import { DEFAULT_AGENT_ROLE } from "../../packages/engine/src/policy/types.js";
import { NODE_FLOOR } from "../../apps/daemon/publish-manifest.mjs";
import { OPTIONAL_PACKAGES, OPTIONAL_PACKAGE_NAMES } from "../../apps/daemon/optional-packages.mjs";
import {
  REPO_ROOT,
  cliCommandNames,
  cliInvocationsInDoc,
  envVarBacked,
  envVarsInDoc,
  envVarsInSource,
  hostedIdentifierFindings,
  readRepoFile,
  relativeLinks,
} from "../helpers/doc-claims.js";

// jsdom ships no type declarations and @types/jsdom is not a dependency: type the one constructor used here.
const { JSDOM } = createRequire(import.meta.url)("jsdom") as { JSDOM: new (html: string) => { window: { DOMParser: typeof DOMParser } } };

const README = readRepoFile("README.md");
const DOCS_INDEX = readRepoFile("docs/README.md");
const DOCS: ReadonlyArray<[string, string]> = [
  ["README.md", README],
  ["docs/README.md", DOCS_INDEX],
];
const SVG_PATH = "docs/images/editor-placeholder.svg";

const tmpDirs: string[] = [];
function freshDir(): string {
  const d = mkdtempSync(join(tmpdir(), "dm-readme-doc-"));
  tmpDirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

/** The `ENV` assignments of the Dockerfile's final stage (KEY=value pairs, continuation lines joined). */
function dockerfileEnv(): Record<string, string> {
  const text = readRepoFile("Dockerfile").replace(/\\\r?\n/g, " ");
  const stages = text.split(/^FROM\s/m);
  const runtime = stages[stages.length - 1]!;
  const env: Record<string, string> = {};
  for (const line of runtime.split(/\r?\n/)) {
    const m = /^ENV\s+(.*)$/.exec(line.trim());
    if (m === null) continue;
    for (const pair of m[1]!.trim().split(/\s+/)) {
      const eq = pair.indexOf("=");
      if (eq > 0) env[pair.slice(0, eq)] = pair.slice(eq + 1);
    }
  }
  return env;
}

/** A section of README.md: the lines from `## <heading>` up to the next `## `. */
function readmeSection(heading: string): string {
  const start = README.indexOf(`\n## ${heading}\n`);
  expect(start, `README has a "## ${heading}" section`).toBeGreaterThanOrEqual(0);
  const rest = README.slice(start + 1);
  const next = rest.indexOf("\n## ", 1);
  return next === -1 ? rest : rest.slice(0, next);
}

/** Table body rows of a markdown section, as arrays of trimmed cells. */
function tableRows(section: string): string[][] {
  return section
    .split("\n")
    .filter((l) => l.startsWith("|") && !/^\|[\s|:-]+\|$/.test(l))
    .slice(1)
    .map((l) => l.slice(1, -1).split("|").map((c) => c.trim()));
}

const AGENT_LINE = mcpAddCommand("http://127.0.0.1:4400", "dm_agt_…");

interface Claim {
  claim: string;
  /** The doc file the claim is in, and the source symbol that backs it. */
  doc: string;
  source: string;
  check: () => void | Promise<void>;
}

const CLAIMS: Claim[] = [
  {
    claim: "Try it: `npx draftmesh start` is a CLI command",
    doc: "README.md",
    source: "apps/daemon/src/cli/command.ts CLI_COMMANDS",
    check: async () => {
      expect(README).toContain("`npx draftmesh start`");
      expect(await cliCommandNames()).toContain("start");
    },
  },
  {
    claim: "Try it: serves at http://127.0.0.1:4400, no sign-in, the current folder",
    doc: "README.md",
    source: "apps/daemon/src/oss/config.ts DEFAULT_BIND / DEFAULT_PORT / DEFAULT_STORE, loadOssConfig",
    check: async () => {
      expect(README).toContain("http://127.0.0.1:4400, no sign-in, local folder store");
      const cfg = await loadOssConfig({ cwd: freshDir(), env: {} });
      expect(cfg.server.bind).toBe("127.0.0.1");
      expect(cfg.server.port).toBe(4400);
      expect(cfg.auth.provider).toBe("none");
      expect(cfg.workspaces).toHaveLength(1);
      expect(cfg.workspaces[0]!.store).toBe("file:.");
    },
  },
  {
    claim: "Keep it: `draftmesh init` is a CLI command",
    doc: "README.md",
    source: "apps/daemon/src/cli/command.ts CLI_COMMANDS",
    check: async () => {
      expect(README).toContain("`draftmesh init`");
      expect(await cliCommandNames()).toContain("init");
    },
  },
  {
    claim: "Keep it: three questions — where documents live, who signs in, which port",
    doc: "README.md",
    source: "apps/daemon/src/oss/init.ts question strings",
    check: () => {
      expect(README).toContain("three questions: where documents live, who signs in, which port");
      const init = readRepoFile("apps/daemon/src/oss/init.ts");
      expect(init).toContain("Where do your documents live?");
      expect(init).toContain("Who signs in?");
      expect(init).toContain("Which port?");
    },
  },
  {
    claim: "Container: folder store on /data, bind not loopback, so builtin sign-in",
    doc: "README.md",
    source: "Dockerfile ENV; apps/daemon/src/oss/config.ts loadOssConfig (provider by bind)",
    check: async () => {
      expect(README).toContain('docker run -p 4400:4400 -v "$PWD:/data" ghcr.io/gordolabs/draftmesh_oss');
      expect(README).toContain("builtin sign-in because the bind is not loopback");
      const env = dockerfileEnv();
      expect(env.DRAFTMESH_BIND).toBe("0.0.0.0");
      expect(env.DRAFTMESH_STORE).toBe("file:/data");
      expect(env.DRAFTMESH_AUTH_PROVIDER).toBeUndefined();
      const cfg = await loadOssConfig({ cwd: freshDir(), env: { ...env } });
      expect(cfg.auth.provider).toBe("builtin");
      expect(cfg.server.port).toBe(4400);
      expect(cfg.workspaces[0]!.store).toBe("file:/data");
    },
  },
  {
    claim: "Container: until published, `docker build -t ghcr.io/gordolabs/draftmesh_oss .` builds the image",
    doc: "README.md",
    source: "Dockerfile (repo root, runtime stage ENTRYPOINT draftmesh)",
    check: () => {
      expect(README).toContain("docker build -t ghcr.io/gordolabs/draftmesh_oss .");
      expect(existsSync(join(REPO_ROOT, "Dockerfile"))).toBe(true);
      expect(readRepoFile("Dockerfile")).toMatch(/ENTRYPOINT \["draftmesh"\]/);
    },
  },
  {
    claim: "Team server: compose has the host plus Caddy and no database service; SQLite on the volume",
    doc: "README.md",
    source: "docker-compose.yml services; Caddyfile; Dockerfile WORKDIR /data + default meta url",
    check: async () => {
      expect(README).toContain("Host plus Caddy for TLS. No database service; SQLite on the volume.");
      const compose = parseYaml(readRepoFile("docker-compose.yml")) as { services: Record<string, unknown> };
      expect(Object.keys(compose.services).sort()).toEqual(["caddy", "draftmesh"]);
      expect(existsSync(join(REPO_ROOT, "Caddyfile"))).toBe(true);
      expect(readRepoFile("Dockerfile")).toMatch(/^WORKDIR \/data$/m);
      const cfg = await loadOssConfig({ cwd: freshDir(), env: { ...dockerfileEnv() } });
      expect(cfg.meta.url).toMatch(/^sqlite:\.\//);
    },
  },
  {
    claim: "Throwaway: DRAFTMESH_STORE=temp: holds documents in memory",
    doc: "README.md",
    source: "apps/daemon/src/oss/store-url.ts parseStoreUrl; config.ts DRAFTMESH_STORE → implicit workspace",
    check: async () => {
      expect(README).toContain("`DRAFTMESH_STORE=temp: draftmesh start`");
      expect(parseStoreUrl("temp:", freshDir()).scheme).toBe("temp");
      const cfg = await loadOssConfig({ cwd: freshDir(), env: { DRAFTMESH_STORE: "temp:" } });
      expect(cfg.workspaces[0]!.store).toBe("temp:");
    },
  },
  {
    claim: "Needs Node ≥ 24.11",
    doc: "README.md",
    source: "apps/daemon/publish-manifest.mjs NODE_FLOOR",
    check: () => {
      expect(README).toContain("Needs Node ≥ 24.11.");
      expect(NODE_FLOOR.startsWith("24.11")).toBe(true);
    },
  },
  {
    claim: "Agent line: the exact `claude mcp add` line for the default install",
    doc: "README.md",
    source: "apps/daemon/src/oss/types.ts mcpAddCommand; agent-cli.ts runAgentCli prints created.mcpCommand",
    check: () => {
      expect(README).toContain(AGENT_LINE);
      const agentCli = readRepoFile("apps/daemon/src/oss/agent-cli.ts");
      expect(agentCli).toContain("io.log(created.mcpCommand)");
    },
  },
  {
    claim: "`draftmesh agent add <name>` creates a Collaborator agent",
    doc: "README.md",
    source: "packages/engine/src/policy/types.ts DEFAULT_AGENT_ROLE; agent-cli.ts AGENT_USAGE",
    check: async () => {
      expect(README).toContain("`draftmesh agent add <name>` creates a Collaborator agent");
      expect(DEFAULT_AGENT_ROLE).toBe("collaborator");
      expect(await cliCommandNames()).toContain("agent");
      expect(readRepoFile("apps/daemon/src/oss/agent-cli.ts")).toContain(
        "draftmesh agent add <name> [--role reader|reviewer|collaborator]",
      );
    },
  },
  {
    claim: "The token is shown once",
    doc: "README.md",
    source: "apps/daemon/src/oss/agent-cli.ts runAgentCli",
    check: () => {
      expect(README).toContain("The token is shown once.");
      expect(readRepoFile("apps/daemon/src/oss/agent-cli.ts")).toContain('io.log("The token is shown once.")');
    },
  },
  {
    claim: "`/mcp` always needs a token, even on loopback",
    doc: "README.md",
    source: "apps/daemon/src/oss/front-listener.ts MCP_PATH branch (verified dm_ bearer or OAuth JWT only)",
    check: () => {
      expect(README).toContain("`/mcp` always needs a token, even on loopback");
      const front = readRepoFile("apps/daemon/src/oss/front-listener.ts");
      expect(front).toMatch(/if \(pathname === MCP_PATH\) \{\s*delete req\.headers\.cookie;/);
    },
  },
  {
    claim: "First run: the server prints a one-time setup link in its terminal",
    doc: "README.md",
    source: "apps/server/src/auth/providers/builtin.ts start(); external.ts first-run setup link",
    check: () => {
      expect(README).toContain("prints a one-time setup link in its terminal");
      expect(readRepoFile("apps/server/src/auth/providers/builtin.ts")).toMatch(/one-time setup token and prints its link/);
      expect(readRepoFile("apps/server/src/auth/providers/external.ts")).toMatch(/printed setup link/);
    },
  },
  {
    claim: "Optional features: each package named is an optional package, and each optional package is named",
    doc: "README.md",
    source: "apps/daemon/optional-packages.mjs OPTIONAL_PACKAGES / OPTIONAL_PACKAGE_NAMES",
    check: () => {
      const rows = tableRows(readmeSection("Optional features"));
      const named = rows.map((r) => /^`npm i -g (\S+)`$/.exec(r[1] ?? "")?.[1]);
      expect(named.every((n) => n !== undefined)).toBe(true);
      for (const n of named) expect(OPTIONAL_PACKAGE_NAMES).toContain(n);
      expect([...named].sort()).toEqual([...OPTIONAL_PACKAGES.map((p) => p.name)].sort());
      expect(README).toContain("PDF export needs `pdfkit`");
    },
  },
  {
    claim: "WorkOS sign-in is mentioned only as an optional package linking to configuration",
    doc: "README.md",
    source: "apps/daemon/src/oss/config.ts AVAILABLE_PROVIDERS includes workos",
    check: () => {
      expect(readRepoFile("apps/daemon/src/oss/config.ts")).toMatch(/AVAILABLE_PROVIDERS[^=]*=\s*\[[^\]]*"workos"/);
      const lines = README.split("\n").filter((l) => /workos/i.test(l));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("](docs/configuration.md)");
    },
  },
  {
    claim: "Commands table: every row is a CLI command, and every CLI command but help has a row",
    doc: "README.md",
    source: "apps/daemon/src/cli/command.ts CLI_COMMANDS",
    check: async () => {
      const names = await cliCommandNames();
      const rows = tableRows(readmeSection("Commands"));
      const listed = rows.map((r) => /^`draftmesh (\S+)`$/.exec(r[0] ?? "")?.[1]);
      expect(listed.every((n) => n !== undefined)).toBe(true);
      expect([...listed].sort()).toEqual(names.filter((n) => n !== "help").sort());
    },
  },
  {
    claim: "Build from source: `pnpm build:package` builds into apps/daemon/dist/",
    doc: "README.md",
    source: "package.json scripts.build:package, packageManager; apps/daemon/build.mjs output dir",
    check: () => {
      const pkg = JSON.parse(readRepoFile("package.json")) as { scripts: Record<string, string>; packageManager: string };
      expect(pkg.scripts["build:package"]).toBeDefined();
      expect(pkg.packageManager).toMatch(/^pnpm@10\./);
      expect(readRepoFile("apps/daemon/build.mjs")).toMatch(/dist/);
      expect(README).toContain("`apps/daemon/dist/`");
    },
  },
  {
    claim: "License: Apache-2.0",
    doc: "README.md",
    source: "LICENSE",
    check: () => {
      expect(README).toMatch(/^Apache-2\.0\./m);
      expect(readRepoFile("LICENSE")).toMatch(/Apache License\s+Version 2\.0/);
    },
  },
];

describe("README.md claims table", () => {
  for (const c of CLAIMS) {
    it(`${c.claim} (${c.doc} ← ${c.source})`, async () => {
      await c.check();
    });
  }
});

describe.each(DOCS)("generic checks: %s", (file, text) => {
  it("every DRAFTMESH_* variable it names is read by source", () => {
    const source = envVarsInSource();
    const unbacked = envVarsInDoc(text).filter((v) => !envVarBacked(v, source));
    expect(unbacked).toEqual([]);
  });

  it("every `draftmesh` invocation starts with a CLI command", async () => {
    const names = new Set([...(await cliCommandNames()), "--version", "--help"]);
    const bad = cliInvocationsInDoc(text).filter((argv) => argv.length > 0 && !names.has(argv[0]!));
    expect(bad).toEqual([]);
  });

  it("every relative link resolves from the doc's own directory", () => {
    const base = join(REPO_ROOT, dirname(file));
    const missing = relativeLinks(text).filter((target) => !existsSync(join(base, target)));
    expect(missing).toEqual([]);
  });

  it("holds no hosted identifier, and no address but support@", () => {
    expect(hostedIdentifierFindings(file, text)).toEqual([]);
    const domain = "draftmesh" + ".com";
    const addresses = [...text.matchAll(new RegExp(`[\\w.+-]+@${domain.replace(".", "\\.")}`, "gi"))].map((m) => m[0]);
    expect(addresses.filter((a) => a.toLowerCase() !== "support@" + domain)).toEqual([]);
  });

  it("names no hosted plan, billing or telemetry", () => {
    expect(text).not.toMatch(/\b(billing|pricing|hosted|telemetry|subscription)\b/i);
  });
});

describe("docs/README.md index", () => {
  it("indexes the three docs and the MCP agent example", () => {
    for (const target of ["configuration.md", "agents.md", "adapters.md", "../examples/mcp-agent/"]) {
      expect(DOCS_INDEX).toContain(`](${target})`);
    }
  });
});

describe("placeholder screenshot", () => {
  const svg = readFileSync(join(REPO_ROOT, SVG_PATH), "utf8");

  it("README embeds it", () => {
    expect(README).toContain(`![The DraftMesh editor (placeholder)](${SVG_PATH})`);
  });

  it("is well-formed XML with width and height", () => {
    const { window } = new JSDOM("");
    const doc = new window.DOMParser().parseFromString(svg, "image/svg+xml");
    expect(doc.getElementsByTagName("parsererror")).toHaveLength(0);
    const root = doc.documentElement;
    expect(root.localName).toBe("svg");
    expect(root.getAttribute("width")).toBe("1200");
    expect(root.getAttribute("height")).toBe("700");
    expect(root.textContent).toContain("Screenshot placeholder: the editor with a comment thread");
  });

  it("carries no script, external link or external font", () => {
    expect(svg).not.toMatch(/<script/i);
    expect(svg).not.toMatch(/href\s*=\s*["']?https?:/i);
    expect(svg).not.toMatch(/@import|url\(|<image|<foreignObject/i);
  });
});
