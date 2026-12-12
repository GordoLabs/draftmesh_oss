import { lstat, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultWorkspaceName, loadOssConfig } from "../../src/oss/config.js";
import { formatCliHelp, HELP_TEXT, parseCliCommand, positionals } from "../../src/cli/command.js";
import { buildConfigYaml, CONFIG_FILE_NAME, runInitCli, type InitIo } from "../../src/oss/init.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "dm-init-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface Collected {
  io: InitIo;
  out: string[];
  err: string[];
  asked: string[];
}

function collect(answers?: string[]): Collected {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const io: InitIo = { stdout: (l) => out.push(l), stderr: (l) => err.push(l) };
  if (answers !== undefined) {
    const queue = [...answers];
    io.prompt = async (question) => {
      asked.push(question);
      if (queue.length === 0) throw new Error(`unexpected question: ${question}`);
      return queue.shift()!;
    };
  }
  return { io, out, err, asked };
}

async function init(argv: string[], answers?: string[]): Promise<Collected & { code: number }> {
  const c = collect(answers);
  const code = await runInitCli(argv, c.io, { cwd: dir });
  return { ...c, code };
}

const target = (): string => path.join(dir, CONFIG_FILE_NAME);
const load = () => loadOssConfig({ cwd: dir, env: {} });

async function noTmpLeft(): Promise<void> {
  expect((await readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
}

describe("draftmesh init — flags", () => {
  it("--yes in an empty folder writes the defaults", async () => {
    const r = await init(["--yes"]);
    expect(r.code).toBe(0);
    const cfg = await load();
    expect(cfg.configPath).toBe(target());
    expect(cfg.auth.provider).toBe("none");
    expect(cfg.server.port).toBe(4400);
    expect(cfg.server.bind).toBe("127.0.0.1");
    expect(cfg.server.publicOrigin).toBeNull();
    expect(cfg.workspaces).toEqual([{ name: defaultWorkspaceName(dir), store: "file:." }]);
    expect(r.out[0]).toBe(`Wrote ${target()}`);
    expect(r.out.at(-1)).toBe("Add an agent:    draftmesh agent add <name>");
    expect(r.out.join("\n")).not.toContain("first account");
    expect((await lstat(target())).mode & 0o777).toBe(0o644 & ~process.umask());
    await noTmpLeft();
  });

  it("flags answer their questions, and a name with ':' and '#' round-trips", async () => {
    const r = await init(["--store", "temp:", "--auth", "builtin", "--port", "4555", "--name", "Team: Docs #1", "--yes"]);
    expect(r.code).toBe(0);
    const cfg = await load();
    expect(cfg.workspaces).toEqual([{ name: "Team: Docs #1", store: "temp:" }]);
    expect(cfg.server.port).toBe(4555);
    expect(cfg.auth.provider).toBe("builtin");
    expect(cfg.server.bind).toBe("127.0.0.1");
    expect(cfg.server.publicOrigin).toBeNull();
    expect(r.out).toContain("Then open the link it prints to create the first account.");
  });

  it("--auth builtin --public-origin binds every interface with that origin", async () => {
    const r = await init(["--auth", "builtin", "--public-origin", "https://docs.example.com", "--yes"]);
    expect(r.code).toBe(0);
    const cfg = await load();
    expect(cfg.server.bind).toBe("0.0.0.0");
    expect(cfg.server.publicOrigin).toBe("https://docs.example.com");
    expect(cfg.auth.provider).toBe("builtin");
  });

  it("flags answer only their own question; the rest are still asked", async () => {
    const r = await init(["--store", "temp:", "--port", "4402"], ["2", "https://docs.example.com"]);
    expect(r.code).toBe(0);
    expect(r.asked).toHaveLength(2);
    expect(r.asked[0]).toMatch(/^Who signs in\?/u);
    const cfg = await load();
    expect(cfg.workspaces[0]!.store).toBe("temp:");
    expect(cfg.server).toMatchObject({ port: 4402, bind: "0.0.0.0", publicOrigin: "https://docs.example.com" });
  });

  it("refuses to replace an existing file without --force, and replaces it with --force", async () => {
    await writeFile(target(), "# mine\n");
    const r = await init(["--yes"]);
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain(`${target()} already exists; rerun with --force to replace it`);
    expect(await readFile(target(), "utf8")).toBe("# mine\n");
    await noTmpLeft();

    const forced = await init(["--yes", "--force"]);
    expect(forced.code).toBe(0);
    expect(await readFile(target(), "utf8")).toContain("provider: none");
  });

  it("replaces a symlink at the target with a regular file and leaves the link's target alone", async () => {
    const other = await mkdtemp(path.join(os.tmpdir(), "dm-init-link-"));
    try {
      const linked = path.join(other, "elsewhere.yml");
      await writeFile(linked, "# elsewhere\n");
      await symlink(linked, target());
      expect((await init(["--yes"])).code).toBe(2);
      const r = await init(["--yes", "--force"]);
      expect(r.code).toBe(0);
      expect((await lstat(target())).isSymbolicLink()).toBe(false);
      expect((await lstat(target())).isFile()).toBe(true);
      expect(await readFile(linked, "utf8")).toBe("# elsewhere\n");
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it.each([
    ["--auth oidc", ["--auth", "oidc", "--yes"], "set up oidc by editing draftmesh.config.yml; see docs/configuration.md"],
    ["--auth workos", ["--auth", "workos", "--yes"], "set up workos by editing draftmesh.config.yml"],
    ["--public-origin alone", ["--public-origin", "https://docs.example.com", "--yes"], "--public-origin needs --auth builtin"],
    ["--public-origin http", ["--auth", "builtin", "--public-origin", "http://x.example.com", "--yes"], "https"],
    ["--public-origin with a path", ["--auth", "builtin", "--public-origin", "https://docs.example.com/x", "--yes"], "https"],
    ["--port 0", ["--port", "0", "--yes"], "--port"],
    ["--port 70000", ["--port", "70000", "--yes"], "--port"],
    ["--store bogus:", ["--store", "bogus:", "--yes"], "bogus:"],
    ["--dir /nonexistent", ["--dir", "/nonexistent-dm-init", "--yes"], "does not exist"],
    ["an unknown flag", ["--frobnicate"], "Unknown argument"],
    ["no prompt and no --yes", [], "draftmesh init needs a terminal, or --yes with flags (see draftmesh init --help)"],
  ])("refuses %s with exit 2 and writes nothing", async (_label, argv, message) => {
    const r = await init(argv);
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain(message);
    expect(await readdir(dir)).toEqual([]);
  });

  it("a file the loader refuses never replaces the target and leaves no temp file", async () => {
    await writeFile(target(), "# mine\n");
    const r = await init(["--force", "--yes", "--name", "x".repeat(121)]);
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("must be 1 to 120 characters");
    expect(await readFile(target(), "utf8")).toBe("# mine\n");
    await noTmpLeft();
  });

  it("refuses a --dir that is a file", async () => {
    await writeFile(path.join(dir, "f"), "x");
    const r = await init(["--dir", "f", "--yes"]);
    expect(r.code).toBe(2);
    expect(r.err.join("\n")).toContain("is not a folder");
  });

  it("writes into --dir, resolved against the cwd", async () => {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "sub"));
    const r = await init(["--dir", "sub", "--yes"]);
    expect(r.code).toBe(0);
    const cfg = await loadOssConfig({ cwd: path.join(dir, "sub"), env: {} });
    expect(cfg.workspaces[0]!.name).toBe("sub");
  });
});

describe("draftmesh init — questions", () => {
  it("asks the three questions and writes the answers", async () => {
    const r = await init([], ["2", "docs", "2", "", "4401"]);
    expect(r.code).toBe(0);
    expect(r.asked.map((q) => q.split("\n")[0])).toEqual([
      "Where do your documents live?",
      "Folder path:",
      "Who signs in?",
      "Public https address (for example https://docs.example.com), or Enter to keep it on this computer:",
      "Which port?",
    ]);
    const cfg = await load();
    expect(cfg.workspaces[0]!.store).toBe("file:docs");
    expect(cfg.auth.provider).toBe("builtin");
    expect(cfg.server).toMatchObject({ bind: "127.0.0.1", port: 4401, publicOrigin: null });
  });

  it("Enter takes every default", async () => {
    const r = await init([], ["", "", ""]);
    expect(r.code).toBe(0);
    const cfg = await load();
    expect(cfg.workspaces[0]!.store).toBe("file:.");
    expect(cfg.auth.provider).toBe("none");
    expect(cfg.server.port).toBe(4400);
  });

  it("re-asks a bad port", async () => {
    const r = await init([], ["3", "1", "0", "abc", "4403"]);
    expect(r.code).toBe(0);
    expect(r.err).toHaveLength(2);
    const cfg = await load();
    expect(cfg.workspaces[0]!.store).toBe("temp:");
    expect(cfg.server.port).toBe(4403);
  });

  it("re-asks a bad store URL, and gives up after three", async () => {
    const ok = await init([], ["4", "bogus:", "temp:demo", "", ""]);
    expect(ok.code).toBe(0);
    expect(ok.err.join("\n")).toContain("bogus:");
    expect((await load()).workspaces[0]!.store).toBe("temp:demo");
    await rm(target());

    const r = await init([], ["4", "bogus:", "bogus:", "bogus:"]);
    expect(r.code).toBe(2);
    expect(await readdir(dir)).toEqual([]);
  });

  it("does not ask anything when the target already exists", async () => {
    await writeFile(target(), "# mine\n");
    const r = await init([], []);
    expect(r.code).toBe(2);
    expect(r.asked).toEqual([]);
  });
});

describe("buildConfigYaml", () => {
  it("writes the §8 shape for the default answers", () => {
    expect(
      buildConfigYaml({
        dir: "/srv/notes",
        name: "notes",
        store: "file:.",
        auth: "none",
        port: 4400,
        bind: "127.0.0.1",
        publicOrigin: null,
      }),
    ).toMatchInlineSnapshot(`
      "# DraftMesh configuration, written by \`draftmesh init\`. Reference: docs/configuration.md
      server:
        bind: 127.0.0.1
        port: 4400
      auth:
        provider: none
      workspaces:
        notes:
          store: "file:."
      "
    `);
  });

  it("quotes names that YAML would read as something else", async () => {
    for (const name of ["true", "123", "a: b", "x # y", " lead", "null", "日本語", "-dash", "it's"]) {
      const text = buildConfigYaml({ dir, name, store: "temp:", auth: "none", port: 4400, bind: "127.0.0.1", publicOrigin: null });
      await writeFile(target(), text);
      const cfg = await load();
      expect(cfg.workspaces[0]!.name, name).toBe(name.trim());
    }
  });
});

describe("the init command in the CLI", () => {
  it("parses init, its value flags and its own help", () => {
    expect(parseCliCommand(["init", "--yes"])).toBe("init");
    expect(parseCliCommand(["init", "--name", "Docs", "--port", "4401", "--yes"])).toBe("init");
    expect(positionals(["init", "--dir", "a", "--store", "temp:", "--auth", "builtin", "--public-origin", "https://docs.example.com", "--name", "n"])).toEqual(["init"]);
    expect(parseCliCommand(["init", "--help"])).toBe("help");
    const help = formatCliHelp(["init", "--help"]);
    expect(help).not.toBe(HELP_TEXT);
    for (const flag of ["--dir", "--store", "--auth none|builtin", "--port", "--public-origin", "--name", "--force", "--yes"]) {
      expect(help, flag).toContain(flag);
    }
    for (const gone of ["open", "status", "stop", "restart", "update", "watch", "sync", "doctor", "setup", "skills", "cloud", "daemon"]) {
      expect(help, gone).not.toMatch(new RegExp(`\\b${gone}\\b`, "u"));
    }
    expect(formatCliHelp(["start", "--help"])).toContain("--port <n>");
  });
});
