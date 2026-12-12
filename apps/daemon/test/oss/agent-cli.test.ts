// `draftmesh agent add`: adds an agent to the self-hosted server's MetaStore in this folder and
// prints the `claude mcp add` line. No server needs to be running.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openMetaStore } from "@draftmesh/platform/meta/open-meta-store";
import { AGENT_USAGE, NO_OWNER_MESSAGE, PORT_ZERO_MESSAGE, runAgentCli } from "../../src/oss/agent-cli.js";

const dirs: string[] = [];

function tempCwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dm-oss-agent-cli-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

async function run(argv: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runAgentCli(argv, { cwd, env, log: (l) => out.push(l), error: (l) => err.push(l) });
  return { code, out, err };
}

async function agentsIn(cwd: string) {
  const meta = await openMetaStore("sqlite:./.draftmesh/meta.db", { baseDir: cwd });
  try {
    return { agents: await meta.agents.list(), members: await meta.members.list(), tokens: await meta.tokens.list() };
  } finally {
    await meta.close();
  }
}

describe("draftmesh agent add", () => {
  it("adds a collaborator agent and prints the claude mcp add line with a dm_agt_ token", async () => {
    const cwd = tempCwd();
    const r = await run(["add", "bot"], cwd);
    expect(r.err).toEqual([]);
    expect(r.code).toBe(0);
    const text = r.out.join("\n");
    expect(text).toContain('"bot"');
    expect(text).toContain("collaborator");
    const command = r.out.find((l) => l.startsWith("claude mcp add"));
    expect(command).toBeDefined();
    expect(command).toContain("http://127.0.0.1:4400/mcp");
    expect(command).toMatch(/Bearer dm_agt_/);
    expect(r.out.at(-1)).toBe("The token is shown once.");

    const { agents, members, tokens } = await agentsIn(cwd);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ name: "bot", role: "collaborator", disabledAt: null });
    // Provider none: attributed to the (ensured) local owner.
    const owner = members.find((m) => m.role === "owner");
    expect(owner).toBeDefined();
    expect(agents[0]!.createdBy).toBe(owner!.id);
    // Only the hash is stored: the raw token in the printed line is nowhere in the store.
    const raw = /Bearer (dm_agt_[A-Za-z0-9_-]+)/.exec(command!)![1]!;
    expect(tokens.some((t) => t.tokenHash === raw)).toBe(false);
    expect(tokens.filter((t) => t.agentId === agents[0]!.id)).toHaveLength(1);
  });

  it("--role reader sets the role (also as --role=reader)", async () => {
    const cwd = tempCwd();
    expect((await run(["add", "watcher", "--role", "reader"], cwd)).code).toBe(0);
    expect((await run(["add", "--role=reviewer", "critic"], cwd)).code).toBe(0);
    const { agents } = await agentsIn(cwd);
    expect(Object.fromEntries(agents.map((a) => [a.name, a.role]))).toEqual({ watcher: "reader", critic: "reviewer" });
  });

  it("refuses a duplicate name with a message", async () => {
    const cwd = tempCwd();
    expect((await run(["add", "bot"], cwd)).code).toBe(0);
    const again = await run(["add", "bot"], cwd);
    expect(again.code).not.toBe(0);
    expect(again.err.join("\n")).toMatch(/already exists/);
    expect(again.out.some((l) => l.includes("dm_agt_"))).toBe(false);
    expect((await agentsIn(cwd)).agents).toHaveLength(1);
  });

  it("builtin with no owner yet: tells the operator to finish setup, exit 2, no agent", async () => {
    const cwd = tempCwd();
    const r = await run(["add", "bot"], cwd, { DRAFTMESH_AUTH_PROVIDER: "builtin" });
    expect(r.code).toBe(2);
    expect(r.err).toContain(NO_OWNER_MESSAGE);
    expect((await agentsIn(cwd)).agents).toHaveLength(0);
  });

  it("oidc with no owner yet (Phase 6): the same owner-first refusal, exit 2, no agent", async () => {
    const cwd = tempCwd();
    const r = await run(["add", "bot"], cwd, {
      DRAFTMESH_AUTH_PROVIDER: "oidc",
      DRAFTMESH_OIDC_ISSUER: "https://id.example.com",
      DRAFTMESH_OIDC_CLIENT_ID: "draftmesh",
    });
    expect(r.code).toBe(2);
    expect(r.err).toContain(NO_OWNER_MESSAGE);
    expect(r.err.join("\n")).toContain("Create the owner first");
    expect((await agentsIn(cwd)).agents).toHaveLength(0);
  });

  it("an unknown verb, a missing name, or a bad role is a usage error (2)", async () => {
    const cwd = tempCwd();
    for (const argv of [["remove", "bot"], [], ["add"], ["add", "bot", "--role", "owner"], ["add", "bot", "--frob"]]) {
      const r = await run(argv, cwd);
      expect(r.code, argv.join(" ")).toBe(2);
      expect(r.err).toContain(AGENT_USAGE);
    }
  });

  it("--port names the port `draftmesh start --port` serves on (the config says another)", async () => {
    const cwd = tempCwd();
    fs.writeFileSync(path.join(cwd, "draftmesh.config.yml"), "server:\n  port: 47811\n");
    for (const argv of [["add", "bot", "--port", "47820"], ["add", "bot2", "--port=47820"]]) {
      const r = await run(argv, cwd);
      expect(r.code, argv.join(" ")).toBe(0);
      const command = r.out.find((l) => l.startsWith("claude mcp add"));
      expect(command).toContain("http://127.0.0.1:47820/mcp");
      expect(command).not.toContain(":47811");
    }
    // Without the flag the configured port is used, as before.
    const plain = await run(["add", "bot3"], cwd);
    expect(plain.out.find((l) => l.startsWith("claude mcp add"))).toContain("http://127.0.0.1:47811/mcp");
  });

  it("server.publicOrigin wins over --port", async () => {
    const cwd = tempCwd();
    const r = await run(["add", "bot", "--port", "47820"], cwd, { DRAFTMESH_PUBLIC_ORIGIN: "https://docs.example.com" });
    expect(r.code).toBe(0);
    expect(r.out.find((l) => l.startsWith("claude mcp add"))).toContain("https://docs.example.com/mcp");
  });

  it("server.port 0 without --port: refuses (exit 2) before adding an agent, never prints port 0", async () => {
    const cwd = tempCwd();
    const r = await run(["add", "bot"], cwd, { DRAFTMESH_PORT: "0" });
    expect(r.code).toBe(2);
    expect(r.err).toEqual([PORT_ZERO_MESSAGE]);
    expect(r.out.join("\n")).not.toContain(":0/mcp");
    expect((await agentsIn(cwd)).agents).toHaveLength(0);
    const ok = await run(["add", "bot", "--port", "5123"], cwd, { DRAFTMESH_PORT: "0" });
    expect(ok.code).toBe(0);
    expect(ok.out.find((l) => l.startsWith("claude mcp add"))).toContain("http://127.0.0.1:5123/mcp");
  });

  it.each([["0"], ["70000"], ["x"]])("--port %s is a usage error (2)", async (value) => {
    const r = await run(["add", "bot", "--port", value], tempCwd());
    expect(r.code).toBe(2);
    expect(r.err).toContain(AGENT_USAGE);
    expect(AGENT_USAGE).toContain("--port");
  });

  it("a config error is reported in one line, exit 2", async () => {
    const cwd = tempCwd();
    fs.writeFileSync(path.join(cwd, "draftmesh.config.yml"), "nonsense: true\n");
    const r = await run(["add", "bot"], cwd);
    expect(r.code).toBe(2);
    expect(r.err).toHaveLength(1);
    expect(r.err[0]).toMatch(/nonsense/);
  });
});
