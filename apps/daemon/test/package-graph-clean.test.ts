// Phase 7 (p7-interfaces §4, §5): the published bundle is clean and its
// optional packages are truly optional. Docker-free.
//
// 1. The package graph check finds nothing: no optional package on the static
//    path of the CLI or a command, the CLI entry light, every external known.
// 2. Run from a temp dir with no node_modules above it (so NO optional package
//    resolves), `draftmesh start` boots and serves documents, PDF export answers
//    501 naming pdfkit, and an s3:// or postgres:// store refuses to start with
//    the install hint.

import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { HOST_INPUT_PATTERN, checkPackageGraph, formatViolation } from "../bundle-graph.mjs";
import { bundlePackage, type PackageBundleResult } from "../package-bundle.mjs";
import { OPTIONAL_PACKAGE_NAMES } from "../optional-packages.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const VERSION = "0.0.0-lazy";
const BOOT_TIMEOUT_MS = 30_000;

let root: string;
let outdir: string;
let bundle: PackageBundleResult;
const children: ChildProcess[] = [];
const dirs: string[] = [];

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "dm-pkg-lazy-"));
  outdir = path.join(root, "pkg");
  bundle = await bundlePackage({ outdir, version: VERSION, commit: null });
}, 180_000);

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    }
  }
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

afterAll(async () => {
  if (root !== undefined) await fs.rm(root, { recursive: true, force: true });
});

async function emptyDir(name: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `dm-pkg-lazy-${name}-`));
  dirs.push(dir);
  return dir;
}

interface Run {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<number | null>;
}

function runCli(args: string[], cwd: string, home: string): Run {
  const child = spawn(process.execPath, [path.join(outdir, "draftmesh-cli.mjs"), ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: home, DRAFTMESH_PORT: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout!.on("data", (b: Buffer) => (out += b.toString("utf8")));
  child.stderr!.on("data", (b: Buffer) => (err += b.toString("utf8")));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, stdout: () => out, stderr: () => err, exited };
}

async function waitFor<T>(what: string, run: Run, probe: () => T | null): Promise<T> {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    const v = probe();
    if (v !== null) return v;
    if (run.child.exitCode !== null) {
      throw new Error(`${what}: exited ${run.child.exitCode}\nstdout:\n${run.stdout()}\nstderr:\n${run.stderr()}`);
    }
    if (Date.now() > deadline) throw new Error(`${what}: timed out\nstdout:\n${run.stdout()}\nstderr:\n${run.stderr()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function request(
  origin: string,
  method: string,
  urlPath: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
  const u = new URL(urlPath, origin);
  const payload = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        method,
        path: u.pathname + u.search,
        headers: {
          host: u.host,
          origin,
          ...(opts.token !== undefined ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(payload !== undefined
            ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) }
            : {}),
          ...opts.headers,
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c: Buffer) => (body += c.toString("utf8")));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe("the published bundle", () => {
  it("passes the package graph check", () => {
    const violations = checkPackageGraph(bundle.metafile, {
      cliEntry: bundle.cliEntry,
      commandChunks: bundle.commandChunks,
      optional: OPTIONAL_PACKAGE_NAMES,
      hostInputPattern: HOST_INPUT_PATTERN,
      absWorkingDir: REPO_ROOT,
    });
    expect(violations.map(formatViolation).join("\n\n")).toBe("");
    expect(violations).toEqual([]);
  });

  it("runs with no optional package installed: boots, serves documents, PDF export answers 501", async () => {
    // Nothing above the bundle may resolve a package.
    expect(outdir.includes(`${path.sep}node_modules${path.sep}`)).toBe(false);
    const cwd = await emptyDir("start");
    const home = await emptyDir("home");
    const run = runCli(["start"], cwd, home);
    const origin = await waitFor("start", run, () => {
      const m = /DraftMesh is running at (http:\/\/127\.0\.0\.1:\d+)/.exec(run.stdout());
      return m ? m[1]! : null;
    });

    const health = await request(origin, "GET", "/v1/health");
    expect(health.status, health.body).toBe(200);

    const discovery = await request(origin, "GET", "/__draftmesh/discovery", { headers: { "sec-fetch-site": "same-origin" } });
    expect(discovery.status, discovery.body).toBe(200);
    const token = (JSON.parse(discovery.body) as { token: string }).token;
    expect(typeof token).toBe("string");

    const list = await request(origin, "GET", "/v1/workspaces", { token });
    expect(list.status, list.body).toBe(200);
    const ws = (JSON.parse(list.body) as Array<{ ws: string }>)[0]!.ws;

    const put = await request(origin, "PUT", `/v1/workspaces/${ws}/docs/notes.md`, {
      token,
      body: { content: "# Notes\n\nFirst line.\n", baseVersionId: "" },
    });
    expect(put.status, put.body).toBe(200);
    const read = await request(origin, "GET", `/v1/workspaces/${ws}/docs/notes.md`, { token });
    expect(read.status).toBe(200);
    expect((JSON.parse(read.body) as { content: string }).content).toContain("First line.");

    const pdf = await request(origin, "GET", `/v1/workspaces/${ws}/docs/notes.md?export=pdf`, { token });
    expect(pdf.status, pdf.body).toBe(501);
    const env = JSON.parse(pdf.body) as { code: string; message: string };
    expect(env.code).toBe("feature_unavailable");
    expect(env.message).toContain("pdfkit");
    expect(env.message).toContain("npm i -g pdfkit");

    // No web/ in this bundle: the packaged wording, not the source checkout's.
    expect(run.stdout()).toContain("Web UI files are missing from this install; reinstall draftmesh.");

    run.child.kill("SIGTERM");
    expect(await run.exited).toBe(0);
  }, 90_000);

  it.each([
    ["s3://bucket", "@aws-sdk/client-s3"],
    ["postgres://u@127.0.0.1:1/db", "pg"],
  ])("a %s store refuses to start, naming %s and the install command", async (store, pkg) => {
    const cwd = await emptyDir("store");
    const home = await emptyDir("home");
    await fs.writeFile(path.join(cwd, "draftmesh.config.yml"), `defaultStore: "${store}"\n`);
    const run = runCli(["start"], cwd, home);
    const code = await Promise.race([
      run.exited,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), BOOT_TIMEOUT_MS)),
    ]);
    expect(code, run.stdout() + run.stderr()).not.toBe("timeout");
    expect(code).not.toBe(0);
    expect(run.stderr()).toContain(pkg);
    expect(run.stderr()).toContain(`npm i -g ${pkg}`);
    expect(run.stdout()).not.toMatch(/DraftMesh is running at/);
  }, 60_000);

  it("--version answers from the bundle alone", async () => {
    const cwd = await emptyDir("version");
    const home = await emptyDir("home");
    const run = runCli(["--version"], cwd, home);
    expect(await run.exited).toBe(0);
    expect(run.stdout()).toContain(VERSION);
  }, 30_000);
});
