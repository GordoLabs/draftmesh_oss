import "./quiet-sqlite-warning.js";
// ---------------------------------------------------------------------------
// `draftmesh start`: run a self-hosted DraftMesh server in this directory.
//
// startOss loads draftmesh.config.yml (or the defaults: 127.0.0.1:4400, provider none, one workspace
// named after the folder, on its real .md files — file:.) and composes the host. runStartCli is the command: it starts,
// then waits for SIGINT/SIGTERM and closes cleanly.
// ---------------------------------------------------------------------------

import { MetaUnavailableError, MetaUrlError } from "@draftmesh/platform/meta/open-meta-store";
import { loadOssConfig } from "./config.js";
import { composeOssHost } from "./compose-oss-host.js";
import { StoreUnavailableError, StoreUrlError } from "./store-url.js";
import { ConfigError, type OssServerHandle } from "./types.js";

export interface StartOssOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  configPath?: string;
  log(line: string): void;
  overrides?: { port?: number };
  /** Provider none: the local owner's display name (tests). */
  ownerDisplayName?: string;
}

export async function startOss(opts: StartOssOptions): Promise<OssServerHandle> {
  const loaded = await loadOssConfig({
    cwd: opts.cwd,
    env: opts.env,
    ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}),
  });
  const config =
    opts.overrides?.port !== undefined ? { ...loaded, server: { ...loaded.server, port: opts.overrides.port } } : loaded;
  return composeOssHost(config, {
    log: opts.log,
    env: opts.env,
    ...(opts.ownerDisplayName !== undefined ? { ownerDisplayName: opts.ownerDisplayName } : {}),
  });
}

export interface StartCliIo {
  /** stdout, one line. */
  log(line: string): void;
  /** stderr, one line. */
  error(line: string): void;
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Resolves when the server should stop. Default: the first SIGINT or SIGTERM. */
  waitForStop?(): Promise<void>;
}

export const START_USAGE = "Usage: draftmesh start [--config <path>] [--port <0-65535>]";

/** Errors that are the operator's to fix: one message, no stack, exit 2. */
function isOperatorError(err: unknown): boolean {
  return (
    err instanceof ConfigError ||
    err instanceof StoreUrlError ||
    err instanceof StoreUnavailableError ||
    err instanceof MetaUrlError ||
    err instanceof MetaUnavailableError ||
    // An opt-in feature whose package is not installed (packages/platform optional-module.ts), by duck type.
    (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "optional_module_missing")
  );
}

/** 2 for an error the operator fixes (config, store, meta, a missing optional package), 1 otherwise. */
export function exitCodeFor(err: unknown): 1 | 2 {
  return isOperatorError(err) ? 2 : 1;
}

function defaultIo(): StartCliIo {
  return {
    log: (line) => process.stdout.write(`${line}\n`),
    error: (line) => process.stderr.write(`${line}\n`),
    cwd: process.cwd(),
    env: process.env,
  };
}

/** The first SIGINT/SIGTERM; `dispose` removes the handlers (a refused boot must not keep them). */
function signalWaiter(): { stopped: Promise<void>; dispose(): void } {
  let done: () => void = () => {};
  const dispose = (): void => {
    process.off("SIGINT", done);
    process.off("SIGTERM", done);
  };
  const stopped = new Promise<void>((resolve) => {
    done = (): void => {
      dispose();
      resolve();
    };
  });
  process.on("SIGINT", done);
  process.on("SIGTERM", done);
  return { stopped, dispose };
}

/** A `--port` value: an integer 0..65535 (0 = any free port), or null. */
function parsePortArg(raw: string): number | null {
  if (!/^\d{1,5}$/u.test(raw)) return null;
  const n = Number(raw);
  return n <= 65535 ? n : null;
}

/** `--config <path>` / `--config=<path>`, `--port <n>` / `--port=<n>`; anything else is a usage error. */
export function parseStartArgs(
  argv: readonly string[],
): { ok: true; configPath?: string; port?: number } | { ok: false; message: string } {
  let configPath: string | undefined;
  let port: number | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--port" || arg.startsWith("--port=")) {
      const value = arg === "--port" ? argv[i + 1] : arg.slice("--port=".length);
      if (arg === "--port") i += 1;
      const n = value === undefined ? null : parsePortArg(value);
      if (n === null) return { ok: false, message: "--port needs an integer from 0 to 65535." };
      port = n;
      continue;
    }
    if (arg === "--config") {
      const value = argv[i + 1];
      if (value === undefined || value === "") return { ok: false, message: "--config needs a path." };
      configPath = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (value === "") return { ok: false, message: "--config needs a path." };
      configPath = value;
      continue;
    }
    return { ok: false, message: `Unknown argument '${arg}'.` };
  }
  return {
    ok: true,
    ...(configPath !== undefined ? { configPath } : {}),
    ...(port !== undefined ? { port } : {}),
  };
}

/** Runs the server until SIGINT/SIGTERM. Returns the exit code: 0 clean, 2 operator error, 1 otherwise. */
export async function runStartCli(argv: readonly string[], ioIn?: Partial<StartCliIo>): Promise<number> {
  const io: StartCliIo = { ...defaultIo(), ...ioIn };
  const parsed = parseStartArgs(argv);
  if (!parsed.ok) {
    io.error(`draftmesh start: ${parsed.message}`);
    io.error(START_USAGE);
    return 2;
  }

  // Listen for the stop signal BEFORE booting, so a ^C during boot is not lost.
  const waiter = io.waitForStop !== undefined ? { stopped: io.waitForStop(), dispose: () => {} } : signalWaiter();

  let handle: OssServerHandle;
  try {
    handle = await startOss({
      cwd: io.cwd,
      env: io.env,
      log: io.log,
      ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
      ...(parsed.port !== undefined ? { overrides: { port: parsed.port } } : {}),
    });
  } catch (err) {
    waiter.dispose();
    if (exitCodeFor(err) === 2) {
      io.error(err instanceof Error ? err.message : String(err));
      return 2;
    }
    io.error(`draftmesh start failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
    return 1;
  }

  await waiter.stopped;
  io.log("Stopping DraftMesh…");
  try {
    await handle.close();
  } catch (err) {
    io.error(`draftmesh start: shutdown failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  return 0;
}
