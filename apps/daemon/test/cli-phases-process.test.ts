// #1011: DRAFTMESH_CLI_PHASES=1 prints one per-phase timing line to stderr as
// the CLI exits (scripts/harness-bench.mjs reads it); unset, nothing changes.
import * as os from "node:os";
import * as path from "node:path";
import * as fsPromises from "node:fs/promises";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DAEMON_VERSION } from "../src/host/version.js";
import { CLI_PHASES_PREFIX } from "../src/cli/phases.js";

const CLI_MAIN = fileURLToPath(new URL("../src/cli-main.ts", import.meta.url));

function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, ["--import", "tsx", CLI_MAIN, ...args], { env, timeout: 20_000 }, (error, stdout, stderr) => {
      const raw = error === null ? 0 : (error as { code?: unknown }).code;
      resolve({ code: typeof raw === "number" ? raw : -1, stdout, stderr });
    });
  });
}

describe("DRAFTMESH_CLI_PHASES (#1011)", () => {
  it("prints the phase line on stderr only when asked, leaving stdout alone", async () => {
    const stateDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "draftmesh-phases-"));
    try {
      const base: NodeJS.ProcessEnv = { ...process.env, DRAFTMESH_STATE_DIR: stateDir };
      delete base["DRAFTMESH_CLI_PHASES"];
      const plain = await runCli(["--version"], base);
      expect(plain.code).toBe(0);
      expect(plain.stdout.trim()).toBe(DAEMON_VERSION);
      expect(plain.stderr).not.toContain(CLI_PHASES_PREFIX.trim());

      const timed = await runCli(["--version"], { ...base, DRAFTMESH_CLI_PHASES: "1" });
      expect(timed.code).toBe(0);
      expect(timed.stdout.trim()).toBe(DAEMON_VERSION);
      const line = timed.stderr.split("\n").find((candidate) => candidate.startsWith(CLI_PHASES_PREFIX));
      expect(line).toBeDefined();
      const marks = JSON.parse(line!.slice(CLI_PHASES_PREFIX.length)) as Record<string, number>;
      expect(Object.keys(marks)).toEqual(["entry", "exit"]);
      expect(marks["entry"]).toBeGreaterThan(0);
      expect(marks["exit"]).toBeGreaterThanOrEqual(marks["entry"]!);
    } finally {
      await fsPromises.rm(stateDir, { recursive: true, force: true });
    }
  }, 45_000);
});
