// ---------------------------------------------------------------------------
// #1001, #1407: what each CLI command does once a DraftMesh site is chosen.
//
// DraftMesh is hosted-only (ADR-040), so this is every command but help,
// version and an unknown one (dispatch.ts answers those without loading this
// module): the document verbs `ws`, `doc`, `marker`, `decide` over the
// hosted `/v1` routes, `whoami`,
// which reads `GET /v1/identity`, and `login` / `logout`.
// ---------------------------------------------------------------------------

import * as fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { sanitizeAgentName } from "@draftmesh/mcp/identity";
import { CLI_AGENT_ENV as AGENT_ENV, CLI_AGENT_FLAG as AGENT_FLAG } from "./agent-name.js";
import type { CliCommand } from "./command.js";
import { API_ORIGIN_ENV, API_TOKEN_ENV, describeHostedTarget, ORIGIN_FLAG } from "./hosted-mode.js";
import { HOSTED_NO_WORKSPACE_MESSAGE } from "./workspace.js";
import type { HostedSelection, HostedTarget } from "./hosted-mode.js";
import { cliUserAgentHeader } from "./user-agent.js";

/** The commands this module runs: everything but what dispatch.ts answers itself. */
export type HostedCommand = Exclude<CliCommand, "help" | "version" | "unknown" | "start" | "agent" | "init">;

/** No --origin, no DRAFTMESH_API_ORIGIN and no stored credential: say how to choose a site. */
export const NOT_CONFIGURED_MESSAGE =
  "draftmesh: no DraftMesh site is configured. Run `draftmesh login` to sign in from a browser, " +
  `or set ${API_ORIGIN_ENV} to the site (for example https://docs.example.com) and ${API_TOKEN_ENV} ` +
  `to a personal API token from Account → API tokens in the DraftMesh web app, or start the command with \`${ORIGIN_FLAG} <url>\`.`;


/**
 * The read ledger (`doc read --out` → `doc save --from`). Not under
 * ~/.draftmesh: a versionId here is the hosted site's, and creating
 * ~/.draftmesh in a container would also erase the "container with no
 * DraftMesh state" signal sign-in refusal relies on (#1002). Per user and per origin, under XDG_RUNTIME_DIR where there is one,
 * else the system temp directory.
 *
 * A shared temp directory is someone else's to pre-create, so the per-user
 * root is used only when it is a real directory this user owns that nobody
 * else can enter. Otherwise this invocation gets a fresh private directory:
 * nothing is read from a place another user controls, at the cost of the
 * ledger not outliving the run (`doc save --from` then asks for
 * `--base-version-id`).
 */
export async function hostedStateDir(origin: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const uid = (() => {
    try {
      return os.userInfo().uid;
    } catch {
      return -1;
    }
  })();
  const base = env["XDG_RUNTIME_DIR"] !== undefined && env["XDG_RUNTIME_DIR"] !== "" ? env["XDG_RUNTIME_DIR"] : os.tmpdir();
  const root = path.join(base, `draftmesh-hosted-${uid === -1 ? "user" : uid}`);
  const key = crypto.createHash("sha256").update(origin).digest("hex").slice(0, 16);
  try {
    await fsPromises.mkdir(root, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const stat = await fsPromises.lstat(root);
    const posix = process.platform !== "win32" && uid !== -1;
    const private_ =
      stat.isDirectory() && !stat.isSymbolicLink() && (!posix || (stat.uid === uid && (stat.mode & 0o077) === 0));
    if (private_) return path.join(root, key);
  } catch {
    // Fall through to a fresh directory.
  }
  return fsPromises.mkdtemp(path.join(os.tmpdir(), "draftmesh-hosted-"));
}

/**
 * Run `command` against the site `selection` chose. Exit codes land on
 * `process.exitCode`; nothing here throws for a refused or failed call.
 */
export async function dispatchHostedCommand(selection: HostedSelection, command: HostedCommand): Promise<void> {
  const { argv } = selection;

  // #1407: `login` runs with nothing configured — it is how a site and a
  // token get configured — and `logout` acts on the stored login alone.
  if (command === "login" || command === "logout") {
    process.exitCode = await runAccountCommand(selection, command);
    return;
  }

  // #1407: a document verb's help (`doc read --help`, a lone `ws`) touches
  // no site, so it prints with nothing configured — as `draftmesh --help` does.
  if (command === "tool") {
    // #1407 Phase 2 (D11): `ws export` / `ws import` are plain HTTP verbs
    // with their own help, outside the tool-projected verb registry.
    const { workspaceArchiveVerb, workspaceArchiveHelp } = await import("./workspace-archive.js");
    const archiveVerb = workspaceArchiveVerb(argv);
    if (archiveVerb !== null && argv.some((arg) => arg === "--help" || arg === "-h")) {
      console.log(workspaceArchiveHelp(archiveVerb));
      return;
    }
    // #1648 (spec §4.6): `doc delete` / `doc restore` / `ws deleted`, the same way.
    const { docDeleteVerb, docDeleteHelp } = await import("./doc-delete.js");
    const deleteVerb = docDeleteVerb(argv);
    if (deleteVerb !== null && argv.some((arg) => arg === "--help" || arg === "-h")) {
      console.log(docDeleteHelp(deleteVerb));
      return;
    }
    const { resolveVerbHelp } = await import("./verbs.js");
    const help = resolveVerbHelp(argv);
    if (help !== null) {
      if (help.exitCode === 0) {
        console.log(help.help);
      } else {
        console.error(help.message);
        process.exitCode = help.exitCode;
      }
      return;
    }
  }

  if (selection.kind === "invalid") {
    console.error(selection.message);
    process.exitCode = 2;
    return;
  }
  if (selection.kind === "unconfigured") {
    console.error(NOT_CONFIGURED_MESSAGE);
    process.exitCode = 2;
    return;
  }
  const { target } = selection;

  if (command === "whoami") {
    process.exitCode = await runHostedWhoami(target, argv.includes("--json"), declaredAgentName(argv, process.env));
    return;
  }

  if (command !== "tool") {
    // Exhaustiveness: a new command that lands in parseCliCommand without a
    // branch here fails to compile.
    const unhandled: never = command;
    throw new Error(`draftmesh: no dispatch for command ${String(unhandled)}`);
  }

  try {
    const [{ createHostedToolClient }, { resolveCliAgentName }] = await Promise.all([
      import("./hosted-client.js"),
      import("./agent-name.js"),
    ]);
    const connect = async (agentName: string) =>
      createHostedToolClient({ target, agentName, env: process.env });
    const archive = await import("./workspace-archive.js");
    if (archive.workspaceArchiveVerb(argv) !== null) {
      // Not an MCP tool (a zip of up to 1 GiB does not belong on the tool
      // list): the same bearer credential and agent label over a plain /v1
      // request, the archive streamed from and to disk (#1506).
      const { hostedFetch, unauthorizedHint } = await import("./hosted-client.js");
      const route = hostedFetch(target.origin, process.env);
      try {
        const outcome = await archive.runWorkspaceArchive(argv, {
          target,
          fetch: route.fetch,
          agentName: resolveCliAgentName(argv),
          log: (message) => console.log(message),
          warn: (message) => console.error(message),
          unauthorizedHint,
        });
        process.exitCode = outcome.exitCode;
      } finally {
        await route.close();
      }
    } else if ((await import("./doc-delete.js")).docDeleteVerb(argv) !== null) {
      // #1648: no MCP tool exists for delete or restore (agents cannot do
      // either), so these are plain /v1 requests too.
      const [{ runDocDelete }, { hostedFetch, unauthorizedHint }] = await Promise.all([
        import("./doc-delete.js"),
        import("./hosted-client.js"),
      ]);
      const route = hostedFetch(target.origin, process.env);
      try {
        const outcome = await runDocDelete(argv, {
          target,
          fetch: route.fetch,
          agentName: resolveCliAgentName(argv),
          env: process.env,
          log: (message) => console.log(message),
          warn: (message) => console.error(message),
          unauthorizedHint,
        });
        process.exitCode = outcome.exitCode;
      } finally {
        await route.close();
      }
    } else {
      const { runCliVerb } = await import("./verbs.js");
      const outcome = await runCliVerb(argv, {
        env: process.env,
        cwd: process.cwd(),
        stateDir: await hostedStateDir(target.origin),
        agentName: resolveCliAgentName(argv),
        realpath: (value) => fsPromises.realpath(value),
        writeFile: (filePath, content) => fsPromises.writeFile(filePath, content, "utf8"),
        now: () => new Date(),
        readFile: (filePath) => fsPromises.readFile(filePath, "utf8"),
        readStdin: async () => {
          const chunks: Buffer[] = [];
          for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
          return Buffer.concat(chunks).toString("utf8");
        },
        connect,
        log: (message) => console.log(message),
        warn: (message) => console.error(message),
        write: (text) => { process.stdout.write(text); },
        noWorkspaceMessage: HOSTED_NO_WORKSPACE_MESSAGE,
      });
      process.exitCode = outcome.exitCode;
    }
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

/**
 * `login` / `logout` (login.ts). The site `login` signs in to: its own
 * `--origin`, else the one this invocation selected (`--origin` first,
 * DRAFTMESH_API_ORIGIN, a stored login), else DEFAULT_LOGIN_ORIGIN.
 * `logout` ignores the selection: it revokes the stored token on the site it
 * was minted for.
 */
async function runAccountCommand(selection: HostedSelection, command: "login" | "logout"): Promise<number> {
  const login = await import("./login.js");
  if (command === "logout") {
    const parsed = login.parseLogoutArgs(selection.argv);
    if (!parsed.ok) {
      console.error(parsed.message);
      return 2;
    }
  }
  const args = command === "login" ? login.parseLoginArgs(selection.argv) : null;
  if (args !== null && !args.ok) {
    console.error(args.message);
    return 2;
  }
  let origin: string = login.DEFAULT_LOGIN_ORIGIN;
  if (args !== null && args.origin !== null) {
    origin = args.origin;
  } else if (command === "login" && selection.kind === "invalid" && selection.source !== "credentials") {
    console.error(selection.message);
    return 2;
  } else if (selection.kind === "hosted") {
    origin = selection.target.origin;
  }
  const { deps, close } = await login.defaultLoginDeps(process.env);
  try {
    return command === "login"
      ? await login.runLogin(
          { origin, openBrowser: args !== null && args.ok ? args.openBrowser : true, json: args !== null && args.ok ? args.json : false },
          deps
        )
      : await login.runLogout(deps);
  } finally {
    await close();
  }
}

interface HostedIdentity {
  principalId?: string;
  displayName?: string;
  principalKind?: string;
  apiToken?: {
    name?: string;
    workspaceId?: string | null;
    capability?: string;
    expiresAt?: string;
    /** #1169 D8: the personal agent this token writes as; null = unbound, absent = an older host. */
    agent?: { id?: string; principalId?: string; name?: string } | null;
  };
}

/** An agent name the caller declared, by flag or by variable — never a harness sniff or the default label. */
export interface DeclaredAgentName {
  name: string;
  source: "flag" | "env";
}

export function declaredAgentName(argv: readonly string[], env: NodeJS.ProcessEnv): DeclaredAgentName | null {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    const value = arg === AGENT_FLAG ? argv[index + 1] : arg.startsWith(`${AGENT_FLAG}=`) ? arg.slice(AGENT_FLAG.length + 1) : undefined;
    // The first --agent decides, as resolveCliAgentName reads it.
    if (arg === AGENT_FLAG || arg.startsWith(`${AGENT_FLAG}=`)) {
      const name = sanitizeAgentName(value);
      if (name !== undefined) return { name, source: "flag" };
      break;
    }
  }
  const fromEnv = sanitizeAgentName(env[AGENT_ENV]);
  return fromEnv === undefined ? null : { name: fromEnv, source: "env" };
}

function boundAgentName(identity: HostedIdentity): string | null {
  const agent = identity.apiToken?.agent;
  return agent !== null && agent !== undefined && typeof agent.name === "string" ? agent.name : null;
}

/** #1169 D8: who this token's writes are stamped as, or null when the identity is not a personal API token's. */
export function formatWritesAs(identity: HostedIdentity): string | null {
  const token = identity.apiToken;
  if (token === undefined) return null;
  const bound = boundAgentName(identity);
  return bound !== null
    ? `Writes appear as: ${bound} (AI) on behalf of ${identity.displayName ?? "(no name)"}`
    : `Writes appear as: ${token.name ?? ""} (API token)`;
}

/**
 * #1169 D8: said once, by whoami, when the declared agent
 * name is not what this token writes as. The token door stamps writes from
 * the credential; the name only labels the harness. A bound name matches
 * whole ("Jig — Tomasz Nowak") or by its typed part ("Jig").
 */
export function formatAgentFlagNotice(declared: DeclaredAgentName | null, identity: HostedIdentity): string | null {
  const token = identity.apiToken;
  if (declared === null || token === undefined) return null;
  const bound = boundAgentName(identity);
  if (bound !== null && (declared.name === bound || bound.startsWith(`${declared.name} — `))) return null;
  const said = declared.source === "flag" ? `${AGENT_FLAG} "${declared.name}"` : `${AGENT_ENV}="${declared.name}"`;
  const writesAs = bound !== null ? `${bound}, the personal agent this token is bound to` : `${token.name ?? ""} (API token)`;
  return (
    `${said} does not rename hosted work: this token's writes appear as ${writesAs}. ` +
    "A token can be bound to a personal agent in Account → API tokens."
  );
}

export function formatHostedWhoami(target: HostedTarget, identity: HostedIdentity, declared: DeclaredAgentName | null = null): string {
  const lines = [
    `DraftMesh ${describeHostedTarget(target)}.`,
    `Acting as ${identity.displayName ?? "(no name)"} (${identity.principalKind ?? "unknown"} ${identity.principalId ?? ""}).`.replace(" )", ")"),
  ];
  const token = identity.apiToken;
  if (token !== undefined) {
    lines.push(
      `Token "${token.name ?? ""}": ${token.capability ?? "unknown"} capability, ` +
        (token.workspaceId === null || token.workspaceId === undefined
          ? "every workspace the account can reach"
          : `bound to workspace ${token.workspaceId}`) +
        (token.expiresAt === undefined ? "." : `, expires ${token.expiresAt}.`)
    );
  }
  const writesAs = formatWritesAs(identity);
  if (writesAs !== null) lines.push(writesAs);
  const notice = formatAgentFlagNotice(declared, identity);
  if (notice !== null) lines.push(notice);
  return lines.join("\n");
}

type IdentityRead = { ok: true; body: HostedIdentity & Record<string, unknown> } | { ok: false; message: string };

async function readHostedIdentity(target: HostedTarget, timeoutMs: number): Promise<IdentityRead> {
  const { hostedFetch } = await import("./hosted-client.js");
  const route = hostedFetch(target.origin, process.env);
  try {
    const response = await route.fetch(new URL("/v1/identity", target.origin), {
      headers: {
        Accept: "application/json",
        ...cliUserAgentHeader(),
        ...(target.token === null ? {} : { Authorization: `Bearer ${target.token}` }),
      },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body: unknown = await response.json().catch(() => null);
    if (!response.ok || body === null || typeof body !== "object") {
      const message =
        body !== null && typeof body === "object" && typeof (body as Record<string, unknown>)["message"] === "string"
          ? String((body as Record<string, unknown>)["message"])
          : `HTTP ${response.status}`;
      return { ok: false, message };
    }
    return { ok: true, body: body as HostedIdentity & Record<string, unknown> };
  } finally {
    await route.close();
  }
}

async function runHostedWhoami(target: HostedTarget, json: boolean, declared: DeclaredAgentName | null): Promise<number> {
  try {
    const read = await readHostedIdentity(target, 30_000);
    if (!read.ok) {
      console.error(`DraftMesh ${describeHostedTarget(target)}: not signed in (${read.message}).`);
      return 1;
    }
    const body = read.body;
    if (json) {
      const writesAs = formatWritesAs(body);
      const notice = formatAgentFlagNotice(declared, body);
      console.log(JSON.stringify({
        mode: "hosted",
        origin: target.origin,
        credential: target.token === null ? "none" : target.token.startsWith("dm_agt_") ? "registered_agent" : "personal_api_token",
        identity: body,
        ...(writesAs !== null ? { writesAs: writesAs.slice("Writes appear as: ".length) } : {}),
        ...(notice !== null ? { agentNotice: notice } : {}),
      }));
    } else {
      console.log(formatHostedWhoami(target, body, declared));
    }
    return 0;
  } catch (error: unknown) {
    console.error(`Could not reach DraftMesh at ${target.origin}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
