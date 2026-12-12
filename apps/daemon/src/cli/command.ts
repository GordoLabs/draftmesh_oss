// ---------------------------------------------------------------------------
// The `draftmesh` CLI's argument parser and help text (#190, #1407).
//
// DraftMesh is hosted-only (ADR-040): the CLI is a client of a DraftMesh
// site and nothing else. It never starts, finds or talks to a process on
// this computer. What lives here:
//
//   `--help` / `help` — print the command list and do NOTHING else (#286).
//   `--version` / `-v` — print the installed version and do nothing else (#442).
//   the document verbs (`ws`, `doc`, `marker`, `decide`), whose
//     own parser (verbs.ts) owns every flag after them;
//   `whoami`, `login`, `logout` — the account verbs.
//   `init`, `start`, `agent add` — the self-hosted server in this folder (apps/daemon/src/oss/), each
//     loaded by a dynamic import from dispatch.ts.
//
// A bare `draftmesh` prints the help: there is no daemon to become.
// ---------------------------------------------------------------------------

export type CliCommand =
  /** A document verb: `ws`, `doc`, `marker`, `decide`. */
  | "tool"
  | "whoami"
  | "login"
  | "logout"
  /** Run a self-hosted DraftMesh server here (oss/start.ts). */
  | "start"
  /** `agent add <name>`: add an agent to the self-hosted server here (oss/agent-cli.ts). */
  | "agent"
  /** Write draftmesh.config.yml for a folder (oss/init.ts). */
  | "init"
  | "help"
  | "version"
  | "unknown";

export const HELP_COMMAND = "help";
/** Either spelling, anywhere on the line: `draftmesh whoami --help` is a help request too. */
export const HELP_FLAGS: readonly string[] = ["--help", "-h"];
/** `draftmesh --version` / `-v` (#442). */
export const VERSION_FLAGS: readonly string[] = ["--version", "-v"];
/** Subcommands whose own parser owns every flag after them. */
const TOOL_COMMANDS: readonly string[] = ["ws", "doc", "marker", "decide"];
/** The other subcommands; any positional outside these and TOOL_COMMANDS is unknown. */
const KNOWN_COMMANDS: ReadonlySet<string> = new Set(["whoami", "login", "logout", "start", "agent", "init", HELP_COMMAND]);
/** The `agent` subcommand's verbs; any other verb is an unknown command. */
const AGENT_VERBS: readonly string[] = ["add"];

/**
 * Every subcommand, in the order help lists them. `formatUnknownCommandMessage`
 * and `HELP_TEXT` are both built from this so a new command cannot be added
 * to one and forgotten in the other.
 */
export const CLI_COMMANDS: ReadonlyArray<{ name: string; summary: string }> = [
  { name: "ws", summary: "List workspaces, read a workspace's map, export or import a workspace as a zip, and list deleted files." },
  { name: "doc", summary: "List, read, search, save, suggest, inspect, approve, rename, roll back, delete, and restore documents." },
  { name: "marker", summary: "Add, ask, answer, reply to, request sign-off on, and query review markers." },
  { name: "decide", summary: "Accept or reject a suggestion." },
  { name: "whoami", summary: "Show which DraftMesh site this CLI talks to, and who it acts as there." },
  { name: "login", summary: "Sign this CLI in to a DraftMesh server by approving it in a browser." },
  { name: "logout", summary: "Revoke the token `draftmesh login` stored, and forget it." },
  { name: "start", summary: "Run a self-hosted DraftMesh server here (draftmesh.config.yml, or defaults)." },
  { name: "agent", summary: "Add an agent to the self-hosted server and print its MCP connection command." },
  { name: "init", summary: "Write draftmesh.config.yml for a folder: where documents live, who signs in, which port." },
  { name: HELP_COMMAND, summary: "Print this text." },
];

export const USAGE = `Usage: draftmesh [--origin <url>] <${CLI_COMMANDS.map((c) => c.name).join("|")}>`;

/** What `--help`, `-h`, `help` and a bare `draftmesh` print — and nothing else happens. */
export const HELP_TEXT = [
  "DraftMesh — the command line for shared documents and review on a DraftMesh site.",
  "",
  USAGE,
  "",
  ...CLI_COMMANDS.map((c) => `  ${c.name.padEnd(14)}${c.summary}`),
  "",
  "Options:",
  `  ${"-h, --help".padEnd(20)}Print this text and exit.`,
  `  ${"-v, --version".padEnd(20)}Print the installed DraftMesh version and exit.`,
  `  ${"--json".padEnd(20)}Print machine-readable output.`,
  `  ${"--fields <paths>".padEnd(20)}(document commands, --json) Select comma-separated dot paths.`,
  `  ${"--max-chars <count>".padEnd(20)}(document commands) Bound the preview; report original UTF-8 bytes when truncated.`,
  `  ${"--ws <workspace>".padEnd(20)}The workspace, by id or name (or set DRAFTMESH_WS); \`draftmesh ws list\` shows them.`,
  `  ${"--agent <name>".padEnd(20)}Label calls with this assistant name. Writes are attributed to the credential.`,
  `  ${"--origin <url>".padEnd(20)}First argument only: the DraftMesh site to use for this call.`,
  "",
  "Which site, and which credential:",
  "run `draftmesh login` once to sign in from a browser; it stores a personal API token for that",
  "site. Or set DRAFTMESH_API_ORIGIN (or start with `draftmesh --origin <url>`) to the DraftMesh site,",
  "and DRAFTMESH_API_TOKEN to a dm_pat_ personal API token or dm_agt_ agent credential (leave it",
  "unset when a proxy attaches the credential). DRAFTMESH_API_TOKEN wins over a stored login.",
  "",
  "Each document command documents its own flags: `draftmesh <command> <verb> --help`",
  "(for example `draftmesh marker ask --help`).",
].join("\n");

const WHOAMI_HELP_TEXT = [
  "Usage: draftmesh whoami [--json] [--agent <name>]",
  "",
  "Show the DraftMesh site this CLI talks to, where its credential came from, and who that",
  "credential acts as there (GET /v1/identity). Never prints the token.",
  "",
  "Options:",
  "  --json          Print machine-readable output.",
  "  --agent <name>  Say whether this name matches the agent the token writes as.",
  "  -h, --help      Print this help and exit without contacting DraftMesh.",
  "",
  "Environment: DRAFTMESH_API_ORIGIN and DRAFTMESH_API_TOKEN; otherwise the login `draftmesh login` stored.",
].join("\n");

const LOGIN_HELP_TEXT = [
  "Usage: draftmesh login [--origin <url>] [--no-browser] [--json]",
  "",
  "Sign this CLI in to a DraftMesh server. It prints a link and opens it in your browser; sign in",
  "there if asked and approve the request. DraftMesh then gives this CLI a personal API token with",
  "your role on that server (90 days), named after this computer, and this CLI stores it in",
  "~/.draftmesh/credentials.json (DRAFTMESH_STATE_DIR moves it), readable only by you. The token is",
  "listed, and can be revoked, in Settings in the DraftMesh web app. Signing in again replaces it.",
  "The stored token is sent only to the server it was created for.",
  "",
  "A person runs this: it needs someone to approve it in a browser on this computer.",
  "In a sandbox or CI set DRAFTMESH_API_ORIGIN and DRAFTMESH_API_TOKEN instead.",
  "DRAFTMESH_API_TOKEN wins over a stored login.",
  "",
  "Options:",
  "  --origin <url>      The DraftMesh server (default: DRAFTMESH_API_ORIGIN, the stored login's site,",
  "                      or http://127.0.0.1:4400).",
  "  --no-browser        Only print the link; open it yourself. DRAFTMESH_NO_BROWSER=1 does the same.",
  "  --json              Print the result as one JSON line (never the token).",
  "  -h, --help          Print this help and exit.",
].join("\n");

const LOGOUT_HELP_TEXT = [
  "Usage: draftmesh logout",
  "",
  "Revoke the personal API token `draftmesh login` stored, on the server it was created for, and",
  "delete ~/.draftmesh/credentials.json. If the server cannot be reached the file is still deleted,",
  "and the token stays valid until it expires or you revoke it in Settings in the DraftMesh web app.",
  "DRAFTMESH_API_TOKEN is not touched: unset it yourself.",
  "",
  "Options:",
  "  -h, --help    Print this help and exit.",
].join("\n");

const START_HELP_TEXT = [
  "Usage: draftmesh start [--config <path>] [--port <0-65535>]",
  "",
  "Run a self-hosted DraftMesh server in this folder until Ctrl-C. Settings come from",
  "draftmesh.config.yml here (or --config, or DRAFTMESH_CONFIG) and DRAFTMESH_* environment",
  "variables; with none it listens on http://127.0.0.1:4400 with one workspace named after this",
  "folder, kept in memory (temp:). Its own records live in .draftmesh/meta.db.",
  "",
  "Options:",
  "  --config <path>  The config file to load.",
  "  --port <n>       Listen on this port (0 = any free port); wins over server.port and DRAFTMESH_PORT.",
  "  -h, --help       Print this help and exit.",
].join("\n");

const INIT_HELP_TEXT = [
  "Usage: draftmesh init [--dir <path>] [--store <url>] [--auth none|builtin] [--port <1-65535>]",
  "                      [--public-origin <https-url>] [--name <workspace>] [--force] [--yes]",
  "",
  "Write draftmesh.config.yml for a folder. In a terminal it asks three questions: where your",
  "documents live, who signs in, and which port. Each flag answers its question; --yes takes the",
  "default for the rest and asks nothing. Then run `draftmesh start` in that folder.",
  "",
  "Options:",
  "  --dir <path>              The folder to write the file in (default: this folder).",
  "  --store <url>             Where documents live: file:<path>, temp:, s3://…, github://… or",
  "                            postgres://… (default: file:., this folder's own .md files).",
  "  --auth none|builtin       none: only you, on this computer, with no sign-in (default).",
  "                            builtin: people with email-and-password accounts you create.",
  "                            For OIDC or WorkOS, edit draftmesh.config.yml; see docs/configuration.md.",
  "  --port <1-65535>          The port to listen on (default: 4400).",
  "  --public-origin <url>     With --auth builtin: the public https address people reach it at;",
  "                            the server then listens on every interface (0.0.0.0).",
  "  --name <workspace>        The workspace's name (default: the folder's name).",
  "  --force                   Replace an existing draftmesh.config.yml.",
  "  --yes                     Take the default for every question no flag answers.",
  "  -h, --help                Print this help and exit.",
].join("\n");

const AGENT_HELP_TEXT = [
  "Usage: draftmesh agent add <name> [--role reader|reviewer|collaborator] [--config <path>] [--port <1-65535>]",
  "",
  "Add an agent to the self-hosted server in this folder (running or not) and print the",
  "`claude mcp add` command that connects an MCP client to it. The token in that command is",
  "shown once. The default role is collaborator.",
  "",
  "Options:",
  "  --role <role>    reader, reviewer or collaborator.",
  "  --config <path>  The server's config file (default: draftmesh.config.yml here).",
  "  --port <port>    The port the server listens on, when `draftmesh start --port` overrode",
  "                   the configured one (ignored when server.publicOrigin is set).",
  "  -h, --help       Print this help and exit.",
].join("\n");

/** The help for `argv`: an account verb's own, else the command list. */
export function formatCliHelp(argv: readonly string[]): string {
  const command = firstPositional(argv);
  if (command === "whoami") return WHOAMI_HELP_TEXT;
  if (command === "login") return LOGIN_HELP_TEXT;
  if (command === "logout") return LOGOUT_HELP_TEXT;
  if (command === "start") return START_HELP_TEXT;
  if (command === "agent") return AGENT_HELP_TEXT;
  if (command === "init") return INIT_HELP_TEXT;
  return HELP_TEXT;
}

/** Flags whose next argument is their value, never a positional. */
const VALUE_FLAGS = new Set([
  "--ws", "--agent", "--max-chars", "--fields", "--query", "--out", "--origin",
  // `start` / `agent add` / `init`.
  "--config", "--role", "--port", "--dir", "--store", "--auth", "--public-origin", "--name",
]);

/** Every argument that is not a flag or a flag's value, in order. */
export function positionals(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined || arg.startsWith("-")) continue;
    const previous = argv[index - 1];
    if (previous !== undefined && VALUE_FLAGS.has(previous)) continue;
    out.push(arg);
  }
  return out;
}

/** The first argument that is not a flag — the subcommand slot. */
export function firstPositional(argv: readonly string[]): string | null {
  return positionals(argv)[0] ?? null;
}

/**
 * The subcommand `argv` names. Anything that is not one is a usage error
 * rather than a guess.
 *
 * The help FLAGS are checked before the positional slot: `--help` starts with
 * a dash, so `firstPositional` skips it (#286). A document verb's `--help`
 * goes to that verb's own parser, which prints the verb's help.
 */
export function parseCliCommand(argv: readonly string[]): CliCommand {
  const positional = firstPositional(argv);
  const toolCommand = positional !== null && TOOL_COMMANDS.includes(positional);
  // A removed or mistyped command is refused even beside --help or --version
  // (#1407): `draftmesh doctor --help` printing the command list would read as
  // `doctor` still existing.
  if (positional !== null && !toolCommand && !KNOWN_COMMANDS.has(positional)) return "unknown";
  // `agent` takes a verb; `agent <anything else>` is a command that does not exist.
  if (positional === "agent") {
    const verb = positionals(argv)[1];
    if (verb !== undefined && !AGENT_VERBS.includes(verb)) return "unknown";
  }
  if (argv.some((arg) => HELP_FLAGS.includes(arg))) {
    return toolCommand ? "tool" : "help";
  }
  // #442: `--version` is checked before the positional slot for the same
  // reason `--help` is.
  if (!toolCommand && argv.some((arg) => VERSION_FLAGS.includes(arg))) return "version";
  // A bare `draftmesh` asks for nothing but the help; any lone flag is a typo
  // or a guess, and is refused.
  if (positional === null) return argv.length === 0 ? "help" : "unknown";
  if (toolCommand) return "tool";
  if (positional === "whoami" || positional === "login" || positional === "logout") return positional;
  if (positional === "start" || positional === "agent" || positional === "init") return positional;
  if (positional === HELP_COMMAND) return "help";
  return "unknown";
}

export function formatUnknownCommandMessage(arg: string): string {
  const what = arg.startsWith("-") ? "option" : "command";
  return `draftmesh: unknown ${what} '${arg}'\n${USAGE}\nRun \`draftmesh --help\` for what each command does.`;
}

/** What `unknown` refused: the stray subcommand, or else the first stray flag. */
export function unknownArgument(argv: readonly string[]): string {
  return firstPositional(argv) ?? argv.find((arg) => arg.startsWith("-")) ?? argv[0] ?? "";
}
