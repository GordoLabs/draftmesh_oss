// The contributor guide (AGENTS.md) and its thin pointer (CLAUDE.md), held to HEAD (Phase 7,
// unit contrib-guide): no internal process left in them, every command runnable, every
// backticked repo file present, every DRAFTMESH_* variable read by source, every relative link
// resolvable, no hosted identifier. Docker-free.
//
// Forbidden literals that the hygiene scanner also guards are built by concatenation so this file
// never carries them itself (p7-interfaces §0 rule 6).

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publishedManifest } from "../../apps/daemon/publish-manifest.mjs";
import { peerDependencyRanges } from "../../apps/daemon/optional-packages.mjs";
import { packageViolations } from "../../scripts/npm-package-smoke.mjs";
import {
  REPO_ROOT,
  envVarBacked,
  envVarsInDoc,
  envVarsInSource,
  fencedBlocks,
  hostedIdentifierFindings,
  readRepoFile,
  relativeLinks,
} from "../helpers/doc-claims.js";

const AGENTS = readRepoFile("AGENTS.md");
const CLAUDE = readRepoFile("CLAUDE.md");
const DOCS: ReadonlyArray<readonly [string, string]> = [
  ["AGENTS.md", AGENTS],
  ["CLAUDE.md", CLAUDE],
];

/** Internal process, hosted-era and private names that must not reach outside contributors. */
const REMOVED: readonly string[] = [
  "backlog-priorities",
  "ranking page",
  "founder",
  "hosted-only",
  "ADR-040",
  "DraftMesh Docs",
  "01M0" + "3351",
  "dm-workflow",
  "Fable",
  "Sonnet",
  "Haiku",
  "workflow script",
  "cloud-main",
  "composeCloudHost",
  "Digital" + "Ocean",
  "Gordo" + "Labs",
  "draftmesh" + "_storage",
];

const SHELL_LANGS = new Set(["sh", "bash", "shell", "console", "zsh"]);
const PNPM_BUILTINS = new Set(["install", "i", "add", "exec", "dlx"]);
const FILE_EXT = /\.(ts|tsx|mjs|md|json|yml)$/;
/** Backticked paths that are templates, not files. */
const IGNORE: readonly string[] = [];

interface PkgJson {
  name?: string;
  scripts?: Record<string, string>;
}

function workspaceScripts(): Map<string, Record<string, string>> {
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "--", ":(glob)**/package.json"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .filter((f) => f !== "" && !f.includes("node_modules") && !f.includes("/fixtures/") && !f.startsWith("examples/"));
  const out = new Map<string, Record<string, string>>();
  for (const f of files) {
    if (!existsSync(join(REPO_ROOT, f))) continue;
    const pkg = JSON.parse(readRepoFile(f)) as PkgJson;
    if (pkg.name !== undefined) out.set(pkg.name, pkg.scripts ?? {});
  }
  return out;
}

const ROOT_SCRIPTS = (JSON.parse(readRepoFile("package.json")) as PkgJson).scripts ?? {};
const WS_SCRIPTS = workspaceScripts();

/** Command lines (comments stripped) in the shell fences of a doc. */
function shellLines(md: string): string[] {
  return fencedBlocks(md)
    .filter((b) => SHELL_LANGS.has(b.lang))
    .flatMap((b) => b.body.split("\n"))
    .map((l) => l.replace(/\s+#.*$/, "").replace(/^\s*\$\s*/, "").trim())
    .filter((l) => l !== "" && !l.startsWith("#"));
}

/** Problems with one command line, or [] when it is real. */
export function commandProblems(line: string): string[] {
  const argv = line.split(/\s+/);
  const [cmd, ...rest] = argv;
  if (cmd === "pnpm") {
    if (rest[0] === "--filter") {
      const scripts = WS_SCRIPTS.get(rest[1] ?? "");
      if (scripts === undefined) return [`${line}: no workspace package ${rest[1]}`];
      return rest[2] !== undefined && rest[2] in scripts ? [] : [`${line}: ${rest[1]} has no script ${rest[2]}`];
    }
    const script = rest[0] ?? "";
    if (PNPM_BUILTINS.has(script)) return [];
    return script in ROOT_SCRIPTS ? [] : [`${line}: no root script ${script}`];
  }
  if (cmd === "npx" && rest[0] === "vitest" && rest[1] === "run") {
    return rest
      .slice(2)
      .filter((a) => !a.startsWith("-") && !a.includes("<") && !a.startsWith("'"))
      .filter((p) => !existsSync(join(REPO_ROOT, p)))
      .map((p) => `${line}: no path ${p}`);
  }
  if (cmd === "node" && rest[0] !== undefined && /\.m?js$/.test(rest[0])) {
    const tracked = execFileSync("git", ["ls-files", "--", rest[0]], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
    return tracked === rest[0] ? [] : [`${line}: ${rest[0]} is not tracked`];
  }
  return [`${line}: unrecognised command`];
}

/** Backticked repo paths that look like files (contain `/` and a known extension), outside fences. */
export function fileRefs(md: string): string[] {
  const lines = md.split("\n");
  for (const b of fencedBlocks(md)) {
    const bodyLines = b.body === "" ? 0 : b.body.split("\n").length;
    for (let k = b.line - 1; k <= b.line + bodyLines && k < lines.length; k += 1) lines[k] = "";
  }
  const out = new Set<string>();
  for (const m of lines.join("\n").matchAll(/`([^`\s]+)`/g)) {
    const ref = m[1]!;
    if (!ref.includes("/") || !FILE_EXT.test(ref)) continue;
    if (ref.includes("<") || ref.includes("*") || ref.includes("://") || IGNORE.includes(ref)) continue;
    out.add(ref);
  }
  return [...out];
}

describe("contributor guide: removed internal content", () => {
  for (const [name, text] of DOCS) {
    it(`${name} carries none of the removed terms`, () => {
      const lower = text.toLowerCase();
      expect(REMOVED.filter((t) => lower.includes(t.toLowerCase())), name).toEqual([]);
    });
  }
});

describe("contributor guide: commands", () => {
  it("every command in a shell fence is real", () => {
    const lines = DOCS.flatMap(([, t]) => shellLines(t));
    expect(lines.length).toBeGreaterThan(5);
    expect(lines.flatMap(commandProblems)).toEqual([]);
  });

  it("names the commands the brief requires", () => {
    const lines = shellLines(AGENTS);
    for (const c of ["pnpm install", "pnpm dev:web", "pnpm test", "pnpm test:docker", "pnpm typecheck", "pnpm build:package"]) {
      expect(lines, c).toContain(c);
    }
    expect(lines.some((l) => l.startsWith("node scripts/npm-package-smoke.mjs"))).toBe(true);
  });

  it("the checker refuses commands that do not exist", () => {
    expect(commandProblems("pnpm no-such-script")).not.toEqual([]);
    expect(commandProblems("pnpm --filter @draftmesh/web no-such-script")).not.toEqual([]);
    expect(commandProblems("npx vitest run test/no/such.test.ts")).not.toEqual([]);
    expect(commandProblems("node scripts/no-such.mjs")).not.toEqual([]);
    expect(commandProblems("npx vitest run <files>")).toEqual([]);
  });
});

describe("contributor guide: file references", () => {
  for (const [name, text] of DOCS) {
    it(`every backticked repo file in ${name} exists at HEAD`, () => {
      const refs = fileRefs(text);
      if (name === "AGENTS.md") expect(refs.length).toBeGreaterThan(30);
      expect(refs.filter((r) => !existsSync(join(REPO_ROOT, r)))).toEqual([]);
    });
  }

  it("the checker sees a missing file", () => {
    expect(fileRefs("see `apps/daemon/src/no-such-file.ts` and `x`")).toEqual(["apps/daemon/src/no-such-file.ts"]);
    expect(fileRefs("```sh\nnode `scripts/x.mjs`\n```\n")).toEqual([]);
  });
});

describe("contributor guide: identifiers and links", () => {
  it("every DRAFTMESH_* variable is read by source", () => {
    const source = envVarsInSource();
    const vars = DOCS.flatMap(([, t]) => envVarsInDoc(t));
    expect(vars.length).toBeGreaterThan(0);
    expect(vars.filter((v) => !envVarBacked(v, source))).toEqual([]);
  });

  it("CLAUDE.md includes AGENTS.md and stays thin", () => {
    expect(CLAUDE.split("\n")[0]).toBe("@AGENTS.md");
    expect(CLAUDE.trim().split("\n").length).toBeLessThanOrEqual(8);
  });

  it("AGENTS.md has the seven sections, within the target length", () => {
    const headings = [...AGENTS.matchAll(/^## \d\. (.+)$/gm)].map((m) => m[1]);
    expect(headings).toEqual([
      "What this repo is",
      "Commands",
      "Scoped tests",
      "Module conventions",
      "Architecture",
      "Known gotchas",
      "Contributing",
    ]);
    const n = AGENTS.split("\n").length;
    expect(n).toBeGreaterThanOrEqual(250);
    expect(n).toBeLessThanOrEqual(450);
  });

  it("the four packaging gotchas are present", () => {
    expect(AGENTS).toMatch(/quiet-sqlite-warning\.ts` is the first import/);
    expect(AGENTS).toContain("sqliteWarningFilter()");
    expect(AGENTS).toMatch(/esbuild hoists external imports/);
    expect(AGENTS).toContain("`checkPackageGraph`");
    expect(AGENTS).toMatch(/`workspaces` in the config is a mapping, not a list/);
    expect(AGENTS).toMatch(/`\.draftmesh\/` under a folder store holds server state/);
  });

  for (const [name, text] of DOCS) {
    it(`relative links in ${name} resolve`, () => {
      const links = relativeLinks(text);
      if (name === "AGENTS.md") expect(links).toEqual(expect.arrayContaining(["CONTRIBUTING.md", "SECURITY.md", "docs/README.md"]));
      expect(links.filter((l) => !existsSync(join(REPO_ROOT, l)))).toEqual([]);
    });

    it(`${name} has no hosted identifiers`, () => {
      expect(hostedIdentifierFindings(name, text)).toEqual([]);
    });
  }
});

// CONTRIBUTING §4 and AGENTS.md give the smoke command for a package built locally. A local build
// stamps apps/daemon/package.json's version unchanged (a stable X.Y.Z; only the release workflow's
// set-version writes a dev version) and records gitHead only from a clean tree. The documented
// flags must pass the smoke's manifest checks for exactly that build, or a contributor following
// the doc gets a failing smoke on an unchanged checkout.
describe("the documented package smoke command matches a local build", () => {
  const localVersion = (JSON.parse(readRepoFile("apps/daemon/package.json")) as { version: string }).version;
  const manifest: Record<string, unknown> = {
    ...publishedManifest({ version: localVersion, files: [], peer: peerDependencyRanges(REPO_ROOT) }),
  };
  const MANIFEST_PROBLEM = /^(package\.json (version|gitHead)|version |dev version )/;

  for (const [name, text] of [["CONTRIBUTING.md", readRepoFile("CONTRIBUTING.md")], ["AGENTS.md", AGENTS]] as const) {
    it(`${name}: its npm-package-smoke flags accept the local build's manifest`, () => {
      const line = text.split("\n").find((l) => l.startsWith("node scripts/npm-package-smoke.mjs"));
      expect(line, "a smoke command line").toBeDefined();
      const flag = (f: string): string | undefined => {
        const m = new RegExp(`${f} (\\S+)`).exec(line!);
        return m?.[1];
      };
      const version = flag("--version")!.replace("<version>", localVersion);
      const commit = flag("--commit");
      // A placeholder commit cannot be checked; the dirty-tree build carries no gitHead at all.
      expect(commit, "--commit belongs in prose (clean tree only), not the default command").toBeUndefined();
      const problems = packageViolations({ files: [], tarballBytes: 0, version, manifest, channel: flag("--channel") });
      expect(problems.filter((p: string) => MANIFEST_PROBLEM.test(p))).toEqual([]);
    });
  }
});
