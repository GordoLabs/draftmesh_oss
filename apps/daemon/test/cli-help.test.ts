import { describe, expect, it } from "vitest";
import { CLI_COMMANDS, formatCliHelp, HELP_TEXT, parseCliCommand, USAGE } from "../src/cli/command.js";
import { formatVerbHelp } from "../src/cli/verbs.js";

describe("CLI help (#737, #1407)", () => {
  it("lists only the hosted CLI's commands", () => {
    expect(CLI_COMMANDS.map((c) => c.name)).toEqual([
      "ws", "doc", "marker", "decide", "whoami", "login", "logout", "start", "agent", "init", "help",
    ]);
    for (const command of CLI_COMMANDS) expect(HELP_TEXT).toContain(`  ${command.name.padEnd(14)}${command.summary}`);
    expect(HELP_TEXT).toContain(USAGE);
    expect(HELP_TEXT).toContain("DRAFTMESH_API_ORIGIN");
    expect(HELP_TEXT).toContain("DRAFTMESH_API_TOKEN");
    // Nothing of the local daemon survives in the help.
    for (const gone of ["open", "status", "stop", "restart", "update", "watch", "sync", "doctor", "setup", "skills", "cloud", "daemon"]) {
      expect(HELP_TEXT, gone).not.toMatch(new RegExp(`\\b${gone}\\b`, "u"));
    }
    for (const gone of ["usage-ping", "DRAFTMESH_STATE_DIR", "--verbose", "(no command)"]) expect(HELP_TEXT).not.toContain(gone);
  });

  it.each(["login", "whoami", "logout"])("gives %s its own help without dispatching it", (command) => {
    const argv = [command, "--help"];
    expect(parseCliCommand(argv)).toBe("help");
    const help = formatCliHelp(argv);
    expect(help).toContain(`Usage: draftmesh ${command}`);
    expect(help).not.toBe(HELP_TEXT);
    expect(help).not.toContain("--fields");
    expect(help).not.toContain("--max-chars");
  });

  it("documents login's browser approval, its stored token and logout's revoke (#1407)", () => {
    const login = formatCliHelp(["login", "-h"]);
    expect(login).toContain("--origin <url>");
    expect(login).toContain("--no-browser");
    expect(login).toContain("credentials.json");
    expect(login).toContain("In a sandbox or CI set DRAFTMESH_API_ORIGIN and DRAFTMESH_API_TOKEN instead.");
    expect(login).not.toContain("--capability");
    expect(login).not.toContain("draft" + "mesh.com");
    expect(login).not.toContain("Account menu → API tokens");
    expect(formatCliHelp(["logout", "-h"])).toContain("Revoke");
    expect(HELP_TEXT).not.toContain("Not available yet");
  });

  it("parses the surviving commands, a bare call as help, and refuses the rest", () => {
    expect(parseCliCommand([])).toBe("help");
    expect(parseCliCommand(["help"])).toBe("help");
    expect(parseCliCommand(["--version"])).toBe("version");
    expect(parseCliCommand(["-v"])).toBe("version");
    expect(parseCliCommand(["whoami", "--json"])).toBe("whoami");
    expect(parseCliCommand(["login"])).toBe("login");
    expect(parseCliCommand(["logout"])).toBe("logout");
    expect(parseCliCommand(["--agent", "Aria", "whoami"])).toBe("whoami");
    expect(parseCliCommand(["ws", "list"])).toBe("tool");
    expect(parseCliCommand(["decide", "--help"])).toBe("tool");
    for (const argv of [
      ["--verbose"], ["open"], ["status"], ["stop"], ["restart"], ["watch"], ["sync"], ["doctor"],
      ["setup"], ["update"], ["usage-ping"], ["cloud", "connect"], ["skills", "sync"], ["task", "complete"],
      ["diagnostic", "health"], ["agent", "whoami"], ["people", "list"], ["--frobnicate"],
      // Gone is gone, not hidden behind a help or version flag.
      ["status", "--help"], ["doctor", "-h"], ["open", "-v"], ["skills", "sync", "--help"],
    ]) {
      expect(parseCliCommand(argv), argv.join(" ")).toBe("unknown");
    }
  });

  it("Phase 4: the summaries and group help name the decision verbs", () => {
    const summary = (name: string) => CLI_COMMANDS.find((c) => c.name === name)?.summary;
    expect(summary("doc")).toBe("List, read, search, save, suggest, inspect, approve, rename, roll back, delete, and restore documents.");
    expect(summary("marker")).toBe("Add, ask, answer, reply to, request sign-off on, and query review markers.");
    expect(summary("decide")).toBe("Accept or reject a suggestion.");
    const doc = formatVerbHelp(["doc", "--help"]) ?? "";
    for (const verb of ["approve", "rename", "rollback", "delete", "restore"]) expect(doc, verb).toMatch(new RegExp(`^  ${verb} `, "mu"));
    expect(formatVerbHelp(["marker", "--help"]) ?? "").toMatch(/^ {2}sign-off +Request sign-off$/mu);
    const signOff = formatVerbHelp(["marker", "sign-off", "--help"]) ?? "";
    expect(signOff).toContain("Usage: draftmesh marker sign-off <path>");
    expect(signOff).toContain("--requires <requires>");
    expect(signOff).not.toContain("Not available to the DraftMesh CLI");
    expect(formatVerbHelp(["doc", "rollback", "--help"])).toContain("Usage: draftmesh doc rollback <path> <versionId>");
    expect(formatVerbHelp(["doc", "rename", "--help"])).toContain("Usage: draftmesh doc rename <from> <to>");
    expect(formatVerbHelp(["doc", "approve", "--help"])).toContain("--decision <decision>");
  });

  it("#1581/#1586: --ws and --agent say what they do on the hosted service", () => {
    expect(HELP_TEXT).not.toContain("current folder");
    expect(HELP_TEXT).toContain("DRAFTMESH_WS");
    expect(HELP_TEXT).toContain("Writes are attributed to the credential.");
  });

  it("preserves top-level help and tool verb help with output controls", () => {
    expect(formatCliHelp(["--help"])).toBe(HELP_TEXT);
    const argv = ["--fields", "content", "doc", "read", "--help"];
    expect(parseCliCommand(argv)).toBe("tool");
    expect(formatVerbHelp(argv)).toContain("Usage: draftmesh doc read");
    expect(formatVerbHelp(argv)).toContain("--fields <paths>");
    // `memory` is gone: an unknown command, not a group.
    expect(parseCliCommand(["memory", "recall", "--help"])).toBe("unknown");
  });
});
