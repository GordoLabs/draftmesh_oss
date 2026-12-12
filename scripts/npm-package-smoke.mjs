#!/usr/bin/env node

// Smoke-test the `draftmesh` npm package the way a new user gets it (Phase 7,
// p7-interfaces §2): from the PACKED tarball before publish, or from the
// registry after it. The phase is done when "a clean machine with only Node
// runs the Try it row to an open document and a connected agent in under five
// minutes"; this script is the executable form of that sentence.
//
//   node scripts/npm-package-smoke.mjs --version <v> [--commit <sha>] --channel dev|latest --tgz <file> [--with-optional]
//   node scripts/npm-package-smoke.mjs --registry [--version <v>] [--tag <dist-tag>] [--commit <sha>] [--with-optional]
//
// The tarball this checks is the one that publishes: npm-publish.yml and
// release-npm.sh pack ONCE, smoke that file, and publish the same bytes. Its
// manifest carries the commit as `gitHead` when --commit is given.
//
// 1. Static: the tarball holds exactly the allow-listed files, under budget,
//    with a manifest that installs nothing and runs no script, and with no
//    hosted, local-era or private text in any shipped file.
// 2. Runtime, in an environment built from scratch (a temp HOME, npm cache and
//    prefix, PATH = the Node bin dir + the prefix's bin, no DRAFTMESH_*):
//    install offline, npx, help, init, `draftmesh start` in an empty folder
//    (web app, API, a saved document on disk), `agent add` + an MCP client on
//    /mcp, the CLI over /v1, a login that stays on the local server, PDF export
//    (501 without pdfkit; with --with-optional, pdfkit installed beside it →
//    a PDF), and a clean shutdown. The whole runtime section must take < 300 s.
//
// Output: one line per check, `ok <name>` or `FAIL <name>: <detail>`. Tokens
// never reach the output: failure details are redacted (secret-scan.mjs).
// Exit 0 = every check passed · 1 = a check failed · 2 = usage.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { CLI_FILE_PATTERN, lightCliViolations } from "../apps/daemon/bundle-options.mjs";
import { NODE_FLOOR } from "../apps/daemon/publish-manifest.mjs";
import { redact, scanText } from "./secret-scan.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REGISTRY_WAIT_MS = 120_000;
/** The phase's promise: the whole runtime section in under five minutes. */
export const RUNTIME_BUDGET_MS = 300_000;

// Hosted literals, assembled so this file holds none of them verbatim.
const HOSTED_DOMAIN = "draftmesh" + ".com";

/**
 * Every path the tarball may hold (relative to its `package/` root), per
 * p7-interfaces §2. Anything else (a source file, a test, an `.env`, a
 * lockfile, a daemon bundle) fails the smoke. Widen it on purpose, in review.
 */
export const ALLOWED_FILE =
  /^(package\.json|README\.md|LICENSE|NOTICE|bin\/draftmesh\.js|draftmesh-cli(-[A-Z0-9]+)?\.mjs|block-table-worker\.mjs|fonts\/[^/]+\.(ttf|md)|fonts\/LICENSE|web\/.+)$/u;
/** Files the package cannot work without. */
export const REQUIRED_FILES = Object.freeze([
  "package.json",
  "README.md",
  "LICENSE",
  "NOTICE",
  "bin/draftmesh.js",
  "draftmesh-cli.mjs",
  "block-table-worker.mjs",
  "web/index.html",
  "fonts/DejaVuSans.ttf",
]);

const MIB = 1024 * 1024;
// Measured 2026-12-11 on the Phase 7 build (draftmesh 0.3.26, `npm pack apps/daemon/dist`):
//   tarball 4,407,311 bytes (4.20 MiB) · unpacked 14,659,170 bytes (13.98 MiB) in 120 files ·
//   installed (npm i -g, offline) 14,659,170 bytes.
// Each budget is ceil(measured × 1.25), rounded up to the next 0.5 MiB (bytes) or the next 10 (files).
// Hard caps: tarball 15 MiB, unpacked 40 MiB. Raise a budget on purpose, never to make a red run green.
export const TARBALL_BUDGET_BYTES = 5.5 * MIB;
export const UNPACKED_BUDGET_BYTES = 17.5 * MIB;
export const MAX_FILES = 150;
export const INSTALL_SIZE_BUDGET_BYTES = 17.5 * MIB;

/** The engines range the manifest must declare (p7-interfaces §1 NODE_FLOOR). */
export const ENGINES_NODE = `>=${NODE_FLOOR}`;

/**
 * Text no shipped `.mjs`/`.js`/`.json`/`.html`/`.css`/`.svg` file may contain:
 * the retired local daemon and its record and wire, the baked cloud
 * environment, the hosted host and its billing/tenant vocabulary, a private
 * key, and private identifiers. `pdfkit` is NOT here: it is a legitimate
 * optional `import()` (p7-interfaces §3). `StdioServerTransport` stays: the
 * 2026-12-11 build does not contain it.
 */
export const FORBIDDEN_CONTENT = Object.freeze([
  "daemon.json",
  "device-session",
  "composeLocalDaemon",
  "isSyncablePath",
  "draftmesh-daemon.mjs",
  "DRAFTMESH_LOCAL_ONLY",
  "DRAFTMESH_BUNDLE_DIR",
  "DRAFTMESH_CLOUD_ENV_FILE",
  "cloud-env.json",
  "/v1/local-ping",
  "draftmesh" + "-mcp",
  "sourceMappingURL",
  "StdioServerTransport",
  "cloud-main",
  "composeCloudHost",
  "billing_entitlement_required",
  "quota_exceeded",
  "organizationRequired",
  "guestLink",
  "BEGIN " + "PRIVATE KEY",
  "01M033" + "51BGZ4EF" + "Z0CARE8HGEJ4",
  "draftmesh" + "_storage",
  "Gor" + "do" + "Labs",
]);

const CONTENT_RULE_FILE = /\.(mjs|js|json|html|css|svg)$/u;
const DEV_VERSION = /^\d+\.\d+\.\d+-dev\.\d+\.g([0-9a-f]{7})$/u;
const STABLE_VERSION = /^\d+\.\d+\.\d+$/u;
const COMMIT = /^[0-9a-f]{40}$/u;

/** The identifier findings that stand: README is exempt, and `web/**` may hold the support address. */
function identifierViolations(file) {
  if (file.path === "README.md") return [];
  if (file.text.includes("\0")) return [];
  return scanText(file.text, { file: file.path, kinds: ["identifier"] })
    .filter((finding) => !(finding.rule === "support-address" && file.path.startsWith("web/")))
    .map((finding) => `${file.path}:${finding.line} carries ${finding.rule} (${finding.preview})`);
}

function manifestViolations(manifest, { version, commit, channel }) {
  const problems = [];
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) return ["package.json is not a JSON object"];
  if (manifest.name !== "draftmesh") problems.push(`package.json names ${JSON.stringify(manifest.name)}`);
  if (manifest.version !== version) problems.push(`package.json version ${manifest.version}, expected ${version}`);
  if (manifest.license !== "Apache-2.0") problems.push(`package.json license ${JSON.stringify(manifest.license)}, expected Apache-2.0`);
  if (!isDeepStrictEqual(manifest.dependencies, {})) problems.push("package.json dependencies is not {}");
  for (const key of ["optionalDependencies", "devDependencies", "bundleDependencies", "bundledDependencies", "scripts"]) {
    if (manifest[key] !== undefined) problems.push(`package.json declares ${key}`);
  }
  const peers = manifest.peerDependencies ?? {};
  for (const name of Object.keys(peers)) {
    if (manifest.peerDependenciesMeta?.[name]?.optional !== true) problems.push(`package.json peer ${name} is not optional`);
  }
  if (manifest.engines?.node !== ENGINES_NODE) problems.push(`package.json engines.node ${JSON.stringify(manifest.engines?.node)}, expected ${ENGINES_NODE}`);
  if (!isDeepStrictEqual(manifest.bin, { draftmesh: "bin/draftmesh.js" })) problems.push(`package.json bin is ${JSON.stringify(manifest.bin)}`);
  if (commit !== undefined && manifest.gitHead !== commit) problems.push(`package.json gitHead ${manifest.gitHead ?? "(none)"}, expected ${commit}`);
  if (channel === "dev") {
    const match = DEV_VERSION.exec(String(manifest.version));
    if (match === null) problems.push(`version ${manifest.version} is not a dev version X.Y.Z-dev.N.g<sha7>`);
    else if (commit !== undefined && match[1] !== commit.slice(0, 7)) problems.push(`dev version ${manifest.version} names g${match[1]}, not the commit`);
  } else if (channel === "latest" && !STABLE_VERSION.test(String(manifest.version))) {
    problems.push(`version ${manifest.version} is not a stable X.Y.Z for latest`);
  }
  return problems;
}

/**
 * Every way a packed `draftmesh` breaks the contract, one line each.
 *
 * @param {{
 *   files: { path: string, size: number, text: string }[],
 *   tarballBytes: number,
 *   version: string,
 *   commit?: string,
 *   manifest?: Record<string, unknown>,
 *   channel?: string,
 *   buildRoots?: string[],
 * }} input `files` are the tarball's entries relative to `package/`; `manifest`
 *   defaults to the parsed `package.json` among them; `buildRoots` are absolute
 *   paths that must not leak into a bundle.
 * @returns {string[]}
 */
export function packageViolations({ files, tarballBytes, version, commit, manifest, channel, buildRoots = [] }) {
  const problems = [];
  const paths = files.map((file) => file.path);
  for (const path of paths) if (!ALLOWED_FILE.test(path)) problems.push(`not on the allow-list: ${path}`);
  for (const path of paths) {
    if (path.startsWith("web/") && (path.endsWith(".map") || path === "web/bundle-audit.json")) problems.push(`not shippable: ${path}`);
  }
  for (const path of REQUIRED_FILES) if (!paths.includes(path)) problems.push(`missing: ${path}`);
  if (files.length > MAX_FILES) problems.push(`${files.length} files, more than ${MAX_FILES}`);
  const unpacked = files.reduce((sum, file) => sum + file.size, 0);
  if (unpacked > UNPACKED_BUDGET_BYTES) problems.push(`unpacked ${unpacked} bytes, over the ${UNPACKED_BUDGET_BYTES}-byte budget`);
  if (tarballBytes > TARBALL_BUDGET_BYTES) problems.push(`tarball ${tarballBytes} bytes, over the ${TARBALL_BUDGET_BYTES}-byte budget`);
  const roots = [...new Set([...buildRoots, "/home/runner/work/"].filter((root) => root.length > 1))];
  for (const file of files) {
    if (file.path === "README.md") continue;
    if (CONTENT_RULE_FILE.test(file.path)) {
      for (const needle of FORBIDDEN_CONTENT) {
        if (file.text.includes(needle)) problems.push(`${file.path} contains ${JSON.stringify(needle)}`);
      }
      for (const root of roots) if (file.text.includes(root)) problems.push(`${file.path} contains the build path ${root}`);
    }
    problems.push(...identifierViolations(file));
  }
  let parsed = manifest;
  if (parsed === undefined) {
    const manifestFile = files.find((file) => file.path === "package.json");
    if (manifestFile !== undefined) {
      try {
        parsed = JSON.parse(manifestFile.text);
      } catch {
        problems.push("package.json is not JSON");
      }
    }
  }
  if (parsed !== undefined) problems.push(...manifestViolations(parsed, { version, commit, channel }));
  return problems;
}

// --- parsing helpers (pure) --------------------------------------------------

/** The origin a `draftmesh start` line announces, or null. */
export function runningOrigin(line) {
  const match = /DraftMesh is running at (http:\/\/127\.0\.0\.1:\d+)/u.exec(line);
  return match === null ? null : match[1];
}

/** The `dm_agt_` token `draftmesh agent add` printed, or null. Never print it. */
export function agentToken(stdout) {
  const match = /dm_agt_[A-Za-z0-9_-]+/u.exec(stdout);
  return match === null ? null : match[0];
}

/** The approval link `draftmesh login --no-browser` printed, or null. */
export function approvalUrl(stdout) {
  const match = /https?:\/\/[^\s"'<>]+\/cli\/authorize\?[^\s"'<>]+/u.exec(stdout);
  return match === null ? null : match[0];
}

export class SmokeUsageError extends Error {}

const USAGE =
  "Usage: npm-package-smoke.mjs --version <v> [--commit <sha>] --channel dev|latest --tgz <file> [--with-optional]\n" +
  "       npm-package-smoke.mjs --registry [--version <v>] [--tag <dist-tag>] [--commit <sha>] [--with-optional]";

/**
 * The release contract (release-npm.sh, npm-publish.yml, ci.yml). Throws
 * SmokeUsageError on anything else; never exits.
 */
export function parseArgs(argv) {
  const opts = { registry: false, withOptional: false };
  const fail = (message) => {
    throw new SmokeUsageError(`${message}\n${USAGE}`);
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--registry") opts.registry = true;
    else if (arg === "--with-optional") opts.withOptional = true;
    else if (["--version", "--commit", "--tgz", "--tag", "--channel"].includes(arg)) {
      const value = argv[(i += 1)];
      if (value === undefined || value === "" || value.startsWith("--")) fail(`${arg} needs a value`);
      opts[arg.slice(2)] = value;
    } else fail(`unknown argument ${arg}`);
  }
  if (opts.commit !== undefined && !COMMIT.test(opts.commit)) fail("--commit must be a full 40-hex commit sha");
  if (opts.registry === (opts.tgz !== undefined)) fail("choose exactly one of --tgz <file> and --registry");
  if (!opts.registry) {
    if (opts.version === undefined) fail("--tgz needs --version");
    if (opts.tag !== undefined) fail("--tag goes with --registry");
    if (opts.channel !== "dev" && opts.channel !== "latest") fail("--tgz needs --channel dev|latest: the channel it would publish to");
  } else if (opts.channel !== undefined) fail("--channel goes with --tgz; --registry reads the channel from --tag");
  return opts;
}

// --- the stub proxy -----------------------------------------------------------

/**
 * A stand-in HTTPS proxy on 127.0.0.1: it records the host of every CONNECT
 * and refuses it, so a CLI pointed at it reveals where it was going and
 * reaches nothing.
 *
 * @returns {Promise<{ url: string, connects: string[], close: () => Promise<void> }>}
 */
export async function startStubProxy() {
  /** @type {string[]} */
  const connects = [];
  const server = http.createServer((_req, res) => {
    res.writeHead(403);
    res.end();
  });
  server.on("connect", (req, socket) => {
    connects.push(req.url ?? "");
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen(undefined)));
  const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    connects,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections?.();
        server.close(() => resolveClose(undefined));
      }),
  };
}

// --- the run ------------------------------------------------------------------

const secrets = new Set();
/** Redacts every token this run has seen, and any dm_ token shape, from `text`. */
function scrub(text) {
  let out = String(text);
  for (const secret of secrets) if (secret.length > 0) out = out.split(secret).join(redact(secret));
  return out.replace(/dm_(?:agt|pat)_[A-Za-z0-9_-]{8,}/gu, (token) => redact(token));
}

let failures = 0;
function check(name, ok, detail = "") {
  process.stdout.write(ok ? `ok ${name}\n` : `FAIL ${name}: ${scrub(detail).replace(/\s+/gu, " ").trim().slice(0, 600)}\n`);
  if (!ok) failures += 1;
  return ok;
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** Every child this run started; killed on every exit path. */
const children = new Set();
function killAll() {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

/**
 * The run's private world: nothing of the host's environment, no credential,
 * no DRAFTMESH_* variable. PATH is the Node bin dir and the prefix's bin only.
 */
function makeWorld() {
  const root = mkdtempSync(join(tmpdir(), "dm-smoke-"));
  const world = {
    root,
    home: join(root, "home"),
    prefix: join(root, "prefix"),
    cache: join(root, "home", ".npm"),
    tmp: join(root, "tmp"),
    kept: join(root, "kept"),
    tryDir: join(root, "try"),
    npxDir: join(root, "npx"),
    npxCache: join(root, "npx-cache"),
  };
  for (const dir of [world.home, world.prefix, world.tmp, world.kept, world.tryDir, world.npxDir, world.npxCache]) mkdirSync(dir, { recursive: true });
  return world;
}

function cleanEnv(world, extra = {}) {
  const env = {
    HOME: world.home,
    PATH: [dirname(process.execPath), join(world.prefix, "bin")].join(delimiter),
    TMPDIR: world.tmp,
    npm_config_cache: world.cache,
    npm_config_prefix: world.prefix,
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
  };
  // npm exec runs its command through a shell; a clean machine has /bin/sh even with no PATH to it.
  if (process.platform !== "win32") env.npm_config_script_shell = "/bin/sh";
  else env.USERPROFILE = world.home;
  return { ...env, ...extra };
}

/** Runs a command to completion without blocking the event loop. */
function run(file, args, { cwd, env, timeout = 30_000 }) {
  return new Promise((resolveRun) => {
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], timeout });
    children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => {
      children.delete(child);
      resolveRun({ code: 1, stdout, stderr: `${stderr}${error.message}` });
    });
    child.on("close", (code) => {
      children.delete(child);
      resolveRun({ code: code ?? 1, stdout, stderr });
    });
  });
}

const draftmeshBin = (world) => join(world.prefix, "bin", process.platform === "win32" ? "draftmesh.cmd" : "draftmesh");
const npmBin = () => join(dirname(process.execPath), process.platform === "win32" ? "npm.cmd" : "npm");
const dm = (world, args, opts = {}) => run(draftmeshBin(world), args, { cwd: opts.cwd ?? world.root, env: cleanEnv(world, opts.env), timeout: opts.timeout });
const packageDir = (world) => join(world.prefix, "lib", "node_modules", "draftmesh");

/** Bytes of every regular file under `dir`, symlinks not followed, hard links counted once. */
function treeBytes(dir, seen = new Set()) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      total += treeBytes(path, seen);
      continue;
    }
    const stat = lstatSync(path);
    const inode = `${stat.dev}:${stat.ino}`;
    if (seen.has(inode)) continue;
    seen.add(inode);
    total += stat.size;
  }
  return total;
}

/** Every regular file under `dir`, relative to it, with '/' separators. */
function walk(dir, root = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path, root));
    else out.push(relative(root, path).split("\\").join("/"));
  }
  return out;
}

/** 1: the tarball, unpacked to a scratch directory and held to the contract. */
function tarballShape(world, tgz, opts) {
  const dir = join(world.root, "unpack");
  mkdirSync(dir, { recursive: true });
  execFileSync("tar", ["-xzf", tgz, "-C", dir]);
  const top = readdirSync(dir);
  check("tarball has the one package/ root npm packs", isDeepStrictEqual(top, ["package"]), top.join(", "));
  const root = join(dir, "package");
  const files = existsSync(root)
    ? walk(root).map((path) => ({ path, size: statSync(join(root, path)).size, text: readFileSync(join(root, path), "latin1") }))
    : [];
  const tarballBytes = statSync(tgz).size;
  const problems = packageViolations({ files, tarballBytes, version: opts.version, commit: opts.commit, channel: opts.channel, buildRoots: [repoRoot] });
  const unpacked = files.reduce((sum, file) => sum + file.size, 0);
  process.stdout.write(`# tarball ${tarballBytes} bytes, ${unpacked} unpacked, ${files.length} files\n`);
  check("tarball contents, manifest and budgets", problems.length === 0, problems.slice(0, 12).join("; "));
  if (opts.commit !== undefined) {
    const stamped = files.some((file) => CLI_FILE_PATTERN.test(file.path) && file.text.includes(JSON.stringify(opts.commit)));
    check("CLI bundle carries the commit as its build stamp", stamped);
  }
}

/** A small HTTP client that sends exactly the headers given (fetch would add Sec-Fetch-*). */
function request(origin, method, path, { headers = {}, body } = {}) {
  const url = new URL(origin);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolveRequest) => {
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        method,
        path,
        headers: {
          host: url.host,
          ...headers,
          ...(payload !== undefined ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)) } : {}),
        },
        timeout: 30_000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const bytes = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(bytes.toString("utf8"));
          } catch {
            json = null;
          }
          resolveRequest({ status: res.statusCode ?? 0, headers: res.headers, bytes, text: bytes.toString("utf8"), json });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", (error) => resolveRequest({ status: 0, headers: {}, bytes: Buffer.alloc(0), text: error.message, json: null }));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/** `draftmesh start --port 0` in `cwd`, up once it announces its origin (≤ 60 s). */
async function startServer(world, cwd) {
  const child = spawn(draftmeshBin(world), ["start", "--port", "0"], { cwd, env: cleanEnv(world), stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  const server = { child, origin: null, stdout: "", stderr: "", exit: null };
  const exited = new Promise((resolveExit) =>
    child.on("close", (code, signal) => {
      children.delete(child);
      server.exit = { code, signal };
      resolveExit(server.exit);
    }),
  );
  child.on("error", (error) => (server.stderr += error.message));
  server.origin = await new Promise((resolveOrigin) => {
    const timer = setTimeout(() => resolveOrigin(null), 60_000);
    child.stdout.on("data", (chunk) => {
      server.stdout += chunk;
      const origin = runningOrigin(server.stdout);
      if (origin !== null) {
        clearTimeout(timer);
        resolveOrigin(origin);
      }
    });
    child.stderr.on("data", (chunk) => (server.stderr += chunk));
    exited.then(() => {
      clearTimeout(timer);
      resolveOrigin(runningOrigin(server.stdout));
    });
  });
  /** SIGINT, then the exit status within 10 s (null = still running, then killed). */
  server.stop = async () => {
    if (server.exit === null) child.kill("SIGINT");
    const result = await Promise.race([exited, sleep(10_000).then(() => null)]);
    if (result === null) child.kill("SIGKILL");
    return result;
  };
  return server;
}

/** 2a: install into an empty prefix: offline from the tarball, online from the registry. */
async function install(world, spec, { offline }) {
  const args = ["install", "-g", "--prefix", world.prefix, "--ignore-scripts", "--no-audit", "--no-fund", ...(offline ? ["--offline"] : []), spec];
  const deadline = Date.now() + (offline ? 0 : REGISTRY_WAIT_MS);
  for (;;) {
    const result = await run(npmBin(), args, { cwd: world.root, env: cleanEnv(world), timeout: 300_000 });
    if (result.code === 0 || Date.now() > deadline) return result;
    await sleep(10_000);
  }
}

function installedShape(world) {
  const dir = packageDir(world);
  check("npm installed no dependency tree", !existsSync(join(dir, "node_modules")) && !existsSync(join(dir, "npm-shrinkwrap.json")));
  const bytes = treeBytes(dir);
  process.stdout.write(`# installed ${bytes} bytes\n`);
  check(`installed size within ${INSTALL_SIZE_BUDGET_BYTES} bytes`, bytes <= INSTALL_SIZE_BUDGET_BYTES, `${bytes} bytes`);
  const cliFiles = readdirSync(dir)
    .filter((name) => CLI_FILE_PATTERN.test(name))
    .map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
  const problems = lightCliViolations(cliFiles, readFileSync(join(dir, "bin", "draftmesh.js"), "utf8"));
  check("bin/draftmesh.js loads the CLI entry", problems.length === 0, problems.join("; "));
}

const RETIRED_VERBS = ["open", "status", "stop", "restart", "update", "watch", "sync", "doctor", "setup", "skills", "cloud", "daemon"];
const HELP_COMMANDS = ["start", "init", "agent", "ws", "doc", "login", "logout"];

async function helpAndVersion(world, version) {
  const reported = await dm(world, ["--version"]);
  check("draftmesh --version", reported.code === 0 && reported.stdout.trim() === version, `exit ${reported.code}, got ${reported.stdout.trim()}`);
  const help = await dm(world, ["--help"]);
  const missing = HELP_COMMANDS.filter((name) => !help.stdout.includes(`  ${name} `));
  check("draftmesh --help lists start init agent ws doc login logout", help.code === 0 && missing.length === 0, `exit ${help.code}, missing ${missing.join(" ")}`);
  const wrong = [];
  for (const verb of RETIRED_VERBS) {
    const result = await dm(world, [verb]);
    if (result.code !== 2) wrong.push(`${verb} → ${result.code}`);
  }
  check("retired verbs exit 2", wrong.length === 0, wrong.join(", "));
}

async function npxPath(world, spec, version, offline) {
  const result = await run(npmBin(), ["exec", "--yes", ...(offline ? ["--offline"] : []), "--package", spec, "--", "draftmesh", "--version"], {
    cwd: world.npxDir,
    env: cleanEnv(world, { npm_config_cache: world.npxCache }),
    timeout: 300_000,
  });
  check("npm exec --package <tgz> -- draftmesh --version", result.code === 0 && result.stdout.trim() === version, `exit ${result.code}: ${result.stdout.trim()} ${result.stderr.trim()}`);
}

async function init(world) {
  const first = await dm(world, ["init", "--yes", "--port", "4411"], { cwd: world.kept });
  const file = join(world.kept, "draftmesh.config.yml");
  check(
    "draftmesh init --yes writes draftmesh.config.yml",
    first.code === 0 && existsSync(file) && /port: 4411\b/u.test(readFileSync(file, "utf8")),
    `exit ${first.code}: ${first.stderr.trim()}`,
  );
  const again = await dm(world, ["init", "--yes"], { cwd: world.kept });
  check("draftmesh init --yes again exits 2 (file exists)", again.code === 2, `exit ${again.code}`);
}

const HELLO = "# Hello\n\nWritten by the package smoke.\n";

/** 5: the Try it row in an empty folder. Returns what later steps need, or null. */
async function tryIt(server, world) {
  if (!check("draftmesh start --port 0 announces its origin within 60 s", server.origin !== null, `stdout ${server.stdout.slice(0, 200)} stderr ${server.stderr.slice(0, 200)}`)) return null;
  const origin = server.origin;
  const root = await request(origin, "GET", "/", { headers: { accept: "text/html", "sec-fetch-site": "none", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" } });
  const isHtml = root.status === 200 && String(root.headers["content-type"] ?? "").startsWith("text/html") && root.text.includes("<div id=");
  const asset = /\/assets\/[^"'\s]+\.js/u.exec(root.text)?.[0];
  const assetRes = asset === undefined ? null : await request(origin, "GET", asset, { headers: { "sec-fetch-site": "same-origin", "sec-fetch-dest": "script" } });
  check("GET / serves the web app and its script loads", isHtml && assetRes?.status === 200, `GET / ${root.status} ${root.headers["content-type"]}, ${asset ?? "no asset"} ${assetRes?.status}`);
  const health = await request(origin, "GET", "/v1/health");
  check("GET /v1/health", health.status === 200, `status ${health.status}`);
  const discovery = await request(origin, "GET", "/__draftmesh/discovery", { headers: { "sec-fetch-site": "same-origin", origin } });
  const token = typeof discovery.json?.token === "string" ? discovery.json.token : null;
  if (token !== null) secrets.add(token);
  if (!check("discovery hands a same-origin page a token", discovery.status === 200 && token !== null, `status ${discovery.status}`)) return null;
  const auth = { authorization: `Bearer ${token}` };
  const list = await request(origin, "GET", "/v1/workspaces", { headers: auth });
  const rows = Array.isArray(list.json) ? list.json : [];
  if (!check("GET /v1/workspaces lists one workspace", list.status === 200 && rows.length === 1, `status ${list.status}, ${rows.length} rows`)) return null;
  const ws = rows[0].ws;
  const wsName = rows[0].name ?? rows[0].path;
  const docPath = `/v1/workspaces/${encodeURIComponent(ws)}/docs/hello.md`;
  const put = await request(origin, "PUT", docPath, { headers: auth, body: { content: HELLO, baseVersionId: "" } });
  check("PUT hello.md", put.status >= 200 && put.status < 300, `status ${put.status}: ${put.text.slice(0, 200)}`);
  const got = await request(origin, "GET", docPath, { headers: auth });
  check("GET hello.md returns the saved content", got.status === 200 && got.json?.content === HELLO, `status ${got.status}`);
  const onDisk = join(world.tryDir, "hello.md");
  check("hello.md is on disk in the folder the server was started in", existsSync(onDisk) && readFileSync(onDisk, "utf8") === HELLO);
  return { origin, token, ws, wsName, docPath };
}

/** 6: an agent, connected over /mcp. Returns its token, or null. */
async function agent(world, site) {
  // The server runs on `start --port 0`, so the configured port is not the one it serves on:
  // `--port` makes the printed line name the address that is actually listening.
  const port = new URL(site.origin).port;
  const added = await dm(world, ["agent", "add", "smoke-bot", "--port", port], { cwd: world.tryDir });
  const token = agentToken(added.stdout);
  if (token !== null) secrets.add(token);
  if (
    !check(
      "draftmesh agent add --port prints a claude mcp add line for the running server with a dm_agt_ token",
      added.code === 0 &&
        added.stdout.includes("claude mcp add --transport http") &&
        added.stdout.includes(`${site.origin}/mcp`) &&
        token !== null,
      `exit ${added.code}: ${added.stderr.trim()}`,
    )
  ) {
    return null;
  }
  let client;
  try {
    // Repo-only: the MCP SDK comes from this repository's node_modules, never from the package.
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const transport = new StreamableHTTPClientTransport(new URL(`${site.origin}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    client = new Client({ name: "draftmesh-package-smoke", version: "1.0.0" });
    await client.connect(transport);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    check("MCP listTools includes read_doc and list_docs", names.includes("read_doc") && names.includes("list_docs"), names.join(","));
    const textOf = (result) => (result.content?.[0]?.type === "text" ? result.content[0].text : "");
    const docs = await client.callTool({ name: "list_docs", arguments: { workspaceId: site.ws } });
    check("MCP list_docs lists hello.md", docs.isError !== true && textOf(docs).includes("hello.md"), textOf(docs).slice(0, 200));
    const read = await client.callTool({ name: "read_doc", arguments: { workspaceId: site.ws, path: "hello.md" } });
    check("MCP read_doc returns the saved text", read.isError !== true && textOf(read).includes("Written by the package smoke."), textOf(read).slice(0, 200));
  } catch (error) {
    check("MCP client on /mcp with the agent token", false, error instanceof Error ? error.message : String(error));
  } finally {
    await client?.close().catch(() => {});
  }
  const bare = await request(site.origin, "POST", "/mcp", { body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  check("POST /mcp without a token is 401", bare.status === 401, `status ${bare.status}`);
  return token;
}

/** 7: the CLI over /v1. The agent token first; a dm_pat_ minted with the internal bearer if /v1 refuses it. */
async function cliOverV1(world, site, agentTok) {
  const attempt = (token) => dm(world, ["ws", "list"], { env: { DRAFTMESH_API_ORIGIN: site.origin, DRAFTMESH_API_TOKEN: token } });
  const listed = (result) => result.code === 0 && result.stdout.includes(site.ws) && result.stdout.includes(site.wsName);
  let path = "agent token (dm_agt_)";
  let result = agentTok === null ? null : await attempt(agentTok);
  if (result === null || !listed(result)) {
    const minted = await request(site.origin, "POST", "/v1/instance/tokens", { headers: { authorization: `Bearer ${site.token}` }, body: { name: "package-smoke" } });
    const pat = typeof minted.json?.rawToken === "string" ? minted.json.rawToken : null;
    if (pat !== null) {
      secrets.add(pat);
      path = "personal API token (dm_pat_, minted with the internal bearer)";
      result = await attempt(pat);
    }
  }
  process.stdout.write(`# ws list token path: ${path}\n`);
  check(`draftmesh ws list over /v1 (${path})`, result !== null && listed(result), result === null ? "no token" : `exit ${result.code}: ${result.stderr.trim()}`);
}

/** 8: `draftmesh login --origin <local>` prints a local approval link and goes nowhere hosted. */
async function loginStaysLocal(world, site) {
  const proxy = await startStubProxy();
  try {
    const env = cleanEnv(world, { HTTPS_PROXY: proxy.url, https_proxy: proxy.url, HTTP_PROXY: proxy.url, http_proxy: proxy.url });
    const child = spawn(draftmeshBin(world), ["login", "--no-browser", "--origin", site.origin], { cwd: world.tryDir, env, stdio: ["ignore", "pipe", "pipe"] });
    children.add(child);
    const url = await new Promise((resolveUrl) => {
      let stdout = "";
      const timer = setTimeout(() => resolveUrl(null), 10_000);
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        const found = approvalUrl(stdout);
        if (found !== null) {
          clearTimeout(timer);
          resolveUrl(found);
        }
      });
      child.on("close", () => {
        clearTimeout(timer);
        resolveUrl(approvalUrl(stdout));
      });
      child.on("error", () => resolveUrl(null));
    });
    child.kill("SIGKILL");
    children.delete(child);
    const hosted = proxy.connects.filter((target) => target.split(":")[0].toLowerCase().endsWith(HOSTED_DOMAIN));
    check(
      "draftmesh login --origin <local> prints a local approval link and contacts no hosted site",
      url !== null && url.startsWith(`${site.origin}/`) && hosted.length === 0,
      `link ${url === null ? "(none)" : new URL(url).origin}, hosted CONNECTs ${hosted.length}`,
    );
  } finally {
    await proxy.close();
  }
}

/** 9: PDF export without pdfkit: an honest 501 naming the install. */
async function pdfUnavailable(site) {
  const res = await request(site.origin, "GET", `${site.docPath}?export=pdf`, { headers: { authorization: `Bearer ${site.token}` } });
  check(
    "PDF export without pdfkit is 501 feature_unavailable naming npm i -g pdfkit",
    res.status === 501 && res.json?.code === "feature_unavailable" && String(res.json?.message ?? "").includes("npm i -g pdfkit"),
    `status ${res.status}: ${res.text.slice(0, 200)}`,
  );
}

async function shutdown(server, label) {
  const result = await server.stop();
  check(`${label}: SIGINT exits 0 within 10 s`, result !== null && result.code === 0, result === null ? "still running after 10 s" : `code ${result.code} signal ${result.signal}`);
}

/** 9 (--with-optional): pdfkit installed beside draftmesh in the same prefix → a PDF. */
async function pdfWithPdfkit(world) {
  const manifest = JSON.parse(readFileSync(join(packageDir(world), "package.json"), "utf8"));
  const range = manifest.peerDependencies?.pdfkit;
  if (!check("the manifest names a pdfkit peer range", typeof range === "string", JSON.stringify(manifest.peerDependencies))) return;
  const added = await install(world, `pdfkit@${range}`, { offline: false });
  if (!check(`npm i -g --prefix <p> pdfkit@${range}`, added.code === 0, added.stderr.trim().slice(-300))) return;
  const server = await startServer(world, world.tryDir);
  try {
    if (!check("restart with pdfkit installed", server.origin !== null, server.stderr.slice(0, 200))) return;
    const discovery = await request(server.origin, "GET", "/__draftmesh/discovery", { headers: { "sec-fetch-site": "same-origin", origin: server.origin } });
    const token = discovery.json?.token;
    if (typeof token === "string") secrets.add(token);
    const rows = await request(server.origin, "GET", "/v1/workspaces", { headers: { authorization: `Bearer ${token}` } });
    const ws = Array.isArray(rows.json) ? rows.json[0]?.ws : undefined;
    const res = await request(server.origin, "GET", `/v1/workspaces/${encodeURIComponent(String(ws))}/docs/hello.md?export=pdf`, { headers: { authorization: `Bearer ${token}` } });
    check("PDF export with pdfkit beside draftmesh is a PDF", res.status === 200 && res.bytes.subarray(0, 5).toString("latin1") === "%PDF-", `status ${res.status}: ${res.text.slice(0, 120)}`);
  } finally {
    await shutdown(server, "draftmesh start (with pdfkit)");
  }
}

/** 10: nothing but npm's own cache and logs landed in HOME. */
function homeUntouched(world) {
  const written = walk(world.home).filter((path) => !path.startsWith(".npm/"));
  check("nothing written under HOME except npm's cache and logs", written.length === 0, written.slice(0, 8).join(", "));
}

async function runtime(world, opts, installSpec, version) {
  const started = Date.now();
  const installed = await install(world, installSpec, { offline: !opts.registry });
  if (!check(`npm install -g ${opts.registry ? "" : "--offline "}--ignore-scripts into an empty prefix`, installed.code === 0, installed.stderr.trim().slice(-300))) return;
  installedShape(world);
  await npxPath(world, installSpec, version, !opts.registry);
  await helpAndVersion(world, version);
  await init(world);

  const server = await startServer(world, world.tryDir);
  try {
    const site = await tryIt(server, world);
    if (site !== null) {
      const token = await agent(world, site);
      await cliOverV1(world, site, token);
      await loginStaysLocal(world, site);
      await pdfUnavailable(site);
    }
  } finally {
    await shutdown(server, "draftmesh start");
  }
  check("draftmesh start printed no ExperimentalWarning", !server.stderr.includes("ExperimentalWarning"), server.stderr.slice(0, 300));
  if (opts.withOptional) await pdfWithPdfkit(world);
  homeUntouched(world);
  const elapsed = Date.now() - started;
  process.stdout.write(`# runtime section ${(elapsed / 1000).toFixed(1)} s\n`);
  check(`runtime section under ${RUNTIME_BUDGET_MS / 1000} s`, elapsed < RUNTIME_BUDGET_MS, `${(elapsed / 1000).toFixed(1)} s`);
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    if (error instanceof SmokeUsageError) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }
  const world = makeWorld();
  try {
    let installSpec;
    let version = opts.version;
    if (opts.registry) {
      const spec = `draftmesh@${opts.version ?? opts.tag ?? "latest"}`;
      const packed = await run(npmBin(), ["pack", spec, "--pack-destination", world.root, "--json"], { cwd: world.root, env: cleanEnv(world), timeout: 300_000 });
      let entry = null;
      try {
        entry = JSON.parse(packed.stdout)[0];
      } catch {
        entry = null;
      }
      if (!check(`npm pack ${spec} from the registry`, packed.code === 0 && entry !== null, packed.stderr.trim().slice(-300))) return 1;
      version ??= entry.version;
      const channel = (opts.tag ?? "latest") === "latest" ? "latest" : opts.tag === "dev" ? "dev" : undefined;
      tarballShape(world, join(world.root, entry.filename), { ...opts, version, channel });
      installSpec = `draftmesh@${version}`;
    } else {
      const tgz = resolve(opts.tgz);
      tarballShape(world, tgz, opts);
      installSpec = tgz;
    }
    await runtime(world, opts, installSpec, version);
    if (opts.registry && opts.version !== undefined) {
      const tag = opts.tag ?? "latest";
      const tags = await run(npmBin(), ["view", "draftmesh", "dist-tags", "--json"], { cwd: world.root, env: cleanEnv(world), timeout: 120_000 });
      let served;
      try {
        served = JSON.parse(tags.stdout)[tag];
      } catch {
        served = undefined;
      }
      check(`draftmesh dist-tags.${tag} is ${opts.version}`, served === opts.version, `got ${served}`);
    }
  } finally {
    killAll();
    rmSync(world.root, { recursive: true, force: true, maxRetries: 3 });
  }
  process.stdout.write(failures === 0 ? "smoke: all checks passed\n" : `smoke: ${failures} check(s) failed\n`);
  return failures === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.on("exit", killAll);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      killAll();
      process.exit(130);
    });
  }
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${scrub(error instanceof Error ? (error.stack ?? error.message) : String(error))}\n`);
    process.exitCode = 1;
  } finally {
    killAll();
  }
}
