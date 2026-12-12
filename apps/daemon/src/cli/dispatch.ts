// ---------------------------------------------------------------------------
// The `draftmesh` CLI's dispatch (#998, #1407).
//
// DraftMesh is hosted-only (ADR-040): every command is a client of a
// DraftMesh site, chosen by `--origin`, DRAFTMESH_API_ORIGIN or a stored
// login (hosted-mode.ts). Nothing here starts, finds or talks to a process
// on this computer.
//
// The rule that keeps the entry light (#998): the only STATIC imports here
// are the argv parser, the version, the phase timer and the site selector,
// so `--version`, `--help` and a usage error evaluate nothing else. Every
// other command loads hosted-dispatch.ts, and through it only the modules
// it uses, with a dynamic `import()`. Never add a static import of a verb
// module — apps/daemon/test/cli-dispatch.test.ts holds the line.
// ---------------------------------------------------------------------------

import {
  formatCliHelp,
  formatUnknownCommandMessage,
  parseCliCommand,
  unknownArgument,
} from "./command.js";
import { DAEMON_VERSION } from "../version.js";
import { enablePhaseTiming, markPhase } from "./phases.js";
import { selectHostedMode } from "./hosted-mode.js";

/**
 * Runs one `draftmesh` invocation. Output goes to stdout/stderr and the exit
 * code to `process.exitCode`; it resolves once the command is done.
 */
export async function runCliMain(rawArgv: readonly string[]): Promise<void> {
  enablePhaseTiming(process.env);
  markPhase("entry");
  // A first pass without the stored login: help, version and a usage error
  // read no file at all.
  let selection = selectHostedMode(rawArgv, process.env, null);
  const argv = selection.argv;
  const command = parseCliCommand(argv);

  // A malformed `--origin` is a usage error whatever follows it, except a
  // request for help or the version, which touch no site.
  if (selection.kind === "invalid" && selection.source === "flag" && command !== "help" && command !== "version") {
    console.error(selection.message);
    process.exitCode = 2;
    return;
  }
  if (command === "unknown") {
    console.error(formatUnknownCommandMessage(unknownArgument(argv)));
    process.exitCode = 2;
    return;
  }
  // Help touches nothing and reports nothing about any site (#286).
  if (command === "help") {
    console.log(formatCliHelp(argv));
    return;
  }
  // #442: likewise touches nothing — the version of THIS installed build.
  if (command === "version") {
    console.log(DAEMON_VERSION);
    return;
  }

  // The self-hosted server in this folder (apps/daemon/src/oss/): no site, no stored login. The
  // SQLite warning filter loads first, before anything that links node:sqlite; the commands are
  // dynamic imports (a static one would pull them into every CLI call).
  if (command === "start" || command === "agent" || command === "init") {
    const rest = withoutFirst(argv, command);
    await import("../oss/quiet-sqlite-warning.js");
    if (command === "init") {
      const { runInitCli, ttyIo } = await import("../oss/init.js");
      process.exitCode = await runInitCli(rest, ttyIo());
      return;
    }
    if (command === "agent") {
      const { runAgentCli } = await import("../oss/agent-cli.js");
      process.exitCode = await runAgentCli(rest);
      return;
    }
    // A string-literal specifier, so esbuild follows it: the package bundle ships the server as a
    // lazy chunk, outside the CLI entry's static closure (p7-interfaces §5.3).
    const { runStartCli } = await import("../oss/start.js");
    process.exitCode = await runStartCli(rest);
    return;
  }

  // #1407: the credential `draftmesh login` stored (credentials.ts). Read
  // only here, never created: only `login` writes it. Its origin is the last
  // fallback for the site, and its token goes only to that origin.
  const { loadStoredCredential } = await import("./credentials.js");
  const stored = await loadStoredCredential(process.env, (message) => console.error(message));
  if (stored !== null) selection = selectHostedMode(rawArgv, process.env, stored);

  const { dispatchHostedCommand } = await import("./hosted-dispatch.js");
  markPhase("modules");
  await dispatchHostedCommand(selection, command);
}

/** `argv` without its first `word` (the subcommand), everything else in order. */
function withoutFirst(argv: readonly string[], word: string): string[] {
  const index = argv.indexOf(word);
  return index < 0 ? [...argv] : [...argv.slice(0, index), ...argv.slice(index + 1)];
}
