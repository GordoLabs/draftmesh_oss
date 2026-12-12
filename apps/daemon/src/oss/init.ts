// ---------------------------------------------------------------------------
// `draftmesh init`: write draftmesh.config.yml for a folder (p7-interfaces §8).
//
// Three questions — where documents live, who signs in, which port — answered by a terminal prompt or
// by flags (`--yes` takes the default for anything a flag does not answer). The file is written to a
// temp file beside the target, validated with the same loader `draftmesh start` uses, and only then
// renamed onto the target (a symlink there is replaced, never followed).
// ---------------------------------------------------------------------------

import { randomBytes } from "node:crypto";
import { lstat, rename, stat, unlink, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { defaultWorkspaceName, loadOssConfig } from "./config.js";
import { parseStoreUrl, StoreUrlError } from "./store-url.js";
import { ConfigError } from "./types.js";

export const CONFIG_FILE_NAME = "draftmesh.config.yml";

export interface InitAnswers {
  dir: string;                 // absolute target directory
  name: string;                // workspace name (default: defaultWorkspaceName(dir))
  store: string;               // a store URL; "file:." by default
  auth: "none" | "builtin";
  port: number;                // 1..65535
  bind: string;                // "127.0.0.1", or "0.0.0.0" when publicOrigin is set
  publicOrigin: string | null; // https origin or null
}

export interface InitIo {
  stdout(line: string): void;
  stderr(line: string): void;
  /** Ask one question; resolve with the raw answer ("" = take the default). Absent → non-interactive. */
  prompt?(question: string, fallback: string): Promise<string>;
}

export const INIT_USAGE =
  "Usage: draftmesh init [--dir <path>] [--store <url>] [--auth none|builtin] [--port <1-65535>] " +
  "[--public-origin <https-url>] [--name <workspace>] [--force] [--yes]";

const DEFAULT_STORE = "file:.";
const DEFAULT_PORT = 4400;
const LOOPBACK_BIND = "127.0.0.1";
const PUBLIC_BIND = "0.0.0.0";
/** How many times one question is asked before init gives up (exit 2). */
const MAX_TRIES = 3;

// ---------- YAML ----------

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/u;
const YAML_RESERVED = new Set(["true", "false", "null", "yes", "no", "on", "off", "y", "n", "~"]);

/** A YAML double-quoted scalar: a JSON string is one (YAML 1.2 is a JSON superset). */
function quoted(value: string): string {
  return JSON.stringify(value);
}

/** A mapping key: plain when it is unambiguously a plain string, else double-quoted. */
function yamlKey(value: string): string {
  return PLAIN_KEY.test(value) && !YAML_RESERVED.has(value.toLowerCase()) ? value : quoted(value);
}

/** The config file `init` writes: exactly the §8 shape, keys only where needed. */
export function buildConfigYaml(a: InitAnswers): string {
  const lines = [
    "# DraftMesh configuration, written by `draftmesh init`. Reference: docs/configuration.md",
    "server:",
    `  bind: ${a.bind}`,
    `  port: ${a.port}`,
  ];
  if (a.publicOrigin !== null) lines.push(`  publicOrigin: ${quoted(a.publicOrigin)}`);
  lines.push(
    "auth:",
    `  provider: ${a.auth}`,
    "workspaces:",
    `  ${yamlKey(a.name)}:`,
    `    store: ${quoted(a.store)}`,
  );
  return `${lines.join("\n")}\n`;
}

// ---------- flags ----------

interface InitFlags {
  dir?: string;
  store?: string;
  auth?: string;
  port?: string;
  publicOrigin?: string;
  name?: string;
  force: boolean;
  yes: boolean;
}

const VALUE_FLAGS: Record<string, keyof InitFlags> = {
  "--dir": "dir",
  "--store": "store",
  "--auth": "auth",
  "--port": "port",
  "--public-origin": "publicOrigin",
  "--name": "name",
};

class Refusal extends Error {}

function parseFlags(argv: readonly string[]): InitFlags {
  const flags: InitFlags = { force: false, yes: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--force") {
      flags.force = true;
      continue;
    }
    if (arg === "--yes" || arg === "-y") {
      flags.yes = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    const key = VALUE_FLAGS[name];
    if (key === undefined) throw new Refusal(`Unknown argument '${arg}'.`);
    let value: string | undefined;
    if (name !== arg) {
      value = arg.slice(eq + 1);
    } else {
      value = argv[i + 1];
      i += 1;
    }
    if (value === undefined || value === "") throw new Refusal(`${name} needs a value.`);
    if (flags[key] !== undefined) throw new Refusal(`${name} is given twice.`);
    (flags as unknown as Record<string, string>)[key] = value;
  }
  return flags;
}

/** 1..65535, or null. */
function parseRealPort(raw: string): number | null {
  const t = raw.trim();
  if (!/^\d{1,5}$/u.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 65535 ? n : null;
}

/** An https origin with nothing after it, or null. */
function parseHttpsOrigin(raw: string): string | null {
  const t = raw.trim();
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  const bare =
    u.protocol === "https:" &&
    u.username === "" &&
    u.password === "" &&
    u.pathname === "/" &&
    u.search === "" &&
    u.hash === "" &&
    !t.includes("?") &&
    !t.includes("#") &&
    !/^https:\/\/[^/]+\/./iu.test(t);
  return bare ? u.origin : null;
}

/** The store string if it parses, else the StoreUrlError's message. */
function checkStore(value: string, dir: string): { ok: true; store: string } | { ok: false; message: string } {
  try {
    parseStoreUrl(value, dir);
    return { ok: true, store: value.trim() };
  } catch (err) {
    if (err instanceof StoreUrlError) return { ok: false, message: err.message };
    throw err;
  }
}

// ---------- questions ----------

type Ask = (question: string, fallback: string) => Promise<string>;

async function askStore(ask: Ask, io: InitIo, dir: string): Promise<string> {
  const menu = [
    "Where do your documents live?",
    "  1) this folder (default)",
    "  2) another folder",
    "  3) temporary, for a throwaway demo",
    "  4) a store URL",
    "Choose 1-4:",
  ].join("\n");
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const choice = (await ask(menu, "1")).trim() || "1";
    if (choice === "1") return DEFAULT_STORE;
    if (choice === "3") return "temp:";
    if (choice === "2" || choice === "4") {
      const question = choice === "2" ? "Folder path:" : "Store URL (s3://…, github://…, postgres://…):";
      for (let inner = 0; inner < MAX_TRIES; inner += 1) {
        const raw = (await ask(question, "")).trim();
        if (raw === "") {
          io.stderr(choice === "2" ? "Give a folder path." : "Give a store URL.");
          continue;
        }
        const value = choice === "2" ? `file:${raw}` : raw;
        const checked = checkStore(value, dir);
        if (checked.ok) return checked.store;
        io.stderr(checked.message);
      }
      throw new Refusal("No valid store after 3 tries; rerun draftmesh init.");
    }
    io.stderr(`'${choice}' is not one of 1, 2, 3 or 4.`);
  }
  throw new Refusal("No valid answer after 3 tries; rerun draftmesh init.");
}

async function askAuth(ask: Ask, io: InitIo): Promise<"none" | "builtin"> {
  const menu = [
    "Who signs in?",
    "  1) Only me, on this computer (no sign-in) (default)",
    "  2) People with accounts I create (email and password)",
    "Choose 1-2:",
  ].join("\n");
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const choice = (await ask(menu, "1")).trim() || "1";
    if (choice === "1") return "none";
    if (choice === "2") return "builtin";
    io.stderr(`'${choice}' is not one of 1 or 2.`);
  }
  throw new Refusal("No valid answer after 3 tries; rerun draftmesh init.");
}

async function askOrigin(ask: Ask, io: InitIo): Promise<string | null> {
  const question = "Public https address (for example https://docs.example.com), or Enter to keep it on this computer:";
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const raw = (await ask(question, "")).trim();
    if (raw === "") return null;
    const origin = parseHttpsOrigin(raw);
    if (origin !== null) return origin;
    io.stderr(`'${raw}' is not an https address with nothing after the host; use one such as https://docs.example.com.`);
  }
  throw new Refusal("No valid address after 3 tries; rerun draftmesh init.");
}

async function askPort(ask: Ask, io: InitIo): Promise<number> {
  for (let tries = 0; tries < MAX_TRIES; tries += 1) {
    const raw = (await ask("Which port?", String(DEFAULT_PORT))).trim();
    if (raw === "") return DEFAULT_PORT;
    const port = parseRealPort(raw);
    if (port !== null) return port;
    io.stderr(`'${raw}' is not a port from 1 to 65535.`);
  }
  throw new Refusal("No valid port after 3 tries; rerun draftmesh init.");
}

// ---------- the command ----------

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

async function collectAnswers(flags: InitFlags, io: InitIo, cwd: string): Promise<InitAnswers> {
  // Flag values first: a bad flag is refused before anything is asked or touched.
  if (flags.auth !== undefined && flags.auth !== "none" && flags.auth !== "builtin") {
    throw new Refusal(`set up ${flags.auth} by editing ${CONFIG_FILE_NAME}; see docs/configuration.md`);
  }
  let flagOrigin: string | null = null;
  if (flags.publicOrigin !== undefined) {
    if (flags.auth !== "builtin") throw new Refusal("--public-origin needs --auth builtin.");
    flagOrigin = parseHttpsOrigin(flags.publicOrigin);
    if (flagOrigin === null) {
      throw new Refusal(
        `--public-origin '${flags.publicOrigin}' must be an https origin with nothing after the host, such as https://docs.example.com.`,
      );
    }
  }
  let flagPort: number | null = null;
  if (flags.port !== undefined) {
    flagPort = parseRealPort(flags.port);
    if (flagPort === null) throw new Refusal(`--port '${flags.port}' must be a port from 1 to 65535.`);
  }
  if (flags.name !== undefined && flags.name.trim() === "") throw new Refusal("--name needs a value.");

  const dir = path.resolve(cwd, flags.dir ?? ".");
  let dirStat;
  try {
    dirStat = await stat(dir);
  } catch {
    throw new Refusal(`${dir} does not exist; create the folder first or pass another --dir.`);
  }
  if (!dirStat.isDirectory()) throw new Refusal(`${dir} is not a folder; pass a folder as --dir.`);

  let flagStore: string | null = null;
  if (flags.store !== undefined) {
    const checked = checkStore(flags.store, dir);
    if (!checked.ok) throw new Refusal(checked.message);
    flagStore = checked.store;
  }

  const target = path.join(dir, CONFIG_FILE_NAME);
  if (!flags.force && (await exists(target))) {
    throw new Refusal(`${target} already exists; rerun with --force to replace it`);
  }

  const interactive = !flags.yes;
  if (interactive && io.prompt === undefined) {
    throw new Refusal("draftmesh init needs a terminal, or --yes with flags (see draftmesh init --help)");
  }
  const ask: Ask = (question, fallback) => io.prompt!(question, fallback);

  const store = flagStore ?? (interactive ? await askStore(ask, io, dir) : DEFAULT_STORE);
  const auth = (flags.auth as "none" | "builtin" | undefined) ?? (interactive ? await askAuth(ask, io) : "none");
  let publicOrigin: string | null = flagOrigin;
  if (auth === "builtin" && flags.publicOrigin === undefined && interactive) publicOrigin = await askOrigin(ask, io);
  const port = flagPort ?? (interactive ? await askPort(ask, io) : DEFAULT_PORT);

  return {
    dir,
    name: flags.name ?? defaultWorkspaceName(dir),
    store,
    auth,
    port,
    bind: publicOrigin !== null ? PUBLIC_BIND : LOOPBACK_BIND,
    publicOrigin,
  };
}

/** Writes `<dir>/draftmesh.config.yml`. Returns 0 on success, 2 for anything the operator must fix, 1 otherwise. */
export async function runInitCli(argv: readonly string[], io: InitIo, opts?: { cwd?: string }): Promise<number> {
  let answers: InitAnswers;
  try {
    answers = await collectAnswers(parseFlags(argv), io, opts?.cwd ?? process.cwd());
  } catch (err) {
    if (err instanceof Refusal) {
      io.stderr(`draftmesh init: ${err.message}`);
      if (/^Unknown argument|needs a value\.$|given twice\.$/u.test(err.message)) io.stderr(INIT_USAGE);
      return 2;
    }
    io.stderr(`draftmesh init failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const target = path.join(answers.dir, CONFIG_FILE_NAME);
  const tmp = path.join(answers.dir, `.${CONFIG_FILE_NAME}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    await writeFile(tmp, buildConfigYaml(answers), { mode: 0o644, flag: "wx" });
  } catch (err) {
    io.stderr(`draftmesh init: could not write ${tmp}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  try {
    await loadOssConfig({ cwd: answers.dir, env: {}, configPath: tmp });
    // rename replaces whatever is at the target — a symlink included — without following it.
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    if (err instanceof ConfigError) {
      io.stderr(`draftmesh init: ${err.message}`);
      return 2;
    }
    io.stderr(`draftmesh init failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  io.stdout(`Wrote ${target}`);
  io.stdout(`Start DraftMesh:  draftmesh start          (from ${answers.dir})`);
  if (answers.auth === "builtin") io.stdout("Then open the link it prints to create the first account.");
  io.stdout("Add an agent:    draftmesh agent add <name>");
  return 0;
}

/** The real terminal: stdout/stderr, and a prompt only when stdin is a TTY. */
export function ttyIo(): InitIo {
  const io: InitIo = {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  };
  if (process.stdin.isTTY === true) {
    io.prompt = async (question, fallback) => {
      const { createInterface } = await import("node:readline/promises");
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(fallback === "" ? `${question} ` : `${question} [${fallback}] `);
      } finally {
        rl.close();
      }
    };
  }
  return io;
}
