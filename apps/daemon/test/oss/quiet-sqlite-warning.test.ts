// `draftmesh start` must not open with node:sqlite's ExperimentalWarning (Node < 25.7 prints one
// when node:sqlite loads). The filter has to be installed before node:sqlite is linked, which only
// a real process shows: spawn the entry points, wait for the running line, SIGINT, read stderr.
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isSqliteExperimentalWarning } from "../../src/oss/quiet-sqlite-warning.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const TSX = path.join(REPO, "node_modules", ".bin", "tsx");
const MAIN = path.join(REPO, "apps", "daemon", "src", "oss", "main.ts");
const CLI = path.join(REPO, "apps", "daemon", "src", "cli-main.ts");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function bootAndStop(args: string[]): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-quiet-"));
  dirs.push(cwd);
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, args, {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? os.homedir(), DRAFTMESH_PORT: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let signalled = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`no running line within 30s.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (!signalled && /DraftMesh is running at http:\/\/127\.0\.0\.1:\d+/.test(stdout)) {
        signalled = true;
        child.kill("SIGINT");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

describe("quiet-sqlite-warning", () => {
  it("matches only the SQLite ExperimentalWarning", () => {
    expect(isSqliteExperimentalWarning("SQLite is an experimental feature", "ExperimentalWarning")).toBe(true);
    expect(isSqliteExperimentalWarning("SQLite is an experimental feature", { type: "ExperimentalWarning" })).toBe(true);
    const err = new Error("SQLite is an experimental feature");
    err.name = "ExperimentalWarning";
    expect(isSqliteExperimentalWarning(err)).toBe(true);
    expect(isSqliteExperimentalWarning("WASI is an experimental feature", "ExperimentalWarning")).toBe(false);
    expect(isSqliteExperimentalWarning("SQLite thing", "DeprecationWarning")).toBe(false);
  });

  it("control: on this Node, loading node:sqlite unfiltered does warn (else the next cases prove nothing)", () => {
    const r = spawnSync(process.execPath, ["-e", "require('node:sqlite')"], { encoding: "utf8" });
    const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
    const warns = major < 25 || (major === 25 && minor < 7);
    if (warns) expect(r.stderr).toMatch(/ExperimentalWarning: SQLite/);
  });

  it("tsx apps/daemon/src/oss/main.ts boots, prints the running line, and stops on SIGINT with no warning", async () => {
    const r = await bootAndStop([MAIN]);
    expect(r.stdout).toMatch(/DraftMesh is running at http:\/\/127\.0\.0\.1:\d+/);
    expect(r.stderr).not.toMatch(/ExperimentalWarning/);
    expect(r.code).toBe(0);
  }, 45_000);

  it("the CLI's `start` subcommand does the same", async () => {
    const r = await bootAndStop([CLI, "start"]);
    expect(r.stdout).toMatch(/DraftMesh is running at http:\/\/127\.0\.0\.1:\d+/);
    expect(r.stderr).not.toMatch(/ExperimentalWarning/);
    expect(r.code).toBe(0);
  }, 45_000);
});
