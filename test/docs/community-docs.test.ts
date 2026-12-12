// CONTRIBUTING.md, CODE_OF_CONDUCT.md and SECURITY.md: every command they name
// exists, every version they state matches its source, and every security
// scope note is backed by the code that enforces it.

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NODE_FLOOR } from "../../apps/daemon/publish-manifest.mjs";
import { REPO_ROOT, fencedBlocks, hostedIdentifierFindings, readRepoFile, relativeLinks } from "../helpers/doc-claims.js";

const CONTRIBUTING = readRepoFile("CONTRIBUTING.md");
const COC = readRepoFile("CODE_OF_CONDUCT.md");
const SECURITY = readRepoFile("SECURITY.md");
const rootPkg = JSON.parse(readRepoFile("package.json")) as {
  scripts: Record<string, string>;
  packageManager: string;
};

/** Command lines from shell fences and inline code spans. */
function commandLines(md: string): string[] {
  const out: string[] = [];
  for (const b of fencedBlocks(md)) {
    if (!["sh", "bash", "shell", "console"].includes(b.lang)) continue;
    for (const line of b.body.split("\n")) out.push(line.replace(/#.*$/, "").trim());
  }
  for (const m of md.matchAll(/`([^`\n]+)`/g)) out.push(m[1]!.trim());
  return out.filter((l) => l !== "");
}

/** Package name -> scripts, for every workspace package.json tracked in the repo. */
function workspaceScripts(): Map<string, Record<string, string>> {
  const files = execFileSync("git", ["ls-files", "*package.json"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split("\n")
    .filter((f) => f !== "" && !f.includes("node_modules") && !f.includes("/fixtures/"));
  const map = new Map<string, Record<string, string>>();
  for (const f of files) {
    const pkg = JSON.parse(readRepoFile(f)) as { name?: string; scripts?: Record<string, string> };
    if (pkg.name) map.set(pkg.name, pkg.scripts ?? {});
  }
  return map;
}

function trackedFile(rel: string): boolean {
  const out = execFileSync("git", ["ls-files", "--", rel], { cwd: REPO_ROOT, encoding: "utf8" });
  return out.trim() === rel;
}

describe("CONTRIBUTING.md commands", () => {
  const lines = commandLines(CONTRIBUTING);

  it("names only pnpm scripts that exist", () => {
    const pnpm = lines.filter((l) => /^pnpm\s/.test(l));
    expect(pnpm.length).toBeGreaterThan(0);
    const ws = workspaceScripts();
    for (const l of pnpm) {
      const argv = l.split(/\s+/).slice(1);
      if (argv[0] === "install") continue;
      if (argv[0] === "--filter") {
        const scripts = ws.get(argv[1]!);
        expect(scripts, `${l}: package ${argv[1]}`).toBeDefined();
        expect(Object.keys(scripts!), l).toContain(argv[2]);
        continue;
      }
      expect(Object.keys(rootPkg.scripts), l).toContain(argv[0]);
    }
  });

  it("names the scripts the brief requires", () => {
    for (const s of ["pnpm install", "pnpm dev:web", "pnpm test", "pnpm test:docker", "pnpm typecheck", "pnpm build:package"]) {
      expect(lines.some((l) => l === s || l.startsWith(`${s} `)), s).toBe(true);
    }
  });

  it("names only tracked node scripts", () => {
    const node = lines.flatMap((l) => [...l.matchAll(/\bnode\s+(scripts\/\S+\.mjs)/g)].map((m) => m[1]!));
    expect(node).toContain("scripts/npm-package-smoke.mjs");
    for (const f of node) expect(trackedFile(f), f).toBe(true);
  });

  it("states the Node floor and the pinned pnpm version", () => {
    const [major, minor] = NODE_FLOOR.split(".");
    const nodeClaims = [...CONTRIBUTING.matchAll(/Node\.js (\d+\.\d+) or later/g)].map((m) => m[1]);
    expect(nodeClaims).toEqual([`${major}.${minor}`]);
    const pinned = rootPkg.packageManager.replace(/^pnpm@/, "");
    const pnpmVersions = new Set([...CONTRIBUTING.matchAll(/pnpm@?\s?(\d+\.\d+\.\d+)/g)].map((m) => m[1]));
    expect([...pnpmVersions]).toEqual([pinned]);
  });

  it("names the Docker test convention and its helper", () => {
    expect(CONTRIBUTING).toContain(".docker.test.ts");
    expect(CONTRIBUTING).toContain("dockerAvailable()");
    expect(readRepoFile("test/helpers/docker.ts")).toMatch(/export (async )?function dockerAvailable/);
    expect(rootPkg.scripts["test:docker"]).toContain(".docker.test");
  });

  it("names VITEST_MAX_WORKERS only because vitest.config.ts honours it", () => {
    expect(CONTRIBUTING).toContain("VITEST_MAX_WORKERS");
    expect(readRepoFile("vitest.config.ts")).toContain("process.env.VITEST_MAX_WORKERS");
  });

  it("never tells contributors to publish", () => {
    const publish = lines.filter((l) => /\bnpm publish\b/.test(l));
    expect(publish).toEqual(["npm publish"]); // only the "never run `npm publish`" sentence
    expect(CONTRIBUTING).toContain("contributors never run `npm publish`");
  });

  it("states the Apache-2.0 inbound licence, as LICENSE does", () => {
    expect(CONTRIBUTING).toMatch(/Apache License 2\.0/);
    expect(readRepoFile("LICENSE")).toContain("Apache License");
    expect(readRepoFile("LICENSE")).toContain("5. Submission of Contributions");
  });
});

describe("CODE_OF_CONDUCT.md", () => {
  it("adopts Contributor Covenant 2.1 by reference with the support contact", () => {
    expect(COC).toContain("Contributor Covenant");
    expect(COC).toContain("2.1");
    expect(COC).toContain("https://www.contributor-covenant.org/version/2/1/code_of_conduct/");
    expect(COC).toContain("support@draftmesh.com");
  });

  it("is short, so the Covenant was not pasted", () => {
    expect(COC.split("\n").length).toBeLessThan(40);
  });
});

describe("SECURITY.md", () => {
  it("names support@ and no other draftmesh address", () => {
    expect(SECURITY).toContain("support@draftmesh.com");
    const addr = new RegExp("[A-Za-z0-9._%+-]+@" + "draftmesh" + "\\.com", "g");
    expect([...SECURITY.matchAll(addr)].map((m) => m[0]).filter((a) => a !== "support@draftmesh.com")).toEqual([]);
  });

  it("makes no hosted-service claim", () => {
    expect(SECURITY).not.toMatch(new RegExp("draftmesh" + "\\.com/|app\\." + "draftmesh", "i"));
    expect(SECURITY).not.toMatch(/hosted service/i);
  });

  it("asks for the version flag the CLI actually has", async () => {
    expect(SECURITY).toContain("`draftmesh --version`");
    const { VERSION_FLAGS } = await import("../../apps/daemon/src/cli/command.js");
    expect(VERSION_FLAGS).toContain("--version");
  });

  // Each scope note → the source that enforces it.
  const claims: Array<{ claim: RegExp; file: string; source: RegExp[] }> = [
    {
      claim: /`\/mcp` always needs a token/,
      file: "apps/daemon/src/oss/front-listener.ts",
      source: [/export const MCP_PATH = "\/mcp"/, /if \(pathname === MCP_PATH\) \{[\s\S]{0,200}hasDmApiBearer\(req\.headers\)/],
    },
    {
      claim: /Host and Origin allowlists/,
      file: "apps/daemon/src/oss/front-listener.ts",
      source: [/hostAllowed\(req\.headers\.host/, /originAllowedForPost\(req\.headers\.origin/],
    },
    {
      claim: /`none` sign-in provider is loopback-only/,
      file: "apps/daemon/src/oss/config.ts",
      source: [/is not a loopback address and auth\.provider none has no sign-in/],
    },
    {
      claim: /setup link stays on the server/,
      file: "apps/server/src/auth/providers/builtin.ts",
      source: [/ctx\.log\("DraftMesh has no owner yet\. Open this link/, /ctx\.log\(url\)/],
    },
    {
      claim: /stored hashed[\s\S]{0,200}SHA-256 hash/,
      file: "apps/server/src/auth/session-token.ts",
      source: [/export function hashSessionToken[\s\S]{0,80}createHash\("sha256"\)/],
    },
    {
      claim: /stored hashed/,
      file: "apps/daemon/src/oss/bearer-auth.ts",
      source: [/meta\.tokens\.getByHash\(hashSessionToken\(raw\)\)/],
    },
    {
      claim: /stored hashed/,
      file: "apps/daemon/src/oss/instance-admin.ts",
      source: [/tokenHash: hashSessionToken\(/],
    },
    {
      claim: /configuration loader refuses it/,
      file: "apps/daemon/src/oss/config.ts",
      source: [/if \(!isLoopbackHost\(bind\)\) \{\s*if \(provider === "none"\) \{\s*throw new ConfigError/],
    },
  ];

  for (const c of claims) {
    it(`claim ${c.claim.source} is backed by ${c.file}`, () => {
      expect(SECURITY).toMatch(c.claim);
      const src = readRepoFile(c.file);
      for (const re of c.source) expect(src, re.source).toMatch(re);
    });
  }
});

describe("all three community docs", () => {
  const docs: Array<[string, string]> = [
    ["CONTRIBUTING.md", CONTRIBUTING],
    ["CODE_OF_CONDUCT.md", COC],
    ["SECURITY.md", SECURITY],
  ];

  for (const [file, text] of docs) {
    it(`${file} has no hosted identifiers`, () => {
      expect(hostedIdentifierFindings(file, text)).toEqual([]);
    });

    it(`${file} has only resolving relative links`, () => {
      for (const link of relativeLinks(text)) expect(existsSync(join(REPO_ROOT, link)), link).toBe(true);
    });
  }

  it("CONTRIBUTING and CODE_OF_CONDUCT name no draftmesh hostname", () => {
    const host = new RegExp("(^|[^@\\w.])([a-z0-9-]+\\.)*" + "draftmesh" + "\\.com", "i");
    for (const [file, text] of docs.slice(0, 2)) expect(text, file).not.toMatch(host);
  });
});
