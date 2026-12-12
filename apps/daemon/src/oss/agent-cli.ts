import "./quiet-sqlite-warning.js";
// ---------------------------------------------------------------------------
// `draftmesh agent add <name> [--role reader|reviewer|collaborator] [--config <path>] [--port <1-65535>]`
//
// Adds an agent to the self-hosted server in this directory and prints the `claude mcp add` line
// that connects an MCP client to it. The line's origin is server.publicOrigin when set, else the
// configured bind address with `--port` (the port `draftmesh start --port` serves on) or, without
// it, the configured server.port; a configured port 0 ("any free port") needs `--port`. Works whether or not the server is running: the MetaStore is
// SQLite in WAL mode with a busy timeout, so a second process may write to it safely.
//
// The agent is created through the same InstanceAdmin the /v1/instance routes use, attributed to
// the owner: provider none → the local owner (ensured); every sign-in provider (builtin, oidc,
// workos) → the earliest active owner who can sign in (none yet → the operator must finish setup first).
// ---------------------------------------------------------------------------

import * as os from "node:os";
import { AGENT_ROLES, type AgentRole } from "@draftmesh/engine/policy/types";
import type { MemberRecord, MetaStore } from "@draftmesh/platform/meta/meta-store";
import { MetaUnavailableError, MetaUrlError, openMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import { loadOssConfig } from "./config.js";
import { createInstanceAdmin, isInstanceAdminError } from "./instance-admin.js";
import { StoreUnavailableError, StoreUrlError } from "./store-url.js";
import { ConfigError } from "./types.js";

export interface AgentCliIo {
  log(line: string): void;
  error(line: string): void;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export const AGENT_USAGE =
  "Usage: draftmesh agent add <name> [--role reader|reviewer|collaborator] [--config <path>] [--port <1-65535>]";

export const PORT_ZERO_MESSAGE =
  "draftmesh agent add: server.port is 0 (any free port), so the connection address is unknown. " +
  "Pass --port with the port `draftmesh start` printed, or set server.publicOrigin.";

export const NO_OWNER_MESSAGE = "Create the owner first: run `draftmesh start` and follow the link it prints.";

function defaultIo(): AgentCliIo {
  return {
    log: (line) => process.stdout.write(`${line}\n`),
    error: (line) => process.stderr.write(`${line}\n`),
    cwd: process.cwd(),
    env: process.env,
  };
}

/** Same default as compose-oss-host.ts (kept local so this command does not load the host). */
function localOwnerDisplayName(): string {
  try {
    const name = os.userInfo().username.trim();
    return name !== "" ? name : "Owner";
  } catch {
    return "Owner";
  }
}

function urlHost(host: string): string {
  const h = host.trim();
  if (h.startsWith("[")) return h;
  return h.includes(":") ? `[${h}]` : h;
}

type AddArgs = { name: string; role?: AgentRole; configPath?: string; port?: number };

function parseAddArgs(argv: readonly string[]): { ok: true; value: AddArgs } | { ok: false; message: string } {
  let name: string | undefined;
  let role: AgentRole | undefined;
  let configPath: string | undefined;
  let port: number | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const eq = arg.indexOf("=");
    const flag = arg.startsWith("--") && eq > 0 ? arg.slice(0, eq) : arg;
    const inline = arg.startsWith("--") && eq > 0 ? arg.slice(eq + 1) : undefined;
    if (flag === "--port") {
      const value = inline ?? argv[i + 1];
      if (inline === undefined) i += 1;
      // The port a running server listens on: never 0 (that is "pick one", not an address).
      const n = value !== undefined && /^\d{1,5}$/u.test(value) ? Number(value) : NaN;
      if (!(n >= 1 && n <= 65535)) return { ok: false, message: "--port needs an integer from 1 to 65535." };
      port = n;
      continue;
    }
    if (flag === "--role" || flag === "--config") {
      const value = inline ?? argv[i + 1];
      if (inline === undefined) i += 1;
      if (value === undefined || value === "") return { ok: false, message: `${flag} needs a value.` };
      if (flag === "--role") {
        if (!(AGENT_ROLES as readonly string[]).includes(value)) {
          return { ok: false, message: `Unknown role '${value}': use reader, reviewer or collaborator.` };
        }
        role = value as AgentRole;
      } else {
        configPath = value;
      }
      continue;
    }
    if (arg.startsWith("-")) return { ok: false, message: `Unknown option '${arg}'.` };
    if (name !== undefined) return { ok: false, message: `Unexpected argument '${arg}'.` };
    name = arg;
  }
  if (name === undefined) return { ok: false, message: "Give the agent a name." };
  return {
    ok: true,
    value: {
      name,
      ...(role !== undefined ? { role } : {}),
      ...(configPath !== undefined ? { configPath } : {}),
      ...(port !== undefined ? { port } : {}),
    },
  };
}

/** The earliest-created active owner who can sign in, or null. */
async function credentialedOwner(meta: MetaStore): Promise<MemberRecord | null> {
  if ((await meta.members.countCredentialedOwners()) === 0) return null;
  const members = await meta.members.list();
  return (
    members.find(
      (m) => m.role === "owner" && m.disabledAt === null && (m.passwordHash !== null || m.externalSubject !== null),
    ) ?? null
  );
}

function isOperatorError(err: unknown): err is Error {
  return (
    err instanceof ConfigError ||
    err instanceof StoreUrlError ||
    err instanceof StoreUnavailableError ||
    err instanceof MetaUrlError ||
    err instanceof MetaUnavailableError
  );
}

/** `argv` starts at the verb (`add …`). Returns the exit code. */
export async function runAgentCli(argv: readonly string[], ioIn?: Partial<AgentCliIo>): Promise<number> {
  const io: AgentCliIo = { ...defaultIo(), ...ioIn };
  const [verb, ...rest] = argv;
  if (verb !== "add") {
    io.error(verb === undefined ? "draftmesh agent: give a verb." : `draftmesh agent: unknown verb '${verb}'.`);
    io.error(AGENT_USAGE);
    return 2;
  }
  const parsed = parseAddArgs(rest);
  if (!parsed.ok) {
    io.error(`draftmesh agent add: ${parsed.message}`);
    io.error(AGENT_USAGE);
    return 2;
  }
  const args = parsed.value;

  let meta: MetaStore | undefined;
  try {
    const config = await loadOssConfig({
      cwd: io.cwd,
      env: io.env,
      ...(args.configPath !== undefined ? { configPath: args.configPath } : {}),
    });
    // Decided before anything is written, so a refusal wastes no agent or token.
    const port = args.port ?? config.server.port;
    if (config.server.publicOrigin == null && port === 0) {
      io.error(PORT_ZERO_MESSAGE);
      return 2;
    }
    const origin = config.server.publicOrigin ?? `http://${urlHost(config.server.bind)}:${port}`;
    meta = await openMetaStore(config.meta.url, { baseDir: config.baseDir });

    let owner: MemberRecord | null;
    if (config.auth.provider === "none") {
      owner = await meta.ensureLocalOwner(localOwnerDisplayName());
    } else {
      owner = await credentialedOwner(meta);
      if (owner === null) {
        io.error(NO_OWNER_MESSAGE);
        return 2;
      }
    }

    const admin = createInstanceAdmin({ meta, publicOrigin: () => origin, providerKind: config.auth.provider });
    const created = await admin.createAgent({
      name: args.name,
      ...(args.role !== undefined ? { role: args.role } : {}),
      worksFor: owner.id,
      createdBy: owner.id,
    });
    io.log(`Added agent "${created.agent.name}" (role ${created.agent.role}). Connect it with:`);
    io.log(created.mcpCommand);
    io.log("The token is shown once.");
    return 0;
  } catch (err) {
    if (isOperatorError(err)) {
      io.error(err.message);
      return 2;
    }
    if (isInstanceAdminError(err)) {
      io.error(`draftmesh agent add: ${err.message}`);
      return 1;
    }
    io.error(`draftmesh agent add failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (meta !== undefined) {
      try {
        await meta.close();
      } catch {
        // Nothing more to do on the way out.
      }
    }
  }
}
