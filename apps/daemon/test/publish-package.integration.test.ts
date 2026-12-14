// The published `draftmesh` package, as `node build.mjs` emits it (the command
// `pnpm --filter @draftmesh/daemon build` runs), not a function imported out
// of the build (p7-interfaces §2). Docker-free.
//
// The build goes into a scratch directory (DRAFTMESH_BUILD_OUT_DIR), never
// into apps/daemon/dist: that directory is the publish artifact, and a test
// suite must neither create a package there nobody meant to publish nor delete
// one somebody is about to. The web bundle is a fixture
// (DRAFTMESH_BUILD_WEB_DIR): the build copies whatever apps/web/dist holds,
// minus source maps and bundle-audit.json, and never runs vite itself.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_FILE_PATTERN, findUnsafePackageLoad, lightCliViolations } from "../bundle-options.mjs";
import { NODE_FLOOR, publishedManifest, publishedReadme } from "../publish-manifest.mjs";
import { peerDependencyRanges } from "../optional-packages.mjs";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(packageRoot, "..", "..");
const COMMIT = "1234567890abcdef1234567890abcdef12345678";
const FILES = ["bin/", "draftmesh-cli*.mjs", "block-table-worker.mjs", "fonts/", "web/", "README.md", "LICENSE", "NOTICE"];
const DEJAVU = ["DejaVuSans-Bold.ttf", "DejaVuSans-BoldOblique.ttf", "DejaVuSans-Oblique.ttf", "DejaVuSans.ttf", "DejaVuSansMono.ttf"];

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function exec(file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }): Promise<Run> {
  return new Promise((resolve) => {
    execFile(file, args, opts, (err, stdout, stderr) => {
      resolve({
        code: err === null ? 0 : typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1,
        stdout,
        stderr,
      });
    });
  });
}

let scratch: string;
let distDir: string;
let webDir: string;
let build: Run;

function runBuild(env: Record<string, string>): Promise<Run> {
  const base = { ...process.env };
  for (const key of ["DRAFTMESH_BUILD_OUT_DIR", "DRAFTMESH_BUILD_WEB_DIR", "DRAFTMESH_BUILD_COMMIT"]) delete base[key];
  return exec(process.execPath, ["build.mjs"], { cwd: packageRoot, env: { ...base, ...env } });
}

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const entry of await fs.readdir(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(relative(dir, full).replaceAll("\\", "/"));
    }
  };
  await walk(dir);
  return out.sort();
}

const readDist = (name: string): Promise<string> => fs.readFile(join(distDir, name), "utf8");

beforeAll(async () => {
  scratch = await fs.mkdtemp(join(os.tmpdir(), "draftmesh-pkg-build-"));
  distDir = join(scratch, "dist");
  webDir = join(scratch, "web-fixture");
  await fs.mkdir(join(webDir, "assets"), { recursive: true });
  await fs.writeFile(join(webDir, "index.html"), "<!doctype html><title>DraftMesh</title>\n");
  await fs.writeFile(join(webDir, "assets", "app.js"), "console.log(1);\n//# sourceMappingURL=app.js.map\n");
  await fs.writeFile(join(webDir, "assets", "app.js.map"), "{}\n");
  await fs.writeFile(join(webDir, "bundle-audit.json"), "{}\n");
  build = await runBuild({ DRAFTMESH_BUILD_OUT_DIR: distDir, DRAFTMESH_BUILD_WEB_DIR: webDir, DRAFTMESH_BUILD_COMMIT: COMMIT });
}, 240_000);

afterAll(async () => {
  if (scratch !== undefined) await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("the published draftmesh package (p7-interfaces §2)", () => {
  it("builds cleanly", () => {
    expect({ code: build.code, stderr: build.stderr }).toEqual({ code: 0, stderr: "" });
    expect(build.stdout).toMatch(/draftmesh \S+: \d+ files, [\d.]+ KiB unpacked/u);
  });

  it("emits exactly the §2 layout", async () => {
    const top = (await fs.readdir(distDir)).sort();
    expect(top).toContain("draftmesh-cli.mjs");
    expect(top.filter((name) => !CLI_FILE_PATTERN.test(name))).toEqual(
      ["LICENSE", "NOTICE", "README.md", "bin", "block-table-worker.mjs", "fonts", "package.json", "web"].sort()
    );
    expect(top.filter((name) => CLI_FILE_PATTERN.test(name)).length).toBeGreaterThan(1);
    expect(await fs.readdir(join(distDir, "bin"))).toEqual(["draftmesh.js"]);
  });

  it("copies the web bundle without source maps or bundle-audit.json", async () => {
    expect(await listFiles(join(distDir, "web"))).toEqual(["assets/app.js", "index.html"]);
  });

  it("ships the DejaVu fonts and their licence beside the chunks, and the block-table worker", async () => {
    const fonts = await fs.readdir(join(distDir, "fonts"));
    for (const name of [...DEJAVU, "LICENSE"]) expect(fonts, name).toContain(name);
    expect((await fs.stat(join(distDir, "block-table-worker.mjs"))).isFile()).toBe(true);
  });

  it("copies the root LICENSE and NOTICE", async () => {
    for (const name of ["LICENSE", "NOTICE"]) {
      expect(await readDist(name), name).toBe(await fs.readFile(join(repoRoot, name), "utf8"));
    }
  });

  it("ships the root README with its relative links absolute to the repository at the build commit", async () => {
    const readme = await readDist("README.md");
    expect(readme).toBe(publishedReadme(await fs.readFile(join(repoRoot, "README.md"), "utf8"), { ref: COMMIT }));
    expect(readme).toContain(`https://github.com/GordoLabs/draftmesh_oss/blob/${COMMIT}/docs/configuration.md`);
    expect(readme).not.toMatch(/\]\((?:\.\/)?(?:docs|examples)\//u);
  });

  it("writes publishedManifest() for this build", async () => {
    const workspace = JSON.parse(await fs.readFile(join(packageRoot, "package.json"), "utf8")) as { version: string };
    expect(JSON.parse(await readDist("package.json"))).toEqual(
      publishedManifest({ version: workspace.version, files: FILES, gitHead: COMMIT, peer: peerDependencyRanges(repoRoot) })
    );
  });

  it("ships an executable bin: floor gate, sqlite filter, compile cache, then the CLI", async () => {
    const binPath = join(distDir, "bin", "draftmesh.js");
    expect((await fs.stat(binPath)).mode & 0o111).toBe(0o111);
    const bin = await fs.readFile(binPath, "utf8");
    expect(bin.startsWith("#!/usr/bin/env node\n")).toBe(true);
    const [major, minor] = NODE_FLOOR.split(".");
    const gate = bin.indexOf(`DraftMesh needs Node.js ${major}.${minor} or newer`);
    const filter = bin.indexOf('Symbol.for("draftmesh.quietSqliteWarning")');
    const cache = bin.indexOf("module.enableCompileCache?.()");
    const load = bin.indexOf('await import("../draftmesh-cli.mjs");');
    expect(gate).toBeGreaterThan(0);
    expect(filter).toBeGreaterThan(gate);
    expect(bin).toMatch(/ExperimentalWarning.*sqlite/su);
    expect(cache).toBeGreaterThan(filter);
    expect(load).toBeGreaterThan(cache);
    const names = (await fs.readdir(distDir)).filter((name) => CLI_FILE_PATTERN.test(name));
    const cliFiles = await Promise.all(names.map(async (name) => ({ name, text: await readDist(name) })));
    expect(lightCliViolations(cliFiles, bin)).toEqual([]);
  });

  it("carries no source map and no sourceMappingURL, and no package-relative load (#613, #1137)", async () => {
    const all = await listFiles(distDir);
    expect(all.filter((name) => name.endsWith(".map"))).toEqual([]);
    for (const name of all.filter((n) => n.endsWith(".mjs") || n.endsWith(".js"))) {
      if (name.startsWith("web/")) continue;
      const text = await readDist(name);
      expect(text, name).not.toContain("sourceMappingURL");
      expect(findUnsafePackageLoad(text), name).toBeNull();
    }
  });

  it(
    "runs under plain node: --version, --help (start, init, agent) and login --help",
    async () => {
      const env: NodeJS.ProcessEnv = { ...process.env, DRAFTMESH_STATE_DIR: join(scratch, "state"), HOME: scratch };
      delete env["DRAFTMESH_API_TOKEN"];
      delete env["DRAFTMESH_API_ORIGIN"];
      const bin = join(distDir, "bin", "draftmesh.js");
      const run = (args: string[]) => exec(process.execPath, [bin, ...args], { cwd: scratch, env });

      const { version } = JSON.parse(await readDist("package.json")) as { version: string };
      const reported = await run(["--version"]);
      expect({ code: reported.code, stderr: reported.stderr }).toEqual({ code: 0, stderr: "" });
      expect(reported.stdout.trim()).toBe(version);

      const help = await run(["--help"]);
      expect({ code: help.code, stderr: help.stderr }).toEqual({ code: 0, stderr: "" });
      for (const name of ["start", "init", "agent"]) {
        expect(help.stdout).toMatch(new RegExp(`^  ${name}\\b`, "mu"));
      }

      const login = await run(["login", "--help"]);
      expect({ code: login.code, stderr: login.stderr }).toEqual({ code: 0, stderr: "" });
      expect(login.stdout).toContain("Usage: draftmesh login");
    },
    60_000
  );
});

describe("build refusals", () => {
  it("refuses a web directory without index.html, naming the command that builds it", async () => {
    const empty = join(scratch, "no-web");
    await fs.mkdir(empty, { recursive: true });
    const out = join(scratch, "refused-web");
    const run = await runBuild({ DRAFTMESH_BUILD_OUT_DIR: out, DRAFTMESH_BUILD_WEB_DIR: empty, DRAFTMESH_BUILD_COMMIT: COMMIT });
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain(`Web bundle missing at ${empty}: run pnpm --filter @draftmesh/web build (or pnpm build:package)`);
    await expect(fs.access(out)).rejects.toThrow();
  }, 60_000);

  it("refuses to empty / even when the override names it", async () => {
    const run = await runBuild({ DRAFTMESH_BUILD_OUT_DIR: "/", DRAFTMESH_BUILD_WEB_DIR: webDir, DRAFTMESH_BUILD_COMMIT: COMMIT });
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("refusing to empty /");
  }, 60_000);
});
