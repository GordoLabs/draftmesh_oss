// #998, #1407: the `draftmesh` CLI entry (src/cli-main.ts → dist/draftmesh-cli.mjs)
// runs every command through cli/dispatch.ts against a DraftMesh site; it never
// starts, finds or loads a daemon. These tests pin the routing (what each
// command does with no site, a bad site and a real one) and that the entry's
// STATIC import graph stays light and never reaches the daemon.
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as fsPromises from "node:fs/promises";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { runCliMain } from "../src/cli/dispatch.js";
import { NOT_CONFIGURED_MESSAGE } from "../src/cli/hosted-dispatch.js";
import { DAEMON_VERSION } from "../src/host/version.js";
import { PACKAGE_EXTERNALS, NODE_BUNDLE_OPTIONS, lightCliViolations } from "../bundle-options.mjs";

const packageRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("runCliMain: routing with and without a DraftMesh site (#1407)", () => {
  let stateDir: string;
  const savedExitCode = process.exitCode;
  let log: MockInstance<typeof console.log>;
  let error: MockInstance<typeof console.error>;

  beforeEach(async () => {
    // A scratch state dir, so nothing here can read or write a real ~/.draftmesh.
    stateDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "draftmesh-dispatch-"));
    vi.stubEnv("DRAFTMESH_STATE_DIR", stateDir);
    vi.stubEnv("DRAFTMESH_API_ORIGIN", "");
    vi.stubEnv("DRAFTMESH_API_TOKEN", "");
    vi.stubEnv("DRAFTMESH_AGENT_NAME", "");
    process.exitCode = undefined;
    log = vi.spyOn(console, "log").mockImplementation(() => {});
    error = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(async () => {
    log.mockRestore();
    error.mockRestore();
    vi.unstubAllEnvs();
    process.exitCode = savedExitCode;
    await fsPromises.rm(stateDir, { recursive: true, force: true });
  });

  it("prints the version", async () => {
    for (const flag of ["--version", "-v"]) await runCliMain([flag]);
    expect(log.mock.calls).toEqual([[DAEMON_VERSION], [DAEMON_VERSION]]);
    expect(process.exitCode).toBeUndefined();
  });

  it("prints help for --help, `help` and a bare call — there is no daemon to become", async () => {
    for (const argv of [["--help"], ["help"], []]) {
      log.mockClear();
      await runCliMain(argv);
      expect(String(log.mock.calls[0]?.[0]), argv.join(" ")).toContain("Usage: draftmesh");
    }
    expect(process.exitCode).toBeUndefined();
    expect(error).not.toHaveBeenCalled();
  });

  it("refuses an unknown flag and every removed local command (exit 2), touching no state dir", async () => {
    for (const argv of [["--frobnicate"], ["--verbose"], ["open"], ["status"], ["setup", "--yes"], ["stop"], ["cloud", "connect"], ["memory"], ["memory", "recall"]]) {
      process.exitCode = undefined;
      error.mockClear();
      await runCliMain(argv);
      expect(process.exitCode, argv.join(" ")).toBe(2);
      expect(String(error.mock.calls[0]?.[0]), argv.join(" ")).toMatch(/^draftmesh: unknown (option|command)/u);
    }
    expect(await fsPromises.readdir(stateDir)).toEqual([]);
  });

  it("asks for a site, without guessing one, when a document verb or whoami has none", async () => {
    for (const argv of [["ws", "list"], ["doc", "read", "a.md"], ["whoami"]]) {
      process.exitCode = undefined;
      error.mockClear();
      await runCliMain(argv);
      expect(process.exitCode, argv.join(" ")).toBe(2);
      expect(error.mock.calls, argv.join(" ")).toEqual([[NOT_CONFIGURED_MESSAGE]]);
    }
    expect(NOT_CONFIGURED_MESSAGE).toContain("DRAFTMESH_API_ORIGIN");
    expect(NOT_CONFIGURED_MESSAGE).toContain("DRAFTMESH_API_TOKEN");
  });

  it("prints a document verb's help, and a lone group's, with no site configured (#1407)", async () => {
    const cases: Array<[string[], string]> = [
      [["doc", "read", "--help"], "Usage: draftmesh doc read"],
      [["marker", "ask", "-h"], "Usage: draftmesh marker ask"],
      [["marker", "ask", "--help"], "Usage: draftmesh marker ask"],
      [["ws"], "Usage: draftmesh ws <command>"],
      [["doc"], "Usage: draftmesh doc <command>"],
    ];
    for (const [argv, expected] of cases) {
      process.exitCode = undefined;
      log.mockClear();
      error.mockClear();
      await runCliMain(argv);
      expect(process.exitCode, argv.join(" ")).toBeUndefined();
      expect(String(log.mock.calls[0]?.[0]), argv.join(" ")).toContain(expected);
      expect(error, argv.join(" ")).not.toHaveBeenCalled();
    }
    // An unknown verb's help is still a usage error, and still needs no site.
    process.exitCode = undefined;
    error.mockClear();
    await runCliMain(["doc", "frobnicate", "--help"]);
    expect(process.exitCode).toBe(2);
    expect(error.mock.calls).toEqual([["Unknown DraftMesh CLI command."]]);
    expect(await fsPromises.readdir(stateDir)).toEqual([]);
  });

  it("runs login and logout with nothing configured (#1407): a usage error is 2, an empty logout 0", async () => {
    await runCliMain(["login", "--capability", "admin"]);
    expect(process.exitCode).toBe(2);
    expect(String(error.mock.calls[0]?.[0])).toContain("--capability");
    process.exitCode = undefined;
    await runCliMain(["logout"]);
    expect(process.exitCode).toBe(0);
    expect(String(log.mock.calls.at(-1)?.[0])).toContain("Not signed in");
  });

  it("uses the login stored under DRAFTMESH_STATE_DIR: its site, and its token only there (#1407)", async () => {
    const seen: Array<{ url: string; authorization: string | undefined }> = [];
    const server = http.createServer((request, response) => {
      seen.push({ url: request.url ?? "", authorization: request.headers.authorization });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ principalId: "user_1", displayName: "Ana", principalKind: "user" }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await fsPromises.writeFile(
        path.join(stateDir, "credentials.json"),
        JSON.stringify({ version: 1, origin, token: "dm_pat_storedtest", id: "t", label: "cli:test", capability: "suggest", expiresAt: "" }),
        { mode: 0o600 }
      );
      await runCliMain(["whoami"]);
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual([{ url: "/v1/identity", authorization: "Bearer dm_pat_storedtest" }]);
      expect(log.mock.calls.map(([line]) => String(line)).join("\n")).toContain("draftmesh login");
      // Another site named by flag: the stored token is not sent there.
      seen.length = 0;
      process.exitCode = undefined;
      const second = http.createServer((request, response) => {
        seen.push({ url: request.url ?? "", authorization: request.headers.authorization });
        response.writeHead(401, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ code: "unauthorized", message: "no" }));
      });
      second.listen(0, "127.0.0.1");
      await once(second, "listening");
      try {
        const other = `http://127.0.0.1:${(second.address() as AddressInfo).port}`;
        await runCliMain(["--origin", other, "whoami"]);
        expect(seen).toEqual([{ url: "/v1/identity", authorization: undefined }]);
      } finally {
        second.closeAllConnections();
        await new Promise<void>((resolve) => second.close(() => resolve()));
      }
      // A group-readable file is ignored, with a warning, and sends nothing.
      if (process.platform !== "win32") {
        seen.length = 0;
        error.mockClear();
        await fsPromises.chmod(path.join(stateDir, "credentials.json"), 0o644);
        await runCliMain(["whoami"]);
        expect(seen).toEqual([]);
        expect(String(error.mock.calls[0]?.[0])).toContain("ignoring the stored login");
        expect(process.exitCode).toBe(2);
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses a malformed --origin for any command but help and version", async () => {
    await runCliMain(["--origin", "ftp://example.test", "ws", "list"]);
    expect(process.exitCode).toBe(2);
    expect(String(error.mock.calls[0]?.[0])).toContain("https://");
    process.exitCode = undefined;
    log.mockClear();
    await runCliMain(["--origin", "ftp://example.test", "--help"]);
    expect(String(log.mock.calls[0]?.[0])).toContain("Usage: draftmesh");
    expect(process.exitCode).toBeUndefined();
  });

  it("runs whoami against the site --origin names, sending the token from the environment", async () => {
    const seen: Array<{ url: string; authorization: string | undefined }> = [];
    const server = http.createServer((request, response) => {
      seen.push({ url: request.url ?? "", authorization: request.headers.authorization });
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ principalId: "user_1", displayName: "Ana", principalKind: "user" }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      vi.stubEnv("DRAFTMESH_API_TOKEN", "dm_pat_dispatchtest");
      await runCliMain(["--origin", origin, "whoami"]);
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual([{ url: "/v1/identity", authorization: "Bearer dm_pat_dispatchtest" }]);
      const said = log.mock.calls.map(([line]) => String(line)).join("\n");
      expect(said).toContain(origin);
      expect(said).toContain("Acting as Ana");
      expect(said).not.toContain("dm_pat_dispatchtest");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("the light entry's static import graph (#998)", () => {
  // Bundled with the build's OWN options, as build.mjs bundles dist/draftmesh-cli.mjs.
  async function cliMetafile(): Promise<esbuild.Metafile> {
    const result = await esbuild.build({
      ...NODE_BUNDLE_OPTIONS,
      entryPoints: [path.join(packageRoot, "src", "cli-main.ts")],
      external: PACKAGE_EXTERNALS,
      write: false,
      outdir: path.join(os.tmpdir(), "draftmesh-cli-graph-unused"),
      splitting: true,
      metafile: true,
      absWorkingDir: packageRoot,
    });
    return result.metafile;
  }

  it("evaluates no daemon composition for any verb, and bundles no daemon, launcher or shim at all", async () => {
    const metafile = await cliMetafile();
    const inputs = Object.keys(metafile.inputs);
    // What a `--version` call evaluates: the entry plus everything it reaches
    // through static imports. Dynamic imports (one per verb) are lazy chunks.
    const eager = new Set<string>();
    const queue = ["src/cli-main.ts"];
    while (queue.length > 0) {
      const next = queue.pop()!;
      if (eager.has(next) || metafile.inputs[next] === undefined) continue;
      eager.add(next);
      for (const imported of metafile.inputs[next]!.imports) {
        if (imported.kind !== "dynamic-import" && imported.external !== true) queue.push(imported.path);
      }
    }
    expect(eager.has("src/cli/dispatch.ts")).toBe(true);
    const daemonOnly = [
      /^src\/main\.ts$/u,
      /^src\/local\//u,
      /^src\/host\/host\.ts$/u,
      /^src\/search\/compose\.ts$/u,
      /^src\/extractors\//u,
      /^src\/connect\//u,
      /\/undici\//u,
      /@modelcontextprotocol\/sdk/u,
    ];
    for (const pattern of daemonOnly) {
      expect([...eager].filter((input) => pattern.test(input)), String(pattern)).toEqual([]);
    }
    // Not even lazily: these would make the CLI bundle a second daemon bundle
    // (main.ts). The self-hosted server (`draftmesh start`, host.ts and its MCP
    // routes) is a lazy chunk by design (p7-interfaces §5.3); only the eager
    // closure must stay free of it and of pdfkit.
    for (const pattern of [/^src\/main\.ts$/u, /^src\/local\//u, /packages\/mcp\/src\/(launcher|shim)\//u]) {
      expect(inputs.filter((input) => pattern.test(input)), String(pattern)).toEqual([]);
    }
    const externals = [...eager].flatMap((input) =>
      metafile.inputs[input]!.imports.filter((imported) => imported.external === true).map((imported) => imported.path)
    );
    expect(externals).not.toContain("pdfkit");
    expect(externals).not.toContain("#pdfkit");
  }, 60_000);

  /** Every input `roots` reach through static imports, and the externals they name. */
  function staticReach(metafile: esbuild.Metafile, roots: string[]): { reached: Set<string>; externals: Set<string> } {
    const reached = new Set<string>();
    const externals = new Set<string>();
    const queue = [...roots];
    while (queue.length > 0) {
      const next = queue.pop()!;
      if (reached.has(next) || metafile.inputs[next] === undefined) continue;
      reached.add(next);
      for (const imported of metafile.inputs[next]!.imports) {
        if (imported.kind === "dynamic-import") continue;
        if (imported.external === true) externals.add(imported.path);
        else queue.push(imported.path);
      }
    }
    return { reached, externals };
  }

  const RUNTIME_HEAVY = [
    /\/ajv/u,
    /@modelcontextprotocol\/sdk\/dist\/esm\/(client|server|types)/u,
    /\/undici\//u,
    /^\.\.\/\.\.\/packages\/mcp\/src\/(server|shim\/.*|launcher\/.*)\.ts$/u,
  ];
  const PARSER_HEAVY = [
    /\/yaml\//u,
    /\/micromark/u,
    /\/mdast-/u,
    /^\.\.\/\.\.\/packages\/engine\/src\/docs\/(workspace-map|marker-ops|strip-markers)\.ts$/u,
  ];

  it("loads only what a doc verb needs: no ajv, MCP SDK runtime, MCP server or undici (#1011)", async () => {
    const metafile = await cliMetafile();
    // What `draftmesh doc read` evaluates beyond the entry: the modules the
    // hosted dispatch loads for a tool verb, and everything they reach statically.
    const { reached, externals } = staticReach(metafile, [
      "src/cli/hosted-dispatch.ts", "src/cli/hosted-client.ts", "src/cli/verbs.ts", "src/cli/agent-name.ts",
    ]);
    expect(reached.has("src/cli/tool-call.ts")).toBe(true);
    for (const pattern of RUNTIME_HEAVY) {
      expect([...reached].filter((input) => pattern.test(input)), String(pattern)).toEqual([]);
    }
    // An ESM namespace for node:http reads `http.WebSocket`, a lazy getter that
    // loads undici.
    expect([...externals].filter((specifier) => /^(node:)?http$/u.test(specifier))).toEqual([]);
  }, 60_000);

  it("keeps the verb parser and the dispatch free of yaml and the markdown parser (#1011)", async () => {
    // #1407: the hosted client itself reaches workspace-map.ts (yaml, micromark,
    // mdast) through @draftmesh/mcp/read-projection — a cost the hosted door has
    // carried since #1001 and the old local door's budget never covered. What
    // every verb pays before that client loads stays parser-free.
    const metafile = await cliMetafile();
    const { reached } = staticReach(metafile, ["src/cli/hosted-dispatch.ts", "src/cli/verbs.ts", "src/cli/agent-name.ts"]);
    for (const pattern of [...PARSER_HEAVY, ...RUNTIME_HEAVY]) {
      expect([...reached].filter((input) => pattern.test(input)), String(pattern)).toEqual([]);
    }
  }, 60_000);
});

describe("lightCliViolations: the build's and the smoke test's artifact check (#998)", () => {
  // p7-interfaces §5.3: what the entry may statically reach is checkPackageGraph's
  // cli-not-light rule over the metafile; this check covers the emitted files.
  const bin = 'process.env.X ??= "y";\n\nawait import("../draftmesh-cli.mjs");\n';
  const entry = (text: string) => [{ name: "draftmesh-cli.mjs", text }];

  it("accepts a bin that imports the CLI, and pdfkit reached from a lazy chunk", () => {
    const text = 'const m = await import("./draftmesh-cli-ABC123.mjs");\n';
    expect(lightCliViolations([...entry(text), { name: "draftmesh-cli-ABC123.mjs", text: 'import PDFDocument from "pdfkit";\n' }], bin)).toEqual([]);
  });

  it("names a missing entry and a bin that bypasses the CLI", () => {
    expect(lightCliViolations([], bin)).toEqual(["draftmesh-cli.mjs is missing"]);
    expect(lightCliViolations(entry(""), 'await import("../somewhere-else.mjs");\n')).toEqual([
      "bin/draftmesh.js does not import ../draftmesh-cli.mjs",
    ]);
  });
});

