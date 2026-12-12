import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { exitCodeFor, parseStartArgs, runStartCli, START_USAGE } from "../../src/oss/start.js";
import { ConfigError } from "../../src/oss/types.js";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "dm-start-flags-"));
});
afterEach(async () => {
  await rm(cwd, { recursive: true, force: true });
});

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { log: (l: string) => out.push(l), error: (l: string) => err.push(l), cwd, env: {} } };
}

describe("draftmesh start --port", () => {
  it("parses --port and --port=", () => {
    expect(parseStartArgs(["--port", "4500"])).toEqual({ ok: true, port: 4500 });
    expect(parseStartArgs(["--port=0", "--config", "x.yml"])).toEqual({ ok: true, port: 0, configPath: "x.yml" });
    expect(parseStartArgs([])).toEqual({ ok: true });
    expect(parseStartArgs(["--port"]).ok).toBe(false);
    expect(parseStartArgs(["--port", "-1"]).ok).toBe(false);
    expect(parseStartArgs(["--port", "4.5"]).ok).toBe(false);
  });

  it.each([["nope"], ["70000"]])("refuses --port %s with usage and exit 2", async (value) => {
    const c = io();
    expect(await runStartCli(["--port", value], c.io)).toBe(2);
    expect(c.err).toContain(START_USAGE);
    expect(START_USAGE).toContain("--port");
  });

  it("--port 0 wins over DRAFTMESH_PORT and listens on a free port", async () => {
    const c = io();
    let stop: () => void = () => {};
    let running: (line: string) => void = () => {};
    const sawRunning = new Promise<string>((resolve) => (running = resolve));
    const code = runStartCli(["--port", "0"], {
      ...c.io,
      env: { DRAFTMESH_PORT: "4400" },
      log: (line) => {
        c.out.push(line);
        if (line.startsWith("DraftMesh is running at ")) running(line);
      },
      waitForStop: () => new Promise<void>((resolve) => (stop = resolve)),
    });
    const line = await Promise.race([sawRunning, code.then((n) => `exited ${n}: ${c.err.join("\n")}`)]);
    const origin = new URL(line.slice("DraftMesh is running at ".length).trim());
    expect(origin.port).not.toBe("4400");
    expect(Number(origin.port)).toBeGreaterThan(0);
    stop();
    expect(await code).toBe(0);
  }, 60_000);
});

describe("exitCodeFor", () => {
  it("is 2 for a missing optional package and the operator errors, 1 otherwise", () => {
    expect(exitCodeFor(Object.assign(new Error("x"), { code: "optional_module_missing" }))).toBe(2);
    expect(exitCodeFor(new ConfigError("bad"))).toBe(2);
    expect(exitCodeFor(new Error("boom"))).toBe(1);
    expect(exitCodeFor("string")).toBe(1);
    expect(exitCodeFor(null)).toBe(1);
  });
});
